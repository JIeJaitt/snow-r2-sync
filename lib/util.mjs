import { createHash, randomBytes } from "node:crypto";

export const describe = (error) => (error instanceof Error ? error.message : String(error));

export const md5Hex = (data) => createHash("md5").update(data).digest("hex");
export const md5Base64 = (data) => createHash("md5").update(data).digest("base64");
export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

export const isMd5Hex = (value) => /^[a-f0-9]{32}$/.test(String(value ?? ""));

/** SigV4 要求的 RFC 3986 编码：除 A-Z a-z 0-9 - . _ ~ 外全部百分号编码。 */
export const encodeRfc3986 = (value) =>
  encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** 对象键按 "/" 分段编码，保留路径分隔符。 */
export const encodeKeyPath = (key) => key.split("/").map(encodeRfc3986).join("/");

/**
 * 仅接受安全的相对路径：不含空段、. / .. / 隐藏段、反斜杠、冒号与控制字符。
 * 云端键可能被他人改写，所有来自云端的路径都必须先过这一关，防止路径穿越写到 Skills 目录之外。
 */
export const isSafeRel = (rel) => {
  if (!rel || rel.startsWith("/") || /[\\:\u0000]/.test(rel)) return false;
  return rel
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== ".." && !segment.startsWith("."));
};

const pad = (value) => String(value).padStart(2, "0");

/** 备份批次号：本地时间戳 + 随机后缀；字典序与时间序一致，便于按名称排序清理。 */
export const makeRunId = (date = new Date()) =>
  `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${randomBytes(2).toString("hex")}`;

export const randomSuffix = () => randomBytes(4).toString("hex");

/** 固定并发池：最多 limit 个任务同时运行。worker 自行捕获异常，不向外抛出。 */
export const mapPool = async (items, limit, worker) => {
  let cursor = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
};
