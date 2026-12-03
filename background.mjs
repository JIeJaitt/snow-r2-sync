/**
 * 常驻后台模块：随应用启动（窗口关闭后仍在主进程运行），负责 R2 网络请求、本机 Skills 目录读写、
 * 同步任务调度与密钥交接。
 *
 * 与面板的分工：面板只负责界面（写入配置与操作指令），本模块负责一切文件、网络与密钥。
 * Secret Access Key 由面板写入一次性交接键，本模块发现后立即写入 ctx.secrets（系统安全存储）并删除交接键，
 * 明文不在插件存储中长期留存。
 */

import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SECRET_NAME = "r2-secret-access-key";
const LOOP_INTERVAL_MS = 1000;
/** 超过该时长的面板指令视为过期（例如插件停用期间积压的指令），直接忽略。 */
const COMMAND_TTL_MS = 10 * 60 * 1000;
const CACHE_ROOT = join(tmpdir(), "snow-skill-sync-lib");
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const MODE_LABELS = { sync: "双向同步", push: "推送到云端", pull: "拉取到本机" };
const AUTO_MODE = "sync";

const describe = (error) => (error instanceof Error ? error.message : String(error));

const exists = async (path) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * 计算 lib/ 的内容指纹（名称 + 大小 + mtime）。
 * 后台入口每次启动都会重新读取，但它 import 的 lib 模块会被主进程的 ESM 缓存复用：
 * 只重装插件（不退出应用）时改过的 lib 不会生效。这里把 lib 拷到按指纹命名的临时目录后再导入，
 * URL 变化即是新模块，因此重装插件即可生效，无需重启应用。
 */
const fingerprint = async (dir) => {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".mjs")).sort();
  const hash = createHash("sha1");
  for (const name of names) {
    const info = await stat(join(dir, name));
    hash.update(`${name}:${info.size}:${info.mtimeMs}`);
  }
  return hash.digest("hex").slice(0, 16);
};

const loadLibs = async (ctx) => {
  const fallback = async () => ({
    store: await import("./lib/store.mjs"),
    r2: await import("./lib/r2.mjs"),
    sync: await import("./lib/sync.mjs"),
  });

  if (!ctx.installPath) {
    return fallback();
  }
  try {
    const source = join(ctx.installPath, "lib");
    const key = await fingerprint(source);
    const target = join(CACHE_ROOT, key, "lib");
    if (!(await exists(join(target, "sync.mjs")))) {
      await mkdir(join(CACHE_ROOT, key), { recursive: true });
      await cp(source, target, { recursive: true, force: true });
      // 只保留当前这份拷贝，避免临时目录里堆历史版本。
      for (const name of await readdir(CACHE_ROOT)) {
        if (name !== key) {
          await rm(join(CACHE_ROOT, name), { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    const load = (name) => import(pathToFileURL(join(target, name)).href);
    const [store, r2, sync] = await Promise.all([load("store.mjs"), load("r2.mjs"), load("sync.mjs")]);
    return { store, r2, sync };
  } catch (error) {
    ctx.log(`版本化加载 lib 失败，回退直接导入：${describe(error)}`);
    return fallback();
  }
};

/** 检查配置是否足以发起请求；返回空串表示可用，否则返回给用户看的原因。 */
const problemOf = (config, secret) => {
  if (!config.accountId && !config.endpoint) return "未填写账户 ID 或自定义端点";
  if (!config.bucket) return "未填写存储桶名称";
  if (!BUCKET_RE.test(config.bucket)) return "存储桶名称不合法（小写字母、数字、- 与 .，3–63 位）";
  if (!config.accessKeyId) return "未填写 Access Key ID";
  if (!secret) return "未保存 Secret Access Key";
  if (!config.syncSnow && !config.syncAgents) return "至少启用一个本地目录（~/.snow/skills 或 ~/.agents/skills）";
  return "";
};

const validMode = (value) => (Object.hasOwn(MODE_LABELS, value) ? value : "sync");

export async function start(ctx) {
  const libs = await loadLibs(ctx);
  const { createStore } = libs.store;
  const { createR2Client } = libs.r2;
  const { runSync } = libs.sync;
  const store = createStore(ctx);

  const log = (level, text) => {
    ctx.log(`[${level}] ${text}`);
    void store.log(level, text).catch(() => {});
  };

  let secretCache = null;
  const readSecret = async (force = false) => {
    if (!force && secretCache !== null) {
      return secretCache;
    }
    try {
      secretCache = (await ctx.secrets.get(SECRET_NAME)) ?? "";
    } catch (error) {
      log("error", `读取系统安全存储失败：${describe(error)}`);
      secretCache = "";
    }
    return secretCache;
  };

  /** 处理面板交接的密钥：写入或清除系统安全存储，随后删除交接键。 */
  const syncHandoff = async () => {
    const handoff = await store.handoff();
    if (!handoff) {
      return;
    }
    if (handoff.clear || handoff.secretAccessKey) {
      try {
        if (handoff.clear) {
          await ctx.secrets.remove(SECRET_NAME);
          log("info", "Secret Access Key 已从系统安全存储清除");
        } else {
          await ctx.secrets.set(SECRET_NAME, String(handoff.secretAccessKey));
          log("info", "Secret Access Key 已写入系统安全存储");
        }
      } catch (error) {
        // 安全存储不可用时明确报错，不降级为明文保存；交接键同样删除，避免明文长期留存。
        log("error", `更新 Secret Access Key 失败：${describe(error)}`);
      }
    }
    await store.clearHandoff();
    await readSecret(true);
    await store.patchState({ hasSecret: Boolean(secretCache) });
  };

  const makeClient = (config, secret) =>
    createR2Client({
      accountId: String(config.accountId ?? "").trim(),
      bucket: String(config.bucket ?? "").trim(),
      accessKeyId: String(config.accessKeyId ?? "").trim(),
      secretAccessKey: secret,
      endpoint: String(config.endpoint ?? "").trim(),
      proxyUrl: String(config.proxyUrl ?? "").trim(),
    });

  const summaryLine = (done) =>
    `上传 ${done.uploaded}，下载 ${done.downloaded}，删除本机 ${done.deletedLocal}，删除云端 ${done.deletedRemote}，` +
    `冲突 ${done.conflicts}，跳过 ${done.skipped}，失败 ${done.errors}`;

  const plannedLine = (planned) =>
    `上传 ${planned.upload}，下载 ${planned.download}，删除本机 ${planned.deleteLocal}，` +
    `删除云端 ${planned.deleteRemote}，冲突 ${planned.conflict}，跳过 ${planned.skip}`;

  /** 当前唯一的同步任务（预览或执行）。同一时间只允许一个任务，避免并发写同一批文件。 */
  let activeJob = null;

  const runJob = async ({ dryRun, mode, allowBulkDelete, trigger }) => {
    if (activeJob) {
      log("warn", "已有同步任务在运行，本次请求已忽略");
      return;
    }
    const controller = new AbortController();
    activeJob = { controller };
    const label = `${dryRun ? "预览" : "同步"}（${MODE_LABELS[mode]}）`;
    try {
      await store.patchState({
        status: "running",
        detail: `${label}进行中…`,
        lastRunAt: Date.now(),
        lastMode: mode,
        lastDryRun: dryRun,
        lastError: "",
      });
      log("info", `开始${label}${trigger === "auto" ? "（定时触发）" : ""}`);

      const config = await store.config();
      const secret = await readSecret();
      const problem = problemOf(config, secret);
      if (problem) {
        throw new Error(problem);
      }
      const result = await runSync({
        config,
        client: makeClient(config, secret),
        mode,
        dryRun,
        allowBulkDelete,
        baseline: await store.baseline(),
        saveBaseline: dryRun ? null : store.saveBaseline,
        log,
        signal: controller.signal,
      });

      const { summary, plan } = result;
      if (dryRun) {
        await store.patchState({
          status: "idle",
          detail: "预览完成，未改动任何文件",
          lastFinishedAt: Date.now(),
          lastSummary: summary,
          lastPlan: plan,
          lastError: "",
        });
        log("info", `预览完成：${plannedLine(summary.planned)}`);
        return;
      }

      const failed = summary.done.errors;
      await store.patchState({
        status: failed > 0 ? "error" : "idle",
        detail: failed > 0 ? `完成，但有 ${failed} 个文件失败` : "同步完成",
        lastFinishedAt: Date.now(),
        lastSummary: summary,
        lastPlan: plan,
        lastError: failed > 0 ? `${failed} 个文件失败，详见运行日志` : "",
      });
      log(failed > 0 ? "error" : "info", `${label}完成：${summaryLine(summary.done)}`);
    } catch (error) {
      if (controller.signal.aborted) {
        // 用户主动取消：已完成的动作已写入基线，不算错误。
        await store.patchState({
          status: "idle",
          detail: "已取消，已完成的部分已保存进度",
          lastFinishedAt: Date.now(),
          lastError: "",
        });
        log("warn", `${label}已取消`);
        return;
      }
      const message = describe(error);
      await store.patchState({
        status: "error",
        detail: message,
        lastFinishedAt: Date.now(),
        lastError: message,
      });
      log("error", `${label}中止：${message}`);
    } finally {
      activeJob = null;
    }
  };

  const pingCloud = async () => {
    try {
      const config = await store.config();
      const secret = await readSecret();
      const problem = problemOf(config, secret);
      if (problem) {
        throw new Error(problem);
      }
      await makeClient(config, secret).ping();
      await store.patchState({ connection: { ok: true, at: Date.now(), message: "连接正常，已能访问存储桶" } });
      log("info", "R2 连接测试通过");
    } catch (error) {
      const message = describe(error);
      await store.patchState({ connection: { ok: false, at: Date.now(), message } });
      log("error", `R2 连接测试失败：${message}`);
    }
  };

  /** 处理面板指令。每条指令只执行一次：先记下 id，再执行。 */
  const handleCommand = async () => {
    const command = await store.command();
    if (!command || !command.id) {
      return;
    }
    const state = await store.state();
    if (command.id === state.lastCommandId) {
      return;
    }
    await store.patchState({ lastCommandId: command.id });
    if (Date.now() - Number(command.at ?? 0) > COMMAND_TTL_MS) {
      log("warn", `忽略过期的面板指令（${command.action}）`);
      return;
    }
    const fail = (error) => log("error", `指令执行失败：${describe(error)}`);
    switch (command.action) {
      case "ping":
        void pingCloud().catch(fail);
        break;
      case "preview":
        void runJob({ dryRun: true, mode: validMode(command.mode), allowBulkDelete: false, trigger: "manual" }).catch(
          fail,
        );
        break;
      case "run":
        void runJob({
          dryRun: false,
          mode: validMode(command.mode),
          allowBulkDelete: command.allowBulkDelete === true,
          trigger: "manual",
        }).catch(fail);
        break;
      case "cancel":
        if (activeJob) {
          activeJob.controller.abort();
          log("warn", "已请求取消同步；已完成的部分会保存进度");
        } else {
          log("info", "当前没有进行中的同步任务");
        }
        break;
      default:
        log("warn", `未知的面板指令：${command.action}`);
    }
  };

  /** 定时双向同步（autoIntervalMinutes > 0 时启用）。 */
  const maybeAuto = async () => {
    const config = await store.config();
    const minutes = Number(config.autoIntervalMinutes) || 0;
    if (minutes <= 0 || activeJob) {
      return;
    }
    const state = await store.state();
    if (Date.now() - Number(state.lastFinishedAt || 0) < minutes * 60_000) {
      return;
    }
    if (problemOf(config, await readSecret())) {
      return;
    }
    void runJob({ dryRun: false, mode: AUTO_MODE, allowBulkDelete: false, trigger: "auto" }).catch((error) =>
      log("error", `定时同步失败：${describe(error)}`),
    );
  };

  let ticking = false;
  const stopTimer = ctx.every(LOOP_INTERVAL_MS, () => {
    if (ticking) {
      return;
    }
    ticking = true;
    void (async () => {
      await syncHandoff();
      await handleCommand();
      await maybeAuto();
    })()
      .catch((error) => log("error", `后台循环失败：${describe(error)}`))
      .finally(() => {
        ticking = false;
      });
  });

  const abort = () => {
    stopTimer();
    activeJob?.controller.abort();
  };
  ctx.signal?.addEventListener("abort", abort, { once: true });

  await syncHandoff();
  const state = await store.state();
  if (state.status === "running") {
    // 上次同步在应用退出时被中断：已完成的动作都已写入基线（或可被下次同步自愈），状态复位即可。
    await store.patchState({ status: "idle", detail: "上次同步在应用退出前中断，已完成的部分已保存" });
    log("warn", "检测到上次同步在应用退出前中断，状态已复位");
  }
  await store.patchState({ hasSecret: Boolean(await readSecret(true)) });
  log("info", "Skills 云同步后台模块已启动");

  return () => {
    ctx.signal?.removeEventListener("abort", abort);
    abort();
  };
}
