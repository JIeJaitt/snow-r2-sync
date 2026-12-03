/**
 * 离线测试（无需 Cloudflare 账号）：
 *   1. AWS SigV4 官方测试向量，验证签名实现；
 *   2. 同步决策表与安全守卫；
 *   3. 基于内存假 R2 的端到端同步场景（上传 / 下载 / 冲突 / 删除 / 备份 / 守卫 / 412 竞争 / 预览）。
 *
 * 运行：node test/sync.test.mjs
 * 每个场景都把 USERPROFILE 与 HOME 指向临时目录，不会触碰真实的 ~/.snow 或 ~/.agents。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const libUrl = (name) => pathToFileURL(fileURLToPath(new URL(`../lib/${name}`, import.meta.url))).href;
const { R2Error, canonicalQuery, parseEndpoint, parseProxy, signRequest, toAmzDate } = await import(
  libUrl("r2.mjs")
);
const { buildPlan, decide } = await import(libUrl("plan.mjs"));
const { BulkDeleteError, normalizePrefix, parseExcluded, runSync } = await import(libUrl("sync.mjs"));
const { isSafeRel, md5Hex } = await import(libUrl("util.mjs"));

let passed = 0;
const failures = [];
const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n      ${error?.message ?? error}`);
  }
};

/* ---------- 1. SigV4 官方测试向量 ---------- */

console.log("\nSigV4");

await test("get-vanilla（AWS 官方向量，不带 x-amz-content-sha256）", () => {
  const { signature } = signRequest({
    method: "GET",
    path: "/",
    headers: { host: "example.amazonaws.com" },
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    amzDate: "20150830T123600Z",
    region: "us-east-1",
    service: "service",
    addContentSha: false,
  });
  assert.equal(signature, "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
});

await test("S3 GET Object 官方示例（含 Range 与 x-amz-content-sha256）", () => {
  const { headers, signature } = signRequest({
    method: "GET",
    path: "/test.txt",
    headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9" },
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    amzDate: "20130524T000000Z",
    region: "us-east-1",
    service: "s3",
  });
  assert.equal(headers["x-amz-content-sha256"], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
});

await test("toAmzDate 与查询串编码", () => {
  assert.equal(toAmzDate(new Date("2015-08-30T12:36:00Z")), "20150830T123600Z");
  assert.equal(canonicalQuery({ prefix: "a b/c", "list-type": "2" }), "list-type=2&prefix=a%20b%2Fc");
});

/* ---------- 2. 决策表与守卫 ---------- */

console.log("\n决策表");

const DECISIONS = [
  // [说明, local, remote, base, mode, 期望动作]
  ["都不存在且无基线", null, null, null, "sync", "none"],
  ["双方都已删除（清理基线）", null, null, "B", "sync", "forget"],
  ["两边内容相同（只更新基线）", "X", "X", null, "sync", "sync-base"],
  ["仅本机新增 → 上传", "X", null, null, "sync", "upload"],
  ["仅云端新增 → 下载", null, "R", null, "sync", "download"],
  ["两边都是新文件但内容不同 → 冲突", "L", "R", null, "sync", "conflict"],
  ["云端改动、本机未改 → 下载", "B", "R", "B", "sync", "download"],
  ["本机改动、云端未改 → 上传", "L", "B", "B", "sync", "upload"],
  ["两边都改动 → 冲突", "L", "R", "B", "sync", "conflict"],
  ["本机删除、云端未改 → 删云端（备份）", null, "B", "B", "sync", "deleteRemote"],
  ["云端删除、本机未改 → 删本机（备份）", "B", null, "B", "sync", "deleteLocal"],
  ["本机改动、云端删除 → 冲突", "L", null, "B", "sync", "conflict"],
  ["云端改动、本机删除 → 冲突", null, "R", "B", "sync", "conflict"],
  ["推送：本机覆盖已改动的云端", "L", "R", "B", "push", "upload"],
  ["推送：本机删除且云端未改 → 删云端", null, "B", "B", "push", "deleteRemote"],
  ["推送：本机删除但云端已改 → 保留云端", null, "R", "B", "push", "skip"],
  ["推送：云端独有的从未同步文件 → 不动", null, "R", null, "push", "none"],
  ["推送：本机新增 → 上传", "L", null, null, "push", "upload"],
  ["拉取：云端覆盖已改动的本机", "L", "R", "B", "pull", "download"],
  ["拉取：本机缺失 → 下载", null, "B", "B", "pull", "download"],
  ["拉取：云端删除且本机未改 → 删本机", "B", null, "B", "pull", "deleteLocal"],
  ["拉取：云端删除但本机已改 → 保留本机", "L", null, "B", "pull", "skip"],
  ["拉取：本机独有的从未同步文件 → 不动", "L", null, null, "pull", "none"],
];

for (const [label, local, remote, base, mode, expected] of DECISIONS) {
  await test(`${mode}: ${label}`, () => {
    assert.equal(decide({ local, remote, base, mode }).action, expected);
  });
}

await test("守卫：本机目录整体缺失时不删除云端文件", () => {
  const plan = buildPlan({
    local: new Map(),
    remote: new Map([["snow/a/SKILL.md", "B"]]),
    baseline: new Map([["snow/a/SKILL.md", "B"]]),
    mode: "sync",
    guards: { localRootMissing: new Set(["snow"]) },
  });
  assert.equal(plan[0].action, "skip");
  assert.equal(plan[0].reason, "local-root-missing");
});

await test("守卫：云端目录为空时不删除本机文件", () => {
  const plan = buildPlan({
    local: new Map([["snow/a/SKILL.md", "B"]]),
    remote: new Map(),
    baseline: new Map([["snow/a/SKILL.md", "B"]]),
    mode: "sync",
    guards: { remoteRootEmpty: new Set(["snow"]) },
  });
  assert.equal(plan[0].action, "skip");
  assert.equal(plan[0].reason, "remote-root-empty");
});

/* ---------- 3. 纯函数 ---------- */

console.log("\n路径与参数");

await test("isSafeRel 拒绝路径穿越、隐藏段、绝对路径与反斜杠", () => {
  assert.equal(isSafeRel("team/release/SKILL.md"), true);
  for (const bad of ["a/../b", ".git/x", "a//b", "/abs", "C:x", "a\\b", "", "./a"]) {
    assert.equal(isSafeRel(bad), false, `应拒绝：${bad}`);
  }
});

await test("normalizePrefix 与 parseExcluded", () => {
  assert.equal(normalizePrefix("/snow-skills/"), "snow-skills");
  assert.equal(normalizePrefix(""), "");
  assert.throws(() => normalizePrefix("a/../b"));
  assert.deepEqual(parseExcluded("snow-app-docs, team\\release\n/x/"), ["snow-app-docs", "team/release", "x"]);
});

/* ---------- 4. 端到端（内存假 R2） ---------- */

console.log("\n端到端同步");

const createFakeR2 = () => {
  const objects = new Map();
  const fake = {
    objects,
    beforePut: null,
    async listAll(prefix) {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, etag: value.etag, size: value.body.length }));
    },
    async getObject(key, { ifMatch = null } = {}) {
      const value = objects.get(key);
      if (!value) return null;
      if (ifMatch && value.etag !== ifMatch) throw new R2Error(412, "PreconditionFailed", "PreconditionFailed");
      return { body: Buffer.from(value.body), etag: value.etag };
    },
    async putObject(key, data, { ifMatch = null, ifNoneMatch = false } = {}) {
      if (fake.beforePut) {
        const hook = fake.beforePut;
        fake.beforePut = null;
        hook(key);
      }
      const current = objects.get(key);
      if (ifNoneMatch && current) throw new R2Error(412, "PreconditionFailed", "PreconditionFailed");
      if (ifMatch && (!current || current.etag !== ifMatch)) {
        throw new R2Error(412, "PreconditionFailed", "PreconditionFailed");
      }
      const etag = md5Hex(data);
      objects.set(key, { body: Buffer.from(data), etag });
      return { etag };
    },
    async deleteObject(key) {
      objects.delete(key);
    },
  };
  return fake;
};

const freshEnv = async () => {
  const home = await mkdtemp(join(tmpdir(), "skill-sync-test-"));
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  const fake = createFakeR2();
  let baseline = new Map();
  const logs = [];
  const sync = ({ config = {}, mode = "sync", dryRun = false, allowBulkDelete = false } = {}) =>
    runSync({
      config: { syncSnow: true, syncAgents: true, excludeIds: "snow-app-docs", prefix: "snow-skills", ...config },
      client: fake,
      mode,
      dryRun,
      allowBulkDelete,
      baseline,
      saveBaseline: dryRun
        ? null
        : async (map) => {
            baseline = new Map(map);
          },
      log: (level, text) => logs.push(`${level}: ${text}`),
    });
  return {
    home,
    fake,
    sync,
    logs,
    getBaseline: () => baseline,
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
};

const rootDir = (home, rootKey) => join(home, rootKey === "snow" ? ".snow" : ".agents", "skills");
const localPath = (home, rootKey, rel) => join(rootDir(home, rootKey), ...rel.split("/"));

const writeLocal = async (env, rootKey, rel, text) => {
  const abs = localPath(env.home, rootKey, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, text);
};

const readLocal = async (env, rootKey, rel) => {
  try {
    return await readFile(localPath(env.home, rootKey, rel), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

const cloudText = (env, key) => {
  const value = env.fake.objects.get(key);
  return value ? value.body.toString("utf8") : null;
};

const walkFiles = async (dir) => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else out.push(full);
  }
  return out;
};

/** 在备份目录中查找以 relPath（如 snow/alpha/SKILL.md）结尾的文件内容。 */
const backupTexts = async (env, relPath) => {
  const files = await walkFiles(join(env.home, ".snowapp", "skill-sync-backups"));
  const suffix = sep + relPath.split("/").join(sep);
  return Promise.all(files.filter((file) => file.endsWith(suffix)).map((file) => readFile(file, "utf8")));
};

const withEnv = async (fn) => {
  const env = await freshEnv();
  try {
    await fn(env);
  } finally {
    await env.cleanup();
  }
};

const P = "snow-skills";

await test("首次同步：本机新文件上传到云端并写入基线", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await writeLocal(env, "snow", "alpha/notes/x.md", "X");
    const result = await env.sync();
    assert.equal(result.summary.done.uploaded, 2);
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), "A1");
    assert.equal(cloudText(env, `${P}/snow/alpha/notes/x.md`), "X");
    assert.equal(env.getBaseline().size, 2);
  }));

await test("无变化时再次同步不产生任何动作", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    const again = await env.sync();
    const d = again.summary.done;
    assert.equal(d.uploaded + d.downloaded + d.deletedLocal + d.deletedRemote + d.conflicts + d.errors, 0);
  }));

await test("云端修改后下载到本机", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    await env.fake.putObject(`${P}/snow/alpha/SKILL.md`, Buffer.from("A2"));
    const result = await env.sync();
    assert.equal(result.summary.done.downloaded, 1);
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), "A2");
  }));

await test("两边都改动：报告冲突且两边内容都不被覆盖", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    await writeLocal(env, "snow", "alpha/SKILL.md", "L3");
    await env.fake.putObject(`${P}/snow/alpha/SKILL.md`, Buffer.from("C3"));
    const result = await env.sync();
    assert.equal(result.summary.done.conflicts, 1);
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), "L3");
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), "C3");
    assert.ok(env.logs.some((line) => line.includes("冲突")));
  }));

await test("本机删除传播到云端，删除前云端内容进入备份", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    await rm(localPath(env.home, "snow", "alpha/SKILL.md"));
    const result = await env.sync();
    assert.equal(result.summary.done.deletedRemote, 1);
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), null);
    assert.deepEqual(await backupTexts(env, "snow/alpha/SKILL.md"), ["A1"]);
  }));

await test("云端删除传播到本机，删除前本机内容进入备份", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await writeLocal(env, "snow", "alpha/notes/x.md", "X");
    await env.sync();
    env.fake.objects.delete(`${P}/snow/alpha/SKILL.md`);
    const result = await env.sync();
    assert.equal(result.summary.done.deletedLocal, 1);
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), null);
    assert.equal(await readLocal(env, "snow", "alpha/notes/x.md"), "X");
    assert.deepEqual(await backupTexts(env, "snow/alpha/SKILL.md"), ["A1"]);
  }));

await test("守卫：整个本机目录丢失时不删除云端（防误删）", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await writeLocal(env, "snow", "alpha/notes/x.md", "X");
    await env.sync();
    await rm(rootDir(env.home, "snow"), { recursive: true, force: true });
    const result = await env.sync();
    assert.equal(result.summary.planned.deleteRemote, 0);
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), "A1");
    assert.equal(cloudText(env, `${P}/snow/alpha/notes/x.md`), "X");
  }));

await test("守卫：云端被清空时不删除本机文件（防误删）", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    env.fake.objects.clear();
    const result = await env.sync();
    assert.equal(result.summary.done.deletedLocal, 0);
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), "A1");
  }));

await test("推送模式以本机为准，覆盖前备份被覆盖的云端内容", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    await env.fake.putObject(`${P}/snow/alpha/SKILL.md`, Buffer.from("C2"));
    await writeLocal(env, "snow", "alpha/SKILL.md", "L2");
    const result = await env.sync({ mode: "push" });
    assert.equal(result.summary.done.uploaded, 1);
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), "L2");
    assert.deepEqual(await backupTexts(env, "snow/alpha/SKILL.md"), ["C2"]);
  }));

await test("拉取模式以云端为准，覆盖前备份本机未同步的改动", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    await writeLocal(env, "snow", "alpha/SKILL.md", "L2");
    const result = await env.sync({ mode: "pull" });
    assert.equal(result.summary.done.downloaded, 1);
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), "A1");
    assert.deepEqual(await backupTexts(env, "snow/alpha/SKILL.md"), ["L2"]);
  }));

await test("排除的 Skill（snow-app-docs）不参与同步", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "snow-app-docs/SKILL.md", "DOCS");
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await env.sync();
    assert.equal(cloudText(env, `${P}/snow/snow-app-docs/SKILL.md`), null);
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), "A1");
    assert.equal(await readLocal(env, "snow", "snow-app-docs/SKILL.md"), "DOCS");
  }));

await test("不含 SKILL.md 的散落文件不同步；agents 根目录正常同步", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "loose.md", "L");
    await writeLocal(env, "agents", "team/release/SKILL.md", "R");
    await env.sync();
    assert.equal(cloudText(env, `${P}/snow/loose.md`), null);
    assert.equal(cloudText(env, `${P}/agents/team/release/SKILL.md`), "R");
  }));

await test("关闭某个根目录后不读取、不改动其文件", () =>
  withEnv(async (env) => {
    await writeLocal(env, "agents", "dingtalk-x/SKILL.md", "D");
    await env.sync({ config: { syncAgents: false } });
    assert.equal(cloudText(env, `${P}/agents/dingtalk-x/SKILL.md`), null);
    assert.equal(await readLocal(env, "agents", "dingtalk-x/SKILL.md"), "D");
  }));

await test("云端异常键（路径穿越、分片 ETag）被忽略，不会写到 Skills 目录之外", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    env.fake.objects.set(`${P}/snow/../evil/SKILL.md`, { body: Buffer.from("E"), etag: md5Hex("E") });
    env.fake.objects.set(`${P}/snow/multi/SKILL.md`, {
      body: Buffer.from("M"),
      etag: "0123456789abcdef0123456789abcdef-2",
    });
    const result = await env.sync();
    assert.ok(result.summary.ignored >= 2);
    assert.equal(await readLocal(env, "snow", "multi/SKILL.md"), null);
    assert.equal(await readLocal(env, "snow", "../evil/SKILL.md"), null);
    assert.equal(cloudText(env, `${P}/snow/multi/SKILL.md`), "M");
  }));

await test("并发竞争：上传时云端已被他人创建，记为跳过而非失败", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "B1");
    env.fake.beforePut = (key) => {
      env.fake.objects.set(key, { body: Buffer.from("RACE"), etag: md5Hex("RACE") });
    };
    const result = await env.sync();
    assert.equal(result.summary.done.errors, 0);
    assert.ok(result.summary.done.skipped >= 1);
    assert.equal(cloudText(env, `${P}/snow/alpha/SKILL.md`), "RACE");
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), "B1");
  }));

await test("预览（dryRun）不改动云端、本机与基线", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    const result = await env.sync({ dryRun: true });
    assert.equal(result.summary.planned.upload, 1);
    assert.equal(result.summary.done, null);
    assert.equal(env.fake.objects.size, 0);
    assert.equal(env.getBaseline().size, 0);
  }));

await test("批量删除保护：超过基线一半时在写入前中止，允许后才执行", () =>
  withEnv(async (env) => {
    for (let i = 0; i < 12; i += 1) await writeLocal(env, "snow", `s${i}/SKILL.md`, `v${i}`);
    await env.sync();
    for (let i = 0; i < 10; i += 1) await rm(localPath(env.home, "snow", `s${i}/SKILL.md`));
    await assert.rejects(env.sync(), (error) => error instanceof BulkDeleteError && /删除 10 个文件/.test(error.message));
    assert.equal(env.fake.objects.size, 12, "被拒绝时云端不应有任何改动");
    const result = await env.sync({ allowBulkDelete: true });
    assert.equal(result.summary.done.deletedRemote, 10);
    assert.equal(env.fake.objects.size, 2);
  }));

await test("少量删除（低于阈值）不触发批量保护", () =>
  withEnv(async (env) => {
    for (let i = 0; i < 12; i += 1) await writeLocal(env, "snow", `s${i}/SKILL.md`, `v${i}`);
    await env.sync();
    for (let i = 0; i < 3; i += 1) await rm(localPath(env.home, "snow", `s${i}/SKILL.md`));
    const result = await env.sync();
    assert.equal(result.summary.done.deletedRemote, 3);
  }));

await test("守卫：云端只剩被忽略的异常对象时，不因此删除本机文件", () =>
  withEnv(async (env) => {
    await writeLocal(env, "snow", "alpha/SKILL.md", "A1");
    await writeLocal(env, "snow", "beta/SKILL.md", "B1");
    await env.sync();
    // alpha 变成分片风格的 ETag（被忽略）；beta 从云端消失。云端 snow 根目录没有任何可用对象。
    env.fake.objects.set(`${P}/snow/alpha/SKILL.md`, {
      body: Buffer.from("A1"),
      etag: "0123456789abcdef0123456789abcdef-2",
    });
    env.fake.objects.delete(`${P}/snow/beta/SKILL.md`);
    const result = await env.sync();
    assert.equal(result.summary.done.deletedLocal, 0);
    assert.equal(await readLocal(env, "snow", "beta/SKILL.md"), "B1");
    assert.equal(await readLocal(env, "snow", "alpha/SKILL.md"), "A1");
  }));

await test("R2 端点校验：默认域名、自定义域名通过；路径、协议与账户 ID 错误被拒绝", () => {
  const account = "0123456789abcdef0123456789abcdef";
  assert.equal(parseEndpoint("", account).hostname, `${account}.r2.cloudflarestorage.com`);
  assert.equal(parseEndpoint("https://x.eu.example.com", account).hostname, "x.eu.example.com");
  assert.throws(() => parseEndpoint("", "not-an-id"), /账户 ID/);
  assert.throws(() => parseEndpoint("https://x.example.com/bucket", account), /不能包含路径/);
  assert.throws(() => parseEndpoint("ftp://x.example.com", account), /https/);
});

await test("代理地址校验：http/https 通过；socks5 与非法地址被拒绝", () => {
  assert.equal(parseProxy("http://127.0.0.1:7890").port, "7890");
  assert.throws(() => parseProxy("socks5://127.0.0.1:1080"), /socks5/);
  assert.throws(() => parseProxy("not a url"), /格式不正确/);
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  console.log(`失败项：\n  - ${failures.join("\n  - ")}`);
  process.exitCode = 1;
}
