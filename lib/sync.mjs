/**
 * 同步编排：扫描本机 → 列出云端 → 生成计划 → 并发执行 → 写回基线。
 *
 * 基线 = 上次同步成功后双方一致的内容指纹（MD5）。它让"本机删除"与"从未存在"可以区分，
 * 是三方对比与删除传播的依据。基线只在动作成功后推进；失败或冲突的键保持原样，下次重试。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { R2Error } from "./r2.mjs";
import {
  ROOTS,
  backupBase,
  isExcludedRel,
  pruneBackups,
  readIfExists,
  removeLocal,
  scanRoot,
  writeBackup,
  writeLocalAtomic,
} from "./local.mjs";
import { MODES, buildPlan } from "./plan.mjs";
import { describe, isMd5Hex, isSafeRel, makeRunId, mapPool, md5Hex } from "./util.mjs";

export { MODES };

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_LOCAL_FILES = 5000;
export const ROOT_KEYS = Object.keys(ROOTS);

const md5OrNull = (buffer) => (buffer ? md5Hex(buffer) : null);

const CONCURRENCY = 4;
const BACKUP_KEEP = 20;
const ACTIONABLE = new Set(["upload", "download", "deleteLocal", "deleteRemote"]);
const VISIBLE = new Set(["upload", "download", "deleteLocal", "deleteRemote", "conflict", "skip"]);
const ACTION_TEXT = { upload: "上传", download: "下载", deleteLocal: "删除本机文件", deleteRemote: "删除云端对象" };
const SKIP_TEXT = {
  "remote-root-empty": "云端该目录为空，为防误删不删除本机文件；若要以本机为准重新上传，请使用「推送」",
  "local-root-missing": "本机目录不存在，为防误删不删除云端文件；若要从云端恢复，请使用「拉取」",
  "remote-changed-local-deleted": "云端已改动而本机已删除，保留云端版本",
  "local-changed-remote-deleted": "本机已改动而云端已删除，保留本机版本",
};

/** 预期内的跳过（云端或本机在同步期间发生了变化），不计为失败。 */
export class SkipError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkipError";
  }
}

/** 批量删除保护触发：本次同步在任何写入前即中止。 */
export class BulkDeleteError extends Error {
  constructor(message) {
    super(message);
    this.name = "BulkDeleteError";
  }
}

/** 删除数达到该值才会触发批量删除保护（小规模删除不打扰）。 */
export const BULK_DELETE_MIN = 10;


export const normalizePrefix = (value) => {
  const text = String(value ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!text) return "";
  const bad =
    /[\u0000-\u001f\\]/.test(text) || text.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
  if (bad) throw new Error("云端前缀不合法：不能包含反斜杠、控制字符、空段或 . / .. 段");
  return text;
};

/** 解析"排除的 Skill ID"（逗号或换行分隔，按路径前缀匹配）。 */
export const parseExcluded = (value) => [
  ...new Set(
    String(value ?? "")
      .split(/[\n,]/)
      .map((item) => item.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
      .filter(Boolean),
  ),
];

export const enabledRoots = (config) =>
  ROOT_KEYS.filter((rootKey) => (rootKey === "snow" ? config.syncSnow : config.syncAgents));

const splitKey = (key) => {
  const at = key.indexOf("/");
  return { rootKey: key.slice(0, at), rel: key.slice(at + 1) };
};

const remoteBase = (prefix, rootKey) => (prefix ? `${prefix}/${rootKey}/` : `${rootKey}/`);

/**
 * 列出云端对象。无法安全映射、ETag 不是 MD5（例如分片上传或外部工具写入）、超过大小上限的对象
 * 记入 ignored，对应键本次不做任何动作，也不会被当作"已删除"。
 */
export const listRemote = async ({ client, prefix, rootKeys, excluded }) => {
  const files = new Map();
  const ignored = new Map();
  const rawCounts = {};
  for (const rootKey of rootKeys) {
    const base = remoteBase(prefix, rootKey);
    const items = await client.listAll(base);
    rawCounts[rootKey] = items.length;
    for (const item of items) {
      if (!item.key.startsWith(base)) continue;
      const rel = item.key.slice(base.length);
      const key = `${rootKey}/${rel}`;
      if (!isSafeRel(rel)) {
        ignored.set(key, "unsafe-key");
        continue;
      }
      if (isExcludedRel(rel, excluded)) continue;
      if (!isMd5Hex(item.etag)) {
        ignored.set(key, "etag-not-md5");
        continue;
      }
      if (item.size > MAX_FILE_BYTES) {
        ignored.set(key, "too-large");
        continue;
      }
      files.set(key, { md5: item.etag, size: item.size });
    }
  }
  return { files, ignored, rawCounts };
};

const countPlan = (plan) => {
  const counts = { upload: 0, download: 0, deleteLocal: 0, deleteRemote: 0, conflict: 0, skip: 0 };
  for (const entry of plan) {
    if (Object.hasOwn(counts, entry.action)) counts[entry.action] += 1;
  }
  return counts;
};

const visiblePlan = (plan) =>
  plan
    .filter((entry) => VISIBLE.has(entry.action))
    .slice(0, 500)
    .map((entry) => ({ key: entry.key, action: entry.action, reason: entry.reason }));

/**
 * 执行一次同步（或预览，dryRun=true）。
 * options: { config, client, mode, dryRun, baseline: Map<key, md5>, saveBaseline(map), log(level, text), signal, now }
 */
export const runSync = async ({
  config,
  client,
  mode = "sync",
  dryRun = false,
  allowBulkDelete = false,
  baseline = new Map(),
  saveBaseline = null,
  log = () => {},
  signal = undefined,
  now = () => Date.now(),
}) => {
  if (!MODES.includes(mode)) throw new Error(`未知同步模式：${mode}`);
  const rootKeys = enabledRoots(config);
  if (rootKeys.length === 0) throw new Error("至少启用一个本地目录");
  const excluded = parseExcluded(config.excludeIds);
  const prefix = normalizePrefix(config.prefix);
  const startedAt = now();

  // 1) 本机
  const dirs = {};
  const missingRoots = new Set();
  const localFiles = new Map();
  const ignored = new Map();
  for (const rootKey of rootKeys) {
    const dir = ROOTS[rootKey].dir();
    dirs[rootKey] = dir;
    const scanned = await scanRoot({ rootKey, dir, excluded, maxFiles: MAX_LOCAL_FILES, maxBytes: MAX_FILE_BYTES });
    if (!scanned.exists) missingRoots.add(rootKey);
    for (const [key, file] of scanned.files) localFiles.set(key, file);
    for (const [key, reason] of scanned.ignored) ignored.set(key, reason);
  }

  // 2) 云端
  const remote = await listRemote({ client, prefix, rootKeys, excluded });
  for (const [key, reason] of remote.ignored) ignored.set(key, reason);

  // 3) 作用范围：启用的根目录、未被排除、未被忽略
  const inScope = (key) => {
    const { rootKey, rel } = splitKey(key);
    return rootKeys.includes(rootKey) && !isExcludedRel(rel, excluded) && !ignored.has(key);
  };
  const pick = (map, select) => {
    const out = new Map();
    for (const [key, value] of map) {
      if (inScope(key)) out.set(key, select(value));
    }
    return out;
  };
  const localMd5 = pick(localFiles, (file) => file.md5);
  const remoteMd5 = pick(remote.files, (file) => file.md5);
  const baseMd5 = pick(baseline, (value) => value);

  // 云端根目录是否"没有任何可用对象"：只统计可安全同步的对象，异常对象不算数，
  // 因此云端只剩被忽略的对象时同样不会触发本机删除。
  const usableRemote = new Map(rootKeys.map((rootKey) => [rootKey, 0]));
  for (const key of remoteMd5.keys()) {
    const { rootKey } = splitKey(key);
    usableRemote.set(rootKey, usableRemote.get(rootKey) + 1);
  }
  const remoteRootEmpty = new Set(rootKeys.filter((rootKey) => usableRemote.get(rootKey) === 0));

  const plan = buildPlan({
    local: localMd5,
    remote: remoteMd5,
    baseline: baseMd5,
    mode,
    guards: { localRootMissing: missingRoots, remoteRootEmpty },
  });
  const planned = countPlan(plan);

  if (dryRun) {
    return {
      summary: {
        mode,
        dryRun: true,
        at: startedAt,
        durationMs: now() - startedAt,
        localFiles: localMd5.size,
        remoteFiles: remoteMd5.size,
        ignored: ignored.size,
        ignoredSample: [...ignored].slice(0, 20),
        missingRoots: [...missingRoots],
        planned,
        done: null,
      },
      plan: visiblePlan(plan),
      notes: [],
    };
  }

  // 批量删除保护：本次删除数达到阈值且超过基线的一半时拒绝执行，需先预览并显式允许。
  const deletions = planned.deleteLocal + planned.deleteRemote;
  if (!allowBulkDelete && deletions >= BULK_DELETE_MIN && deletions * 2 > baseMd5.size) {
    throw new BulkDeleteError(
      `本次将删除 ${deletions} 个文件（基线中共 ${baseMd5.size} 个，超过一半），为防误删已中止。` +
        "请先点击「预览」确认计划，再勾选「允许批量删除」后执行。",
    );
  }

  // 4) 执行
  const nextBaseline = new Map(baseline);
  const done = {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    backedUp: 0,
    skipped: 0,
    conflicts: 0,
    errors: 0,
  };
  const notes = [];
  const note = (level, text) => {
    if (notes.length < 200) notes.push({ at: now(), level, text });
    log(level, text);
  };

  let runDir = null;
  const backup = async (key, data) => {
    if (!runDir) runDir = join(backupBase(), makeRunId());
    await writeBackup(runDir, key, data);
    done.backedUp += 1;
  };
  const absPath = (key) => {
    const { rootKey, rel } = splitKey(key);
    return join(dirs[rootKey], ...rel.split("/"));
  };
  const cloudKey = (key) => {
    const { rootKey, rel } = splitKey(key);
    return `${remoteBase(prefix, rootKey)}${rel}`;
  };

  const skipGroups = new Map();
  for (const entry of plan) {
    if (entry.action === "sync-base") {
      nextBaseline.set(entry.key, entry.localMd5);
    } else if (entry.action === "forget") {
      nextBaseline.delete(entry.key);
    } else if (entry.action === "conflict") {
      done.conflicts += 1;
      note("warn", `冲突未处理：${entry.key}（${entry.reason}），请用「推送」或「拉取」选定以哪一侧为准`);
    } else if (entry.action === "skip") {
      done.skipped += 1;
      const group = skipGroups.get(entry.reason) ?? { count: 0, sample: entry.key };
      group.count += 1;
      skipGroups.set(entry.reason, group);
    }
  }
  for (const [reason, group] of skipGroups) {
    note("warn", `已跳过 ${group.count} 个文件：${SKIP_TEXT[reason] ?? reason}（例如 ${group.sample}）`);
  }
  if (ignored.size > 0) {
    const [sampleKey] = ignored.keys();
    note(
      "warn",
      `已忽略 ${ignored.size} 个文件（非法路径、非 MD5 校验的分片对象或超过大小上限），例如 ${sampleKey}`,
    );
  }

  const execute = async (entry) => {
    const { rootKey } = splitKey(entry.key);
    const abs = absPath(entry.key);
    const remoteKey = cloudKey(entry.key);
    switch (entry.action) {
      case "upload": {
        if (entry.backupRemote) {
          const current = await client.getObject(remoteKey, { ifMatch: entry.remoteMd5 });
          if (current) await backup(entry.key, current.body);
        }
        const data = await readFile(abs);
        if (md5Hex(data) !== entry.localMd5) throw new SkipError("本机文件在同步期间发生变化");
        const put = await client.putObject(
          remoteKey,
          data,
          entry.remoteMd5 ? { ifMatch: entry.remoteMd5 } : { ifNoneMatch: true },
        );
        if (put.etag && put.etag !== entry.localMd5) throw new Error("云端返回的校验值与本机内容不一致");
        done.uploaded += 1;
        return entry.localMd5;
      }
      case "download": {
        const current = await client.getObject(remoteKey, { ifMatch: entry.remoteMd5 });
        if (!current) throw new SkipError("云端对象已不存在");
        const existing = await readIfExists(abs);
        if (md5OrNull(existing) !== entry.localMd5) throw new SkipError("本机文件在同步期间发生变化");
        if (entry.backupLocal && existing) await backup(entry.key, existing);
        if (md5Hex(current.body) !== entry.remoteMd5) throw new Error("下载内容与云端校验值不一致");
        await writeLocalAtomic(abs, current.body);
        done.downloaded += 1;
        return entry.remoteMd5;
      }
      case "deleteLocal": {
        const existing = await readIfExists(abs);
        if (md5OrNull(existing) !== entry.localMd5) throw new SkipError("本机文件在同步期间发生变化");
        if (existing) await backup(entry.key, existing);
        await removeLocal(dirs[rootKey], abs);
        done.deletedLocal += 1;
        return null;
      }
      case "deleteRemote": {
        const current = await client.getObject(remoteKey, { ifMatch: entry.remoteMd5 });
        if (current) await backup(entry.key, current.body);
        await client.deleteObject(remoteKey);
        done.deletedRemote += 1;
        return null;
      }
      default:
        throw new Error(`未知动作：${entry.action}`);
    }
  };

  const actionable = plan.filter((entry) => ACTIONABLE.has(entry.action));
  await mapPool(actionable, CONCURRENCY, async (entry) => {
    if (signal?.aborted) return;
    try {
      const value = await execute(entry);
      if (value === null) nextBaseline.delete(entry.key);
      else nextBaseline.set(entry.key, value);
    } catch (error) {
      const expected =
        error instanceof SkipError || (error instanceof R2Error && error.status === 412) || error?.code === "ENOENT";
      if (expected) {
        done.skipped += 1;
        note("warn", `已跳过 ${entry.key}：${describe(error)}`);
      } else {
        done.errors += 1;
        note("error", `${ACTION_TEXT[entry.action]}失败 ${entry.key}：${describe(error)}`);
      }
    }
  });

  if (runDir) await pruneBackups(backupBase(), BACKUP_KEEP);
  if (saveBaseline) await saveBaseline(nextBaseline);
  if (signal?.aborted) throw new Error("同步已取消（已保存已完成部分的基线）");

  return {
    summary: {
      mode,
      dryRun: false,
      at: startedAt,
      durationMs: now() - startedAt,
      localFiles: localMd5.size,
      remoteFiles: remoteMd5.size,
      ignored: ignored.size,
      ignoredSample: [...ignored].slice(0, 20),
      missingRoots: [...missingRoots],
      planned,
      done,
    },
    plan: visiblePlan(plan),
    notes,
  };
};
