/**
 * R2 客户端的 HTTP 层测试（本机回环，无需 Cloudflare 账号）：
 *   - 服务端独立验签：请求头与签名必须一致，否则服务端返回 403；
 *   - 分页、条件写入（If-Match / If-None-Match）、错误码解析；
 *   - CONNECT 代理隧道；
 *   - HTTPS（直连与经代理）：默认必须校验证书（不信任的自签名证书会失败），信任其 CA 后才成功。
 *     证书由 openssl 生成；找不到 openssl 时跳过 HTTPS 用例并明确提示。
 *
 * 运行：node test/http.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ACCESS_KEY, BUCKET, SECRET_KEY, startConnectProxy, startFakeR2 } from "./fake-r2.mjs";

const libUrl = (name) => pathToFileURL(fileURLToPath(new URL(`../lib/${name}`, import.meta.url))).href;
const { createR2Client, R2Error } = await import(libUrl("r2.mjs"));
const { md5Hex } = await import(libUrl("util.mjs"));

const ACCOUNT = "0123456789abcdef0123456789abcdef";
let passed = 0;
const failures = [];
const skipped = [];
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

const clientFor = (endpoint, overrides = {}) =>
  createR2Client({
    accountId: ACCOUNT,
    bucket: BUCKET,
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    endpoint,
    ...overrides,
  });

const opensslBinary = () => {
  for (const bin of ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "/usr/bin/openssl"]) {
    try {
      execFileSync(bin, ["version"], { stdio: "pipe" });
      return bin;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return null;
};

const makeSelfSigned = (bin, dir) => {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    bin,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "pipe" },
  );
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
};

const isCertificateError = (error) =>
  /self[- ]signed|certificate|CERT_/i.test(`${error?.code ?? ""} ${error?.message ?? ""}`);

console.log("\nHTTP 层（签名、分页、条件写入）");

const s3 = await startFakeR2({ pageSize: 2 });
try {
  await test("签名请求被服务端接受：ping、上传、下载、删除全部成功", async () => {
    const client = clientFor(s3.url);
    await client.ping();
    const put = await client.putObject("alpha/SKILL.md", Buffer.from("hello"));
    assert.equal(put.etag, md5Hex(Buffer.from("hello")));
    const got = await client.getObject("alpha/SKILL.md");
    assert.equal(got.body.toString("utf8"), "hello");
    await client.deleteObject("alpha/SKILL.md");
    assert.equal(await client.getObject("alpha/SKILL.md"), null);
    assert.equal(s3.stats.rejected, 0, "不应有任何被拒绝的签名");
    assert.ok(s3.stats.verified >= 5);
  });

  await test("分页列举：超过单页时自动翻页取全部对象（含中文与空格路径）", async () => {
    const client = clientFor(s3.url);
    const names = ["p/1.md", "p/2 空格.md", "p/3.md", "p/4.md", "p/5/中文.md"];
    for (const name of names) await client.putObject(name, Buffer.from(name));
    const listed = await client.listAll("p/");
    assert.deepEqual(listed.map((item) => item.key).sort(), [...names].sort());
    assert.ok(listed.every((item) => item.etag === md5Hex(Buffer.from(item.key))));
  });

  await test("条件写入：If-None-Match 只允许创建，If-Match 只允许覆盖已知版本", async () => {
    const client = clientFor(s3.url);
    await client.putObject("c/SKILL.md", Buffer.from("v1"), { ifNoneMatch: true });
    await assert.rejects(
      client.putObject("c/SKILL.md", Buffer.from("again"), { ifNoneMatch: true }),
      (error) => error instanceof R2Error && error.status === 412,
    );
    await assert.rejects(
      client.putObject("c/SKILL.md", Buffer.from("v2"), { ifMatch: "0".repeat(32) }),
      (error) => error instanceof R2Error && error.status === 412,
    );
    await client.putObject("c/SKILL.md", Buffer.from("v2"), { ifMatch: md5Hex(Buffer.from("v1")) });
    await assert.rejects(
      client.getObject("c/SKILL.md", { ifMatch: md5Hex(Buffer.from("v1")) }),
      (error) => error instanceof R2Error && error.status === 412,
    );
    const latest = await client.getObject("c/SKILL.md", { ifMatch: md5Hex(Buffer.from("v2")) });
    assert.equal(latest.body.toString("utf8"), "v2");
  });

  await test("不存在的对象：下载返回 null，删除不报错", async () => {
    const client = clientFor(s3.url);
    assert.equal(await client.getObject("missing/SKILL.md"), null);
    await client.deleteObject("missing/SKILL.md");
  });

  await test("错误密钥被服务端拒绝，错误码可读取", async () => {
    const client = clientFor(s3.url, { secretAccessKey: "wrong-secret-value-000000000000" });
    await assert.rejects(client.ping(), (error) => {
      assert.ok(error instanceof R2Error);
      assert.equal(error.status, 403);
      assert.equal(error.code, "SignatureDoesNotMatch");
      return true;
    });
    assert.ok(s3.stats.rejected >= 1);
  });

  console.log("\nCONNECT 代理");

  const proxy = await startConnectProxy();
  try {
    await test("经 CONNECT 隧道发出的请求成功，且确实走了代理", async () => {
      const before = proxy.stats.connects;
      const client = clientFor(s3.url, { proxyUrl: proxy.url });
      await client.ping();
      await client.putObject("proxy/SKILL.md", Buffer.from("via-proxy"));
      assert.equal((await client.getObject("proxy/SKILL.md")).body.toString("utf8"), "via-proxy");
      assert.ok(proxy.stats.connects - before >= 3, `隧道次数应至少为 3，实际 ${proxy.stats.connects - before}`);
    });

    await test("代理不可达时给出明确错误（而不是挂起）", async () => {
      const client = clientFor(s3.url, { proxyUrl: "http://127.0.0.1:1", timeoutMs: 5000 });
      await assert.rejects(client.ping(), (error) => error instanceof Error && error.message.length > 0);
    });
  } finally {
    await proxy.close();
  }

  const openssl = opensslBinary();
  if (!openssl) {
    skipped.push("HTTPS 全部用例（未找到 openssl）");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "r2-http-cert-"));
    try {
      const { key, cert } = makeSelfSigned(openssl, dir);
      const tls = await startFakeR2({ https: true, key, cert, pageSize: 2 });
      const tlsProxy = await startConnectProxy();
      try {
        console.log("\nHTTPS（自签名证书，仅本机回环）");

        await test("HTTPS 默认校验证书：不信任的自签名证书被拒绝（直连）", async () => {
          await assert.rejects(clientFor(tls.url).ping(), (error) => isCertificateError(error));
        });

        await test("HTTPS 直连：信任该 CA 后签名请求成功", async () => {
          const client = clientFor(tls.url, { tlsCa: cert });
          await client.ping();
          await client.putObject("tls/SKILL.md", Buffer.from("tls-direct"));
          assert.equal((await client.getObject("tls/SKILL.md")).body.toString("utf8"), "tls-direct");
        });

        await test("HTTPS 默认校验证书：经代理时同样被拒绝（TLS 套在隧道上）", async () => {
          await assert.rejects(
            clientFor(tls.url, { proxyUrl: tlsProxy.url }).ping(),
            (error) => isCertificateError(error),
          );
        });

        await test("HTTPS 经 CONNECT 代理：信任该 CA 后请求成功，且走了隧道", async () => {
          const before = tlsProxy.stats.connects;
          const client = clientFor(tls.url, { proxyUrl: tlsProxy.url, tlsCa: cert });
          await client.ping();
          await client.putObject("tls/proxy.md", Buffer.from("tls-proxy"));
          assert.equal((await client.getObject("tls/proxy.md")).body.toString("utf8"), "tls-proxy");
          assert.ok(tlsProxy.stats.connects - before >= 2);
        });
      } finally {
        await tlsProxy.close();
        await tls.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
} finally {
  await s3.close();
}

for (const item of skipped) console.log(`  - 跳过：${item}`);
console.log(`\n结果：${passed} 通过，${failures.length} 失败，${skipped.length} 跳过`);
if (failures.length > 0) {
  console.log(`失败项：\n  - ${failures.join("\n  - ")}`);
  process.exitCode = 1;
}
