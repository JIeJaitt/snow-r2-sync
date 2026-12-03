/**
 * 本机 Skills 目录的扫描、读写与备份。
 *
 * 安全原则：任何 I/O 错误都向上抛出并中止本次同步。绝不把"读不到"的文件当作"已删除"，
 * 否则一次权限错误就会变成对云端的误删。
 */
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { isSafeRel, md5Hex, randomSuffix } from "./util.mjs";

export const ROOTS = {
  snow: { label: "~/.snow/skills", dir: () => join(homedir(), ".snow", "skills") },
  agents: { label: "~/.agents/skills", dir: () => join(homedir(), ".agents", "skills") },
};

/** 覆盖或删除前的备份目录（位于用户主目录下的 .snowapp，与应用数据并列）。 */
export const backupBase = () => join(homedir(), ".snowapp", "skill-sync-backups");

const MAX_DEPTH = 12;
const SKIP_NAMES = new Set(["node_modules", "__pycache__", "Thumbs.db", "desktop.ini"]);

export const isExcludedRel = (rel, excluded) => excluded.some((id) => rel === id || rel.startsWith(`${id}/`));

/**
 * 扫描一个根目录。只收录位于某个 SKILL.md 目录之内（含嵌套）的普通文件；
 * 以 "." 开头的条目与 node_modules 等依赖目录不参与同步。
 * 返回 { exists, files: Map<key, {md5,size,abs,rel}>, ignored: Map<key, reason> }，key 形如 "snow/相对路径"。
 */
export const scanRoot = async ({ rootKey, dir, excluded = [], maxFiles, maxBytes }) => {
  const files = new Map();
  const ignored = new Map();
  let info;
  try {
    info = await stat(dir);
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, files, ignored };
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`${dir} 不是目录`);

  const walk = async (absDir, relDir, inSkill, depth) => {
    if (depth > MAX_DEPTH) throw new Error(`目录层级超过 ${MAX_DEPTH} 层（可能存在循环符号链接），已中止`);
    const entries = await readdir(absDir, { withFileTypes: true });
    const inside = inSkill || entries.some((entry) => entry.name === "SKILL.md");
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".") || SKIP_NAMES.has(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (isExcludedRel(rel, excluded)) continue;
      const key = `${rootKey}/${rel}`;
      const abs = join(absDir, name);
      let stats;
      try {
        stats = await stat(abs);
      } catch {
        // 悬空符号链接等：只有位于 Skill 内时才记为忽略，避免把它当作删除。
        if (inside) ignored.set(key, "stat-failed");
        continue;
      }
      if (stats.isDirectory()) {
        await walk(abs, rel, inside, depth + 1);
        continue;
      }
      if (!stats.isFile() || !inside) continue;
      if (!isSafeRel(rel)) {
        ignored.set(key, "unsafe-name");
        continue;
      }
      if (stats.size > maxBytes) {
        ignored.set(key, "too-large");
        continue;
      }
      let data;
      try {
        data = await readFile(abs);
      } catch {
        ignored.set(key, "read-failed");
        continue;
      }
      files.set(key, { md5: md5Hex(data), size: data.length, abs, rel });
      if (files.size > maxFiles) throw new Error(`本机 Skill 文件超过 ${maxFiles} 个，已中止以防误删`);
    }
  };

  await walk(dir, "", false, 0);
  return { exists: true, files, ignored };
};

/** 读取文件；不存在返回 null，其它错误照常抛出。 */
export const readIfExists = async (abs) => {
  try {
    return await readFile(abs);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

/** 原子写入：先写临时文件再重命名，中途失败不会留下半截 Skill 文件。 */
export const writeLocalAtomic = async (abs, data) => {
  await mkdir(dirname(abs), { recursive: true });
  const temp = `${abs}.${randomSuffix()}.snow-sync-tmp`;
  await writeFile(temp, data);
  try {
    await rename(temp, abs);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
};

/** 删除本机文件，并清理因此变空的父目录（不会越过根目录）。 */
export const removeLocal = async (rootDir, abs) => {
  await rm(abs, { force: true });
  let dir = dirname(abs);
  while (dir.length > rootDir.length && dir.startsWith(rootDir + sep)) {
    try {
      await rmdir(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
};

/** 把内容写入备份批次目录，保留 "rootKey/相对路径" 结构。 */
export const writeBackup = async (runDir, key, data) => {
  const target = join(runDir, ...key.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
  return target;
};

/** 只保留最近 keep 个备份批次（目录名以时间戳开头，按名称倒序即时间倒序）。 */
export const pruneBackups = async (base, keep) => {
  let names = [];
  try {
    names = await readdir(base);
  } catch {
    return;
  }
  names.sort().reverse();
  for (const name of names.slice(keep)) {
    await rm(join(base, name), { recursive: true, force: true }).catch(() => {});
  }
};
