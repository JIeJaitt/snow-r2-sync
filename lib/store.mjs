/**
 * 插件存储封装（与飞书插件 lib/store.mjs 采用同一套串行读改写约定）。
 *
 * 所有读写都经过一条串行队列，避免后台循环里的"读 → 改 → 写"互相覆盖（例如日志抹掉刚写入的状态）。
 * 分工：面板写 config / handoff / command；后台写 state / baseline。
 */

export const DEFAULT_CONFIG = {
  endpoint: "",
  accountId: "",
  bucket: "",
  accessKeyId: "",
  prefix: "snow-skills",
  proxyUrl: "",
  syncSnow: true,
  syncAgents: true,
  excludeIds: "snow-app-docs",
  autoIntervalMinutes: 0,
};

export const DEFAULT_STATE = {
  status: "idle",
  detail: "",
  hasSecret: false,
  lastRunAt: 0,
  lastFinishedAt: 0,
  lastMode: "",
  lastDryRun: false,
  lastSummary: null,
  lastPlan: [],
  lastError: "",
  lastCommandId: "",
  connection: null,
  logs: [],
  updatedAt: 0,
};

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export const createStore = (ctx) => {
  let chain = Promise.resolve();
  const serialize = (task) => {
    const next = chain.then(task, task);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const read = async (key, fallback) => {
    const value = await ctx.storage.getJson(key, fallback);
    return isObject(fallback) && isObject(value) ? { ...fallback, ...value } : value;
  };

  const config = () => read("config", DEFAULT_CONFIG);

  const readState = () => read("state", DEFAULT_STATE);
  const writeState = async (patch) => {
    const current = await readState();
    const next = { ...current, ...patch };
    next.updatedAt = Date.now();
    await ctx.storage.setJson("state", next);
    return next;
  };
  const state = () => serialize(readState);
  const patchState = (patch) => serialize(() => writeState(patch));

  /** 追加一行运行日志（保留最近 40 条，供面板展示）。 */
  const log = (level, text) =>
    serialize(async () => {
      const current = await readState();
      const entry = { at: Date.now(), level, text: String(text).slice(0, 500) };
      return writeState({ logs: [...(current.logs ?? []), entry].slice(-40) });
    });

  /** 基线：key → 上次同步成功时双方一致的 MD5。 */
  const baseline = async () => {
    const value = await ctx.storage.getJson("baseline", {});
    return new Map(Object.entries(isObject(value) ? value : {}));
  };
  const saveBaseline = (map) => serialize(() => ctx.storage.setJson("baseline", Object.fromEntries(map)));

  const command = () => ctx.storage.getJson("command", null);
  const handoff = () => ctx.storage.getJson("handoff", null);
  const clearHandoff = () => serialize(() => ctx.storage.remove("handoff"));

  return { config, state, patchState, log, baseline, saveBaseline, command, handoff, clearHandoff };
};
