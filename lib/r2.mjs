/**
 * Cloudflare R2 的 S3 兼容客户端（AWS SigV4 签名 + node:https）。
 *
 * 不使用 ctx.net.fetch：它把响应体按 UTF-8 解码，无法可靠搬运二进制 Skill 资源。
 * 这与飞书插件下载附件的做法一致（见其 lib/feishu.mjs 的 downloadBinary）。
 * proxyUrl 非空时经 HTTP CONNECT 隧道出网，R2 端点为 https 时在隧道内做 TLS。
 *
 * 依赖的 R2 行为（已对照 Cloudflare 官方文档）：
 * - 端点 https://<账户ID>.r2.cloudflarestorage.com，区域固定为 auto；
 * - ListObjectsV2 分页；PutObject 支持 Content-MD5，以及 If-Match / If-None-Match 原子条件写入；
 * - GetObject 支持 If-Match；非分片对象的 ETag 即内容 MD5（R2 默认为其保存 MD5）。
 */
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { encodeKeyPath, encodeRfc3986, md5Base64, sha256Hex } from "./util.mjs";

export const R2_REGION = "auto";
export const S3_SERVICE = "s3";
const DEFAULT_TIMEOUT_MS = 60_000;

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

export const signingKey = (secretAccessKey, date, region = R2_REGION, service = S3_SERVICE) =>
  hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), "aws4_request");

export const canonicalQuery = (query) => {
  if (!query) return "";
  return Object.keys(query)
    .filter((name) => query[name] !== undefined && query[name] !== null)
    .sort()
    .map((name) => `${encodeRfc3986(name)}=${encodeRfc3986(query[name])}`)
    .join("&");
};

/** Date → SigV4 时间戳，例如 20130524T000000Z。 */
export const toAmzDate = (date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

/**
 * 计算 SigV4 签名（单块 payload）。
 * headers 会被小写化后参与签名；x-amz-date 与 x-amz-content-sha256 由本函数补齐。
 * 返回 { headers（含 authorization）, signature, canonicalRequest }。
 */
export const signRequest = ({
  method,
  path,
  query = null,
  headers = {},
  body = null,
  accessKeyId,
  secretAccessKey,
  amzDate,
  payloadHash,
  region = R2_REGION,
  service = S3_SERVICE,
  addContentSha = true,
}) => {
  const hash = payloadHash ?? sha256Hex(body ?? Buffer.alloc(0));
  const signed = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    signed[name.toLowerCase()] = String(value).trim().replace(/\s+/g, " ");
  }
  signed["x-amz-date"] = amzDate;
  if (addContentSha) signed["x-amz-content-sha256"] = hash;

  const names = Object.keys(signed).sort();
  const signedHeaders = names.join(";");
  const canonicalHeaders = names.map((name) => `${name}:${signed[name]}\n`).join("");
  const canonicalRequest = [method, path, canonicalQuery(query), canonicalHeaders, signedHeaders, hash].join("\n");

  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", signingKey(secretAccessKey, date, region, service))
    .update(stringToSign)
    .digest("hex");

  return {
    headers: {
      ...signed,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    signature,
    canonicalRequest,
  };
};

const unescapeXml = (text) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const xmlTag = (xml, name) => {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? unescapeXml(match[1]) : "";
};

const unquoteEtag = (value) => String(value ?? "").replace(/^"+|"+$/g, "");

/** 解析 ListObjectsV2 的 XML 响应。 */
export const parseListResult = (xml) => {
  const items = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    items.push({
      key: xmlTag(block, "Key"),
      etag: unquoteEtag(xmlTag(block, "ETag")),
      size: Number(xmlTag(block, "Size")) || 0,
    });
  }
  return {
    items,
    truncated: xmlTag(xml, "IsTruncated") === "true",
    nextToken: xmlTag(xml, "NextContinuationToken"),
  };
};

export class R2Error extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "R2Error";
    this.status = status;
    this.code = code;
  }
}

const ensureOk = (response, action) => {
  if (response.status >= 200 && response.status < 300) return response;
  const xml = response.body.toString("utf8");
  const code = xmlTag(xml, "Code");
  const detail = xmlTag(xml, "Message") || xml.replace(/\s+/g, " ").trim().slice(0, 160);
  throw new R2Error(
    response.status,
    code,
    `${action}失败（HTTP ${response.status}${code ? ` ${code}` : ""}${detail ? `：${detail}` : ""}）`,
  );
};

/** 通过 HTTP(S) 代理建立 CONNECT 隧道，返回已连通的 socket。 */
const openTunnel = ({ proxy, host, port, timeout }) =>
  new Promise((resolve, reject) => {
    const useTls = proxy.protocol === "https:";
    const headers = { host: `${host}:${port}` };
    if (proxy.username) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers["proxy-authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    const req = (useTls ? httpsRequest : httpRequest)({
      hostname: proxy.hostname,
      port: Number(proxy.port) || (useTls ? 443 : 80),
      method: "CONNECT",
      path: `${host}:${port}`,
      headers,
      agent: false,
    });
    req.setTimeout(timeout, () => req.destroy(new Error("代理连接超时")));
    req.once("connect", (response, socket, head) => {
      req.setTimeout(0);
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理拒绝 CONNECT（HTTP ${response.statusCode}）`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once("error", reject);
    req.end();
  });

/** 解析并校验端点：只能是域名（允许自定义 http/https 端点，如司法辖区端点），不能带路径。 */
export const parseEndpoint = (endpoint, accountId) => {
  const text = String(endpoint ?? "").trim();
  if (!text && !/^[a-f0-9]{32}$/i.test(String(accountId ?? ""))) {
    throw new Error("账户 ID 格式不正确（应为 32 位十六进制字符串）");
  }
  let url;
  try {
    url = new URL(text || `https://${accountId}.r2.cloudflarestorage.com`);
  } catch {
    throw new Error("R2 端点格式不正确，应形如 https://<账户ID>.r2.cloudflarestorage.com");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("R2 端点必须以 https:// 开头");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("R2 端点只能是域名，不能包含路径");
  return url;
};

/** 解析出网代理（仅 HTTP CONNECT；socks 等协议不支持）。 */
export const parseProxy = (proxyUrl) => {
  let url;
  try {
    url = new URL(String(proxyUrl).trim());
  } catch {
    throw new Error("代理地址格式不正确，应形如 http://127.0.0.1:7890");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("代理仅支持 http:// 或 https:// 地址（不支持 socks5）");
  }
  return url;
};

/**
 * 创建 R2 客户端。所有方法失败时抛出 R2Error（带 status），调用方据此区分 412（条件不满足）等情况。
 * getObject 对 404 返回 null，deleteObject 对 404 视为已删除。
 */
export const createR2Client = ({
  accountId,
  bucket,
  accessKeyId,
  secretAccessKey,
  endpoint = "",
  proxyUrl = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  clock = () => new Date(),
  /** 额外信任的 CA（PEM）。面板不提供此项；仅供测试与私有部署使用，默认始终校验证书。 */
  tlsCa = "",
}) => {
  const base = parseEndpoint(endpoint, accountId);
  const proxy = proxyUrl && String(proxyUrl).trim() ? parseProxy(proxyUrl) : null;
  const tlsOptions = tlsCa ? { ca: tlsCa } : {};

  const send = async ({ method, pathWithQuery, headers, body, timeout }) => {
    const isHttps = base.protocol === "https:";
    const port = Number(base.port) || (isHttps ? 443 : 80);
    const options = { hostname: base.hostname, port, path: pathWithQuery, method, headers };
    if (proxy) {
      const tunnel = await openTunnel({ proxy, host: base.hostname, port, timeout });
      options.createConnection = () =>
        isHttps
          ? tlsConnect({
              socket: tunnel,
              servername: isIP(base.hostname) ? undefined : base.hostname,
              ...tlsOptions,
            })
          : tunnel;
    } else {
      options.agent = false;
      Object.assign(options, tlsOptions);
    }
    return new Promise((resolve, reject) => {
      const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          // 响应读完即释放连接：经 createConnection 建立的隧道不进入连接池，
          // 不主动销毁时 socket 会一直保持打开并占住事件循环。
          req.destroy();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      });
      req.setTimeout(timeout, () => req.destroy(new Error("云端请求超时")));
      req.on("error", reject);
      req.end(body ?? undefined);
    });
  };

  const request = async ({ method, objectKey = null, query = null, headers = {}, body = null, timeout = timeoutMs }) => {
    const path = `/${encodeRfc3986(bucket)}${objectKey === null ? "" : `/${encodeKeyPath(objectKey)}`}`;
    const allHeaders = { host: base.host, ...headers };
    if (body) allHeaders["content-length"] = String(body.length);
    const signed = signRequest({
      method,
      path,
      query,
      headers: allHeaders,
      body,
      accessKeyId,
      secretAccessKey,
      amzDate: toAmzDate(clock()),
    });
    const qs = canonicalQuery(query);
    return send({
      method,
      pathWithQuery: qs ? `${path}?${qs}` : path,
      headers: signed.headers,
      body,
      timeout,
    });
  };

  const listPage = async (prefix, continuationToken, maxKeys) => {
    const query = { "list-type": "2", prefix, "max-keys": String(maxKeys) };
    if (continuationToken) query["continuation-token"] = continuationToken;
    const response = ensureOk(await request({ method: "GET", query }), "列出云端对象");
    return parseListResult(response.body.toString("utf8"));
  };

  return {
    /** 连通性与凭据检查：列出 1 个对象。 */
    async ping() {
      await listPage("", "", 1);
    },

    /** 列出某前缀下的全部对象（自动翻页）。 */
    async listAll(prefix, { maxPages = 1000 } = {}) {
      const items = [];
      let token = "";
      for (let page = 0; page < maxPages; page += 1) {
        const result = await listPage(prefix, token, 1000);
        items.push(...result.items);
        if (!result.truncated || !result.nextToken) return items;
        token = result.nextToken;
      }
      throw new Error("云端对象分页超过上限，已中止");
    },

    /** 下载对象。ifMatch 为期望的 MD5：云端已变化时抛出 412。不存在返回 null。 */
    async getObject(key, { ifMatch = null } = {}) {
      const headers = ifMatch ? { "if-match": `"${ifMatch}"` } : {};
      const response = await request({ method: "GET", objectKey: key, headers });
      if (response.status === 404) return null;
      ensureOk(response, `下载 ${key}`);
      return { body: response.body, etag: unquoteEtag(response.headers.etag) };
    },

    /**
     * 上传对象。ifMatch：覆盖已知版本（云端已变化则 412）；ifNoneMatch：仅在不存在时创建（已存在则 412）。
     * 返回云端 ETag，调用方据此核对内容。
     */
    async putObject(key, data, { ifMatch = null, ifNoneMatch = false } = {}) {
      const headers = { "content-md5": md5Base64(data) };
      if (ifMatch) headers["if-match"] = `"${ifMatch}"`;
      if (ifNoneMatch) headers["if-none-match"] = "*";
      const response = ensureOk(
        await request({ method: "PUT", objectKey: key, headers, body: data }),
        `上传 ${key}`,
      );
      return { etag: unquoteEtag(response.headers.etag) };
    },

    /** 删除对象；不存在视为成功。 */
    async deleteObject(key) {
      const response = await request({ method: "DELETE", objectKey: key });
      if (response.status === 404) return;
      ensureOk(response, `删除 ${key}`);
    },
  };
};
