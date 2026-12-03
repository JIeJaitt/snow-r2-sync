/**
 * 同步决策（纯函数，便于单元测试）。
 *
 * 每个键有三个内容指纹（MD5，缺失为 null）：
 *   local  本机当前内容；remote 云端当前内容；base 上次同步成功时双方一致的内容（基线）。
 *
 * 模式语义：
 *   sync  双向同步。只有一侧改动时传播该改动；双方都改动（冲突）时跳过并报告，不自动覆盖。
 *   push  以本机为准。本机存在的文件让云端与其一致（云端被覆盖前备份）；
 *         本机已删除且云端未改动时删除云端；云端已改动时保留并报告。
 *   pull  以云端为准。云端存在的文件让本机与其一致（本机未同步的改动先备份）；
 *         云端已删除且本机未改动时删除本机；本机已改动时保留并报告。
 *
 * 删除前总是备份；覆盖前仅在"另一侧有未同步的改动"时备份，避免无意义的备份。
 */
export const MODES = ["sync", "push", "pull"];

const change = (current, base) => {
  if (base === null) return current === null ? "none" : "added";
  if (current === null) return "deleted";
  return current === base ? "same" : "modified";
};

const decidePush = ({ local, remote, base }) => {
  if (local !== null) {
    if (remote === null) {
      return { action: "upload", reason: base === null ? "local-new" : "remote-missing", backupRemote: false };
    }
    return { action: "upload", reason: "overwrite-remote", backupRemote: remote !== base };
  }
  if (base !== null && remote === base) {
    return { action: "deleteRemote", reason: "local-deleted", backupRemote: true };
  }
  if (base !== null) {
    return { action: "skip", reason: "remote-changed-local-deleted" };
  }
  return { action: "none", reason: "remote-only" };
};

const decidePull = ({ local, remote, base }) => {
  if (remote !== null) {
    if (local === null) {
      return { action: "download", reason: base === null ? "remote-new" : "local-missing", backupLocal: false };
    }
    return { action: "download", reason: "overwrite-local", backupLocal: local !== base };
  }
  if (base !== null && local === base) {
    return { action: "deleteLocal", reason: "remote-deleted", backupLocal: true };
  }
  if (base !== null) {
    return { action: "skip", reason: "local-changed-remote-deleted" };
  }
  return { action: "none", reason: "local-only" };
};

const decideSync = ({ local, remote, base }) => {
  const kind = `${change(local, base)}/${change(remote, base)}`;
  switch (kind) {
    case "added/none":
      return { action: "upload", reason: "local-new" };
    case "none/added":
      return { action: "download", reason: "remote-new", backupLocal: false };
    case "added/added":
      return { action: "conflict", reason: "both-new" };
    case "same/modified":
      return { action: "download", reason: "remote-changed", backupLocal: false };
    case "modified/same":
      return { action: "upload", reason: "local-changed", backupRemote: false };
    case "modified/modified":
      return { action: "conflict", reason: "both-changed" };
    case "deleted/same":
      return { action: "deleteRemote", reason: "local-deleted", backupRemote: true };
    case "same/deleted":
      return { action: "deleteLocal", reason: "remote-deleted", backupLocal: true };
    case "modified/deleted":
      return { action: "conflict", reason: "modified-vs-deleted" };
    case "deleted/modified":
      return { action: "conflict", reason: "deleted-vs-modified" };
    default:
      return { action: "conflict", reason: "unexpected" };
  }
};

/** 单个键的决策。 */
export const decide = ({ local, remote, base, mode }) => {
  if (local !== null && remote !== null && local === remote) {
    return { action: "sync-base", reason: "equal" };
  }
  if (local === null && remote === null) {
    return base === null
      ? { action: "none", reason: "absent" }
      : { action: "forget", reason: "gone-both-sides" };
  }
  if (mode === "push") return decidePush({ local, remote, base });
  if (mode === "pull") return decidePull({ local, remote, base });
  return decideSync({ local, remote, base });
};

/**
 * 生成完整计划。guards：
 *   localRootMissing  本机根目录不存在：禁止删除云端（否则目录丢失会变成全部删除）；
 *   remoteRootEmpty   云端该根目录为空：禁止删除本机（否则错误的存储桶或前缀会清空本机）。
 * 返回按键排序的数组；sync-base / none / forget 也保留，供调用方维护基线。
 */
export const buildPlan = ({ local, remote, baseline, mode, guards = {} }) => {
  const localRootMissing = guards.localRootMissing ?? new Set();
  const remoteRootEmpty = guards.remoteRootEmpty ?? new Set();
  const keys = new Set([...local.keys(), ...remote.keys(), ...baseline.keys()]);
  const plan = [];
  for (const key of keys) {
    const rootKey = key.slice(0, key.indexOf("/"));
    const localMd5 = local.get(key) ?? null;
    const remoteMd5 = remote.get(key) ?? null;
    const baseMd5 = baseline.get(key) ?? null;
    let decision = decide({ local: localMd5, remote: remoteMd5, base: baseMd5, mode });
    if (decision.action === "deleteRemote" && localRootMissing.has(rootKey)) {
      decision = { action: "skip", reason: "local-root-missing" };
    }
    if (decision.action === "deleteLocal" && remoteRootEmpty.has(rootKey)) {
      decision = { action: "skip", reason: "remote-root-empty" };
    }
    plan.push({ key, localMd5, remoteMd5, baseMd5, ...decision });
  }
  return plan.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
};
