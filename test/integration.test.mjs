/**
 * 端到端集成测试：完整同步流程经真实的签名 HTTP 请求，跑在本机假 R2 上（无需 Cloudflare 账号）。
 * 覆盖：首次上传、无变化、云端改动下载、双方改动冲突、预览不写入、本机删除传播（含备份）、
 * 拉取模式覆盖（含备份）。每个场景都把 HOME/USERPROFILE 指向临时目录，不触碰真实的 ~/.snow 或 ~/.agents。
 *
 * 运行：node test/integration.test.mjs
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ACCESS_KEY, BUCKET, SECRET_KEY, startFakeR2 } from "./fake-r2.mjs";

const libUrl = (name) => pathToFileURL(fileURLToPath(new URL(`../lib/${name}`, import.meta.url))).href;
const { createR2Client } = await import(libUrl("r2.mjs"));
const { runSync } = await import(libUrl("sync.mjs"));
const { md5Hex } = await import(libUrl("util.mjs"));

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const PREFIX = "it";
let passed = 0;
const failures = [];

const home = await mkdtemp(join(tmpdir(), "skill-sync-it-"));
process.env.USERPROFILE = home;
process.env.HOME = home;

const s3 = await startFakeR2({ pageSize: 3 });
const client = createR2Client({
  accountId: ACCOUNT,
  bucket: BUCKET,
  accessKeyId: ACCESS_KEY,
  secretAccessKey: SECRET_KEY,
  endpoint: s3.url,
});

let baseline = new Map();
const config = {
  syncSnow: true,
  syncAgents: true,
  excludeIds: "snow-app-docs",
  prefix: PREFIX,
};
const sync = ({ mode = "sync", dryRun = false, allowBulkDelete = false } = {}) =>
  runSync({
    config,
    client,
    mode,
    dryRun,
    allowBulkDelete,
    baseline,
    saveBaseline: dryRun
      ? null
      : async (map) => {
          baseline = new Map(map);
        },
    log: () => {},
  });

const local = (root, rel) => join(home, root === "snow" ? ".snow" : ".agents", "skills", ...rel.split("/"));
const writeLocal = async (root, rel, text) => {
  await mkdir(dirname(local(root, rel)), { recursive: true });
  await writeFile(local(root, rel), text);
};
const readLocal = async (root, rel) => {
  try {
    return await readFile(local(root, rel), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const remoteText = async (key) => {
  const got = await client.getObject(key);
  return got ? got.body.toString("utf8") : null;
};
const backupFiles = async () => {
  const base = join(home, ".snowapp", "skill-sync-backups");
  const out = [];
  const walk = async (dir) => {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(full);
    }
  };
  await walk(base);
  return out;
};

const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n      ${error?.stack ?? error}`);
  }
};

console.log("\n端到端（签名 HTTP → 假 R2）");

try {
  await writeLocal("snow", "alpha/SKILL.md", "A1");
  await writeLocal("snow", "alpha/notes.md", "N1");
  await writeLocal("agents", "beta/SKILL.md", "B1");
  await writeLocal("snow", "snow-app-docs/SKILL.md", "DOCS");

  await test("首次同步：三个 Skill 文件上传，内置文档被排除，云端 ETag 等于 MD5", async () => {
    const result = await sync();
    assert.equal(result.summary.done.uploaded, 3);
    assert.equal(await remoteText(`${PREFIX}/snow/alpha/SKILL.md`), "A1");
    assert.equal(await remoteText(`${PREFIX}/agents/beta/SKILL.md`), "B1");
    assert.equal(await remoteText(`${PREFIX}/snow/snow-app-docs/SKILL.md`), null);
    const stored = s3.objects.get(`${PREFIX}/snow/alpha/SKILL.md`);
    assert.equal(stored.etag, md5Hex(Buffer.from("A1")));
    assert.equal(baseline.size, 3);
  });

  await test("无变化再次同步：不产生任何写入请求", async () => {
    const before = { ...s3.stats };
    const result = await sync();
    const done = result.summary.done;
    assert.equal(done.uploaded + done.downloaded + done.deletedLocal + done.deletedRemote + done.conflicts, 0);
    assert.equal(s3.stats.puts, before.puts);
    assert.equal(s3.stats.deletes, before.deletes);
  });

  await test("预览（dryRun）：计划正确，且不发出任何写入请求", async () => {
    await writeLocal("snow", "alpha/SKILL.md", "A2");
    const before = { ...s3.stats };
    const result = await sync({ dryRun: true });
    assert.equal(result.summary.planned.upload, 1);
    assert.equal(s3.stats.puts, before.puts);
    assert.equal(await remoteText(`${PREFIX}/snow/alpha/SKILL.md`), "A1");
  });

  await test("本机改动后同步上传，云端内容更新", async () => {
    const result = await sync();
    assert.equal(result.summary.done.uploaded, 1);
    assert.equal(await remoteText(`${PREFIX}/snow/alpha/SKILL.md`), "A2");
  });

  await test("另一台设备改动云端后，本机下载到最新内容", async () => {
    await client.putObject(`${PREFIX}/agents/beta/SKILL.md`, Buffer.from("B2"));
    const result = await sync();
    assert.equal(result.summary.done.downloaded, 1);
    assert.equal(await readLocal("agents", "beta/SKILL.md"), "B2");
  });

  await test("双方都改动：标记冲突，两边内容都保留", async () => {
    await writeLocal("snow", "alpha/SKILL.md", "LOCAL-EDIT");
    await client.putObject(`${PREFIX}/snow/alpha/SKILL.md`, Buffer.from("REMOTE-EDIT"));
    const result = await sync();
    assert.equal(result.summary.done.conflicts, 1);
    assert.equal(await readLocal("snow", "alpha/SKILL.md"), "LOCAL-EDIT");
    assert.equal(await remoteText(`${PREFIX}/snow/alpha/SKILL.md`), "REMOTE-EDIT");
    // 冲突不改基线：下次仍会报告冲突，直到用户选定一侧（推送或拉取）
    assert.equal(baseline.get("snow/alpha/SKILL.md"), md5Hex(Buffer.from("A2")));
  });

  await test("推送模式选定本机：云端被覆盖，旧云端版本进入备份", async () => {
    const result = await sync({ mode: "push" });
    assert.equal(result.summary.done.uploaded, 1);
    assert.equal(await remoteText(`${PREFIX}/snow/alpha/SKILL.md`), "LOCAL-EDIT");
    const backups = await backupFiles();
    const contents = await Promise.all(backups.map((file) => readFile(file, "utf8")));
    assert.ok(contents.includes("REMOTE-EDIT"), "覆盖前的云端版本应已备份");
  });

  await test("本机删除：云端对应文件被删除，删除前内容进入备份", async () => {
    await rm(local("snow", "alpha/notes.md"));
    const result = await sync();
    assert.equal(result.summary.done.deletedRemote, 1);
    assert.equal(await remoteText(`${PREFIX}/snow/alpha/notes.md`), null);
    const backups = await backupFiles();
    const contents = await Promise.all(backups.map((file) => readFile(file, "utf8")));
    assert.ok(contents.includes("N1"));
  });

  await test("拉取模式选定云端：本机被覆盖，本机版本进入备份", async () => {
    await writeLocal("snow", "alpha/SKILL.md", "LOCAL-UNSYNCED");
    await client.putObject(`${PREFIX}/snow/alpha/SKILL.md`, Buffer.from("CLOUD-WINS"));
    const result = await sync({ mode: "pull" });
    assert.equal(result.summary.done.downloaded, 1);
    assert.equal(await readLocal("snow", "alpha/SKILL.md"), "CLOUD-WINS");
    const backups = await backupFiles();
    const contents = await Promise.all(backups.map((file) => readFile(file, "utf8")));
    assert.ok(contents.includes("LOCAL-UNSYNCED"));
  });

  await test("签名全部通过：整个流程中服务端没有拒绝任何请求", async () => {
    assert.equal(s3.stats.rejected, 0);
    assert.ok(s3.stats.verified > 10);
  });
} finally {
  await s3.close();
  await rm(home, { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  console.log(`失败项：\n  - ${failures.join("\n  - ")}`);
  process.exitCode = 1;
}
