/**
 * 测试用假 R2（S3 兼容）服务器与 CONNECT 代理，仅监听 127.0.0.1。
 *
 * 服务端独立重算 SigV4 签名（与客户端的实现分开编写），只有签名一致的请求才会被接受，
 * 因此能验证"发出去的请求确实是签过名的、头部与签名一致"。
 * 行为对齐 R2 文档：ListObjectsV2 分页、PutObject 的 Content-MD5 / If-Match / If-None-Match、
 * GetObject 的 If-Match、DeleteObject 幂等。
 */
import { createHash, createHmac } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect } from "node:net";

export const ACCESS_KEY = "AKIATESTACCESSKEY01";
export const SECRET_KEY = "test-secret-key-0123456789abcdef";
export const BUCKET = "skills-test";

const md5Hex = (buf) => createHash("md5").update(buf).digest("hex");
const md5Raw = (buf) => createHash("md5").update(buf).digest();
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

const rfc3986 = (value) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const parseQuery = (raw) =>
  raw
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf("=");
      const name = at >= 0 ? pair.slice(0, at) : pair;
      const value = at >= 0 ? pair.slice(at + 1) : "";
      return [decodeURIComponent(name.replace(/\+/g, " ")), decodeURIComponent(value.replace(/\+/g, " "))];
    });

const canonicalQuery = (raw) =>
  parseQuery(raw)
    .map(([name, value]) => [rfc3986(name), rfc3986(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");

/** 服务端验签：返回 { ok, reason }。 */
export const verifySignature = (req, rawPath, rawQuery, body) => {
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      req.headers.authorization ?? "",
    );
  if (!match) return { ok: false, reason: "authorization 格式错误" };
  const [, keyId, scope, signedHeaders, signature] = match;
  if (keyId !== ACCESS_KEY) return { ok: false, reason: "未知的 Access Key ID" };
  const payloadHash = req.headers["x-amz-content-sha256"];
  if (payloadHash !== sha256Hex(body)) return { ok: false, reason: "x-amz-content-sha256 与实际内容不符" };

  const canonicalHeaders = signedHeaders
    .split(";")
    .map((name) => `${name}:${String(req.headers[name] ?? "").trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const canonicalRequest = [req.method, rawPath, canonicalQuery(rawQuery), canonicalHeaders, signedHeaders, payloadHash].join(
    "\n",
  );
  const [date, region, service] = scope.split("/");
  const stringToSign = ["AWS4-HMAC-SHA256", req.headers["x-amz-date"], scope, sha256Hex(canonicalRequest)].join("\n");
  let key = hmac(`AWS4${SECRET_KEY}`, date);
  key = hmac(key, region);
  key = hmac(key, service);
  key = hmac(key, "aws4_request");
  const expected = createHmac("sha256", key).update(stringToSign).digest("hex");
  return expected === signature ? { ok: true, reason: "" } : { ok: false, reason: "签名不匹配" };
};

const escapeXml = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const sendXml = (res, status, code, message, extraHeaders = {}) => {
  res.writeHead(status, { "content-type": "application/xml", ...extraHeaders });
  res.end(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`,
  );
};

/**
 * 启动假 R2。options.https 为 true 时需要 key/cert（PEM 文本）。
 * pageSize 限制单页返回数量，用于触发客户端的分页逻辑（真实 R2 也会截断）。
 */
export const startFakeR2 = async ({ https = false, key, cert, pageSize = 2 } = {}) => {
  const objects = new Map(); // "bucket 内的对象键" -> { body: Buffer, etag: string }
  const stats = { verified: 0, rejected: 0, puts: 0, deletes: 0 };

  const handle = (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = req.url ?? "/";
      const at = url.indexOf("?");
      const rawPath = at >= 0 ? url.slice(0, at) : url;
      const rawQuery = at >= 0 ? url.slice(at + 1) : "";

      const verdict = verifySignature(req, rawPath, rawQuery, body);
      if (!verdict.ok) {
        stats.rejected += 1;
        sendXml(res, 403, "SignatureDoesNotMatch", verdict.reason);
        return;
      }
      stats.verified += 1;

      const segments = rawPath.split("/").slice(1);
      if (segments[0] !== BUCKET) {
        sendXml(res, 404, "NoSuchBucket", "bucket not found");
        return;
      }
      const objectKey = segments.slice(1).map((segment) => decodeURIComponent(segment)).join("/");

      if (req.method === "GET" && objectKey === "") {
        const params = Object.fromEntries(parseQuery(rawQuery));
        const prefix = params.prefix ?? "";
        const max = Math.min(Number(params["max-keys"] ?? 1000), pageSize);
        const after = params["continuation-token"] ?? "";
        const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
        const start = after ? keys.findIndex((name) => name > after) : 0;
        const page = start < 0 ? [] : keys.slice(start, start + max);
        const truncated = start >= 0 && start + max < keys.length;
        const items = page
          .map((name) => {
            const item = objects.get(name);
            return `<Contents><Key>${escapeXml(name)}</Key><ETag>&quot;${item.etag}&quot;</ETag><Size>${item.body.length}</Size></Contents>`;
          })
          .join("");
        const next = truncated ? `<NextContinuationToken>${escapeXml(page[page.length - 1])}</NextContinuationToken>` : "";
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${BUCKET}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${next}${items}</ListBucketResult>`,
        );
        return;
      }

      if (req.method === "PUT") {
        const digest = req.headers["content-md5"];
        if (digest !== Buffer.from(md5Raw(body)).toString("base64")) {
          sendXml(res, 400, "BadDigest", "Content-MD5 does not match body");
          return;
        }
        const current = objects.get(objectKey);
        if (req.headers["if-none-match"] === "*" && current) {
          sendXml(res, 412, "PreconditionFailed", "object exists");
          return;
        }
        const ifMatch = req.headers["if-match"];
        if (ifMatch && (!current || `"${current.etag}"` !== ifMatch)) {
          sendXml(res, 412, "PreconditionFailed", "etag mismatch");
          return;
        }
        const etag = md5Hex(body);
        objects.set(objectKey, { body, etag });
        stats.puts += 1;
        res.writeHead(200, { etag: `"${etag}"` });
        res.end();
        return;
      }

      if (req.method === "GET") {
        const current = objects.get(objectKey);
        if (!current) {
          sendXml(res, 404, "NoSuchKey", "not found");
          return;
        }
        const ifMatch = req.headers["if-match"];
        if (ifMatch && `"${current.etag}"` !== ifMatch) {
          sendXml(res, 412, "PreconditionFailed", "etag mismatch");
          return;
        }
        res.writeHead(200, { etag: `"${current.etag}"`, "content-length": String(current.body.length) });
        res.end(current.body);
        return;
      }

      if (req.method === "DELETE") {
        objects.delete(objectKey);
        stats.deletes += 1;
        res.writeHead(204);
        res.end();
        return;
      }

      sendXml(res, 405, "MethodNotAllowed", req.method);
    });
  };

  const server = https ? createHttpsServer({ key, cert }, handle) : createHttpServer(handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: `${https ? "https" : "http"}://127.0.0.1:${port}`,
    objects,
    stats,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
};

/** 最小 HTTP CONNECT 代理：记录隧道次数，并把流量转发到目标。关闭时会销毁仍在运行的隧道。 */
export const startConnectProxy = async () => {
  const stats = { connects: 0 };
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };
  const server = createHttpServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on("connect", (req, clientSocket, head) => {
    stats.connects += 1;
    track(clientSocket);
    const [host, port] = req.url.split(":");
    const upstream = track(
      netConnect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      }),
    );
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    stats,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
};
