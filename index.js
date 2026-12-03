/**
 * Skills 云同步设置面板（ESM，单文件；blob 加载不支持相对导入，因此本文件自成一体）。
 *
 * 分工：面板只负责界面——配置写入插件存储；同步操作以 command 形式交给后台执行；
 * 进度与结果从 state 读取。Secret Access Key 通过一次性交接键交给后台写入系统安全存储，
 * 面板本身没有写入密钥的能力（与飞书连接插件的做法一致）。
 */

/** 与 lib/store.mjs 的 DEFAULT_CONFIG 保持一致。 */
const CONFIG_DEFAULTS = {
  accountId: "",
  endpoint: "",
  bucket: "",
  accessKeyId: "",
  prefix: "snow-skills",
  proxyUrl: "",
  syncSnow: true,
  syncAgents: true,
  excludeIds: "snow-app-docs",
  autoIntervalMinutes: 0,
};

/** 与 lib/store.mjs 的 DEFAULT_STATE 保持一致。 */
const STATE_DEFAULTS = {
  status: "idle",
  detail: "",
  hasSecret: false,
  lastRunAt: 0,
  lastFinishedAt: 0,
  lastMode: "sync",
  lastDryRun: false,
  lastSummary: null,
  lastPlan: [],
  lastError: "",
  lastCommandId: "",
  connection: null,
  logs: [],
};

const MODE_OPTIONS = [
  { value: "sync", title: "双向同步", hint: "只有一侧改动时传播；两边都改动时标为冲突，不自动覆盖。" },
  { value: "push", title: "推送到云端", hint: "以本机为准：云端被覆盖或删除前先备份；云端独有的文件保留。" },
  { value: "pull", title: "拉取到本机", hint: "以云端为准：本机被覆盖或删除前先备份；本机独有的文件保留。" },
];

const AUTO_OPTIONS = [0, 15, 60, 360];
const PLAN_LIMIT = 60;
const LOG_LIMIT = 40;

const ACTION_TITLES = {
  upload: "上传",
  download: "下载",
  deleteLocal: "删除本机",
  deleteRemote: "删除云端",
  conflict: "冲突",
  skip: "跳过",
};

const REASON_TITLES = {
  "local-new": "本机新增",
  "remote-new": "云端新增",
  "remote-missing": "云端缺失",
  "local-missing": "本机缺失",
  "overwrite-remote": "覆盖云端版本",
  "overwrite-local": "覆盖本机版本",
  "local-changed": "本机已修改",
  "remote-changed": "云端已修改",
  "local-deleted": "本机已删除",
  "remote-deleted": "云端已删除",
  "both-changed": "两边都已修改",
  "both-new": "两边都是新文件",
  "modified-vs-deleted": "本机修改，云端已删除",
  "deleted-vs-modified": "本机已删除，云端已修改",
  "remote-changed-local-deleted": "云端已改动，本机已删除",
  "local-changed-remote-deleted": "本机已改动，云端已删除",
  "remote-only": "仅云端存在（保留）",
  "local-only": "仅本机存在（保留）",
  "remote-root-empty": "云端目录为空（防误删）",
  "local-root-missing": "本机目录不存在（防误删）",
  unexpected: "状态异常",
};

const COMMAND_NOTICES = {
  ping: "已提交连接测试，后台处理中…",
  preview: "已提交预览，后台正在扫描…",
  run: "已提交同步，后台执行中…",
  cancel: "已请求取消，已完成的部分会保存进度。",
};

const pad = (input) => String(input).padStart(2, "0");

const formatTime = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const formatDateTime = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${formatTime(value)}`;
};

const toForm = (config) => ({
  accountId: config.accountId ?? "",
  endpoint: config.endpoint ?? "",
  bucket: config.bucket ?? "",
  accessKeyId: config.accessKeyId ?? "",
  prefix: config.prefix ?? "",
  proxyUrl: config.proxyUrl ?? "",
  syncSnow: config.syncSnow !== false,
  syncAgents: config.syncAgents !== false,
  excludeIds: config.excludeIds ?? "",
  autoIntervalMinutes: Number(config.autoIntervalMinutes) || 0,
});

/** 表单 → 配置。前缀留空时回退默认前缀，避免文件直接写到存储桶根目录。 */
const normalize = (form) => ({
  accountId: String(form.accountId ?? "").trim(),
  endpoint: String(form.endpoint ?? "").trim(),
  bucket: String(form.bucket ?? "").trim(),
  accessKeyId: String(form.accessKeyId ?? "").trim(),
  prefix: String(form.prefix ?? "").trim() || "snow-skills",
  proxyUrl: String(form.proxyUrl ?? "").trim(),
  syncSnow: Boolean(form.syncSnow),
  syncAgents: Boolean(form.syncAgents),
  excludeIds: String(form.excludeIds ?? ""),
  autoIntervalMinutes: Number(form.autoIntervalMinutes) || 0,
});

const newCommandId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const cloudIcon = (h, size = 16) =>
  h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
    },
    h("path", { d: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" }),
  );

export default function SkillSyncPanel({ api }) {
  const React = api.ui.React;
  const h = React.createElement;
  const { useCallback, useEffect, useMemo, useState } = React;
  const t = useCallback((key, fallback) => api.t(key, { defaultValue: fallback }), [api]);
  const tv = useCallback((key, fallback, values) => api.t(key, { defaultValue: fallback, values }), [api]);

  const [rows, setRows] = useState({});
  /** 未编辑时为 null，表单直接取已保存的配置；编辑后保存为草稿。 */
  const [draft, setDraft] = useState(null);
  const [secret, setSecret] = useState("");
  const [mode, setMode] = useState("sync");
  const [allowBulk, setAllowBulk] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const readAll = useCallback(async () => {
    try {
      const list = await window.snow.getPluginValues(api.id);
      const next = {};
      for (const row of list) {
        next[row.key] = row.value;
      }
      setRows(next);
    } catch (error) {
      api.log("读取插件存储失败，改用面板缓存", error);
      setRows(await api.storage.all());
    }
  }, [api]);

  useEffect(() => {
    void readAll();
    const timer = window.setInterval(() => {
      void readAll();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [readAll]);

  const parse = useCallback(
    (key, fallback) => {
      try {
        const raw = rows[key];
        if (!raw) return fallback;
        const value = JSON.parse(raw);
        if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback;
        return { ...fallback, ...value };
      } catch (error) {
        api.log(`解析 ${key} 失败`, error);
        return fallback;
      }
    },
    [api, rows],
  );

  const config = useMemo(() => parse("config", CONFIG_DEFAULTS), [parse]);
  const state = useMemo(() => parse("state", STATE_DEFAULTS), [parse]);
  const command = useMemo(() => parse("command", null), [parse]);

  const form = draft ?? toForm(config);
  const setField = (name, value) => setDraft({ ...form, [name]: value });

  const configured = Boolean(
    config.bucket && config.accessKeyId && (config.accountId || config.endpoint) && state.hasSecret,
  );
  const running = state.status === "running";
  /** 指令已写入但后台尚未处理（后台每秒轮询一次）。超过 15 秒仍未处理视为后台未运行，解除锁定并提示。 */
  const awaitingBackground = Boolean(command?.id) && command.id !== state.lastCommandId;
  const stalled = awaitingBackground && Date.now() - Number(command.at ?? 0) > 15000;
  const pending = awaitingBackground && !stalled;
  const locked = running || pending || busy;

  const saveSettings = useCallback(async () => {
    const next = { ...config, ...normalize(form) };
    if (!next.syncSnow && !next.syncAgents) {
      setNotice(t("skillSync.needOneRoot", "至少启用一个本地目录（~/.snow/skills 或 ~/.agents/skills）。"));
      return;
    }
    setBusy(true);
    try {
      await api.storage.setJson("config", next);
      setRows((current) => ({ ...current, config: JSON.stringify(next) }));
      if (secret.trim()) {
        await api.storage.setJson("handoff", { secretAccessKey: secret.trim(), at: Date.now() });
        setSecret("");
        setNotice(t("skillSync.secretQueued", "已保存，密钥已交给后台写入系统安全存储。"));
      } else {
        setNotice(t("skillSync.saved", "已保存，下次操作时生效。"));
      }
      setDraft(null);
    } catch (error) {
      setNotice(`${t("skillSync.saveFailed", "保存失败")}：${error?.message ?? error}`);
    } finally {
      setBusy(false);
    }
  }, [api, config, form, secret, t]);

  const clearSecret = useCallback(async () => {
    setBusy(true);
    try {
      await api.storage.setJson("handoff", { clear: true, at: Date.now() });
      setNotice(t("skillSync.secretClearing", "已提交，后台正在清除系统安全存储中的密钥。"));
    } catch (error) {
      setNotice(`${t("skillSync.saveFailed", "保存失败")}：${error?.message ?? error}`);
    } finally {
      setBusy(false);
    }
  }, [api, t]);

  const sendCommand = useCallback(
    async (action, extra = {}) => {
      const entry = { id: newCommandId(), action, at: Date.now(), ...extra };
      setBusy(true);
      try {
        await api.storage.setJson("command", entry);
        setRows((current) => ({ ...current, command: JSON.stringify(entry) }));
        setNotice(t(`skillSync.notice.${action}`, COMMAND_NOTICES[action] ?? ""));
      } catch (error) {
        setNotice(`${t("skillSync.commandFailed", "提交失败")}：${error?.message ?? error}`);
      } finally {
        setBusy(false);
      }
    },
    [api, t],
  );

  const label = (action) => t(`skillSync.action.${action}`, ACTION_TITLES[action] ?? action);

  const statusClass = running
    ? "skill-sync-status skill-sync-status-running"
    : state.status === "error"
      ? "skill-sync-status skill-sync-status-error"
      : "skill-sync-status";
  const statusText = running
    ? t("skillSync.statusRunning", "同步中")
    : pending
      ? t("skillSync.statusPending", "等待后台")
      : state.status === "error"
        ? t("skillSync.statusError", "出错")
        : t("skillSync.statusIdle", "空闲");

  const connText = state.connection
    ? state.connection.ok
      ? t("skillSync.connOk", "连接正常")
      : `${t("skillSync.connFail", "连接失败")}：${state.connection.message}`
    : t("skillSync.connUnknown", "尚未测试连接");

  const field = (title, hint, control) =>
    h(
      "label",
      { className: "skill-sync-field" },
      h("span", { className: "skill-sync-label" }, title),
      control,
      hint ? h("span", { className: "skill-sync-hint" }, hint) : null,
    );

  const textInput = (name, placeholder, type = "text") =>
    h("input", {
      className: "skill-sync-input",
      type,
      value: form[name] ?? "",
      placeholder,
      autoComplete: "off",
      spellCheck: false,
      disabled: busy,
      onChange: (event) => setField(name, event.target.value),
    });

  const checkbox = (name, text) =>
    h(
      "label",
      { className: "skill-sync-check" },
      h("input", {
        type: "checkbox",
        checked: Boolean(form[name]),
        disabled: busy,
        onChange: (event) => setField(name, event.target.checked),
      }),
      h("span", null, text),
    );

  const button = (className, text, onClick, disabled) =>
    h("button", { type: "button", className, onClick, disabled }, text);

  const modeOption = MODE_OPTIONS.find((option) => option.value === mode) ?? MODE_OPTIONS[0];

  const summary = state.lastSummary;
  const planned = summary?.planned ?? {};
  const done = summary?.done ?? {};

  const chipList = (items) =>
    h(
      "div",
      { className: "skill-sync-chips" },
      items.map(([key, value]) =>
        h("span", { key, className: `skill-sync-chip skill-sync-chip-${key}` }, `${key} ${value ?? 0}`),
      ),
    );

  const renderResult = () => {
    if (!summary) {
      return h(
        "p",
        { className: "skill-sync-empty" },
        t("skillSync.noResult", "还没有同步记录。建议先点「预览计划」确认，再执行。"),
      );
    }
    const kind = summary.dryRun ? t("skillSync.dryRun", "预览") : t("skillSync.realRun", "执行");
    const modeTitle = MODE_OPTIONS.find((option) => option.value === summary.mode)?.title ?? summary.mode;
    const meta = tv("skillSync.meta", "本机 {{local}} · 云端 {{remote}} · 忽略 {{ignored}}", {
      local: summary.localFiles ?? 0,
      remote: summary.remoteFiles ?? 0,
      ignored: summary.ignored ?? 0,
    });
    const chips = summary.dryRun
      ? [
          [label("upload"), planned.upload],
          [label("download"), planned.download],
          [label("deleteLocal"), planned.deleteLocal],
          [label("deleteRemote"), planned.deleteRemote],
          [label("conflict"), planned.conflict],
          [label("skip"), planned.skip],
        ]
      : [
          [label("upload"), done.uploaded],
          [label("download"), done.downloaded],
          [label("deleteLocal"), done.deletedLocal],
          [label("deleteRemote"), done.deletedRemote],
          [label("conflict"), done.conflicts],
          [label("skip"), done.skipped],
          [t("skillSync.failed", "失败"), done.errors],
        ];
    return h(
      "div",
      { className: "skill-sync-result" },
      h("div", { className: "skill-sync-meta" }, `${formatDateTime(state.lastRunAt)} · ${modeTitle} · ${kind}`),
      h("div", { className: "skill-sync-meta" }, meta),
      chipList(chips),
      (summary.missingRoots ?? []).length > 0
        ? h(
            "div",
            { className: "skill-sync-notice" },
            (summary.missingRoots ?? []).map((root) =>
              h(
                "div",
                { key: root },
                tv("skillSync.missingRoot", "本机目录不存在：{{path}}", {
                  path: root === "snow" ? "~/.snow/skills" : "~/.agents/skills",
                }),
              ),
            ),
          )
        : null,
    );
  };

  const plan = Array.isArray(state.lastPlan) ? state.lastPlan : [];
  const renderPlan = () => {
    if (plan.length === 0) {
      return h(
        "p",
        { className: "skill-sync-empty" },
        summary ? t("skillSync.planEmpty", "没有需要处理的文件。") : t("skillSync.noPlan", "暂无计划。"),
      );
    }
    return h(
      "div",
      { className: "skill-sync-plan" },
      plan.slice(0, PLAN_LIMIT).map((entry, index) =>
        h(
          "div",
          { key: `${entry.key}-${index}`, className: "skill-sync-plan-row" },
          h("span", { className: `skill-sync-plan-action skill-sync-plan-${entry.action}` }, label(entry.action)),
          h("span", { className: "skill-sync-plan-key" }, entry.key),
          h(
            "span",
            { className: "skill-sync-plan-reason" },
            t(`skillSync.reason.${entry.reason}`, REASON_TITLES[entry.reason] ?? entry.reason),
          ),
        ),
      ),
      plan.length > PLAN_LIMIT
        ? h(
            "p",
            { className: "skill-sync-empty" },
            tv("skillSync.planMore", "还有 {{count}} 项未显示", { count: plan.length - PLAN_LIMIT }),
          )
        : null,
    );
  };

  const logs = Array.isArray(state.logs) ? [...state.logs].reverse().slice(0, LOG_LIMIT) : [];
  const renderLogs = () => {
    if (logs.length === 0) {
      return h("p", { className: "skill-sync-empty" }, t("skillSync.logsEmpty", "暂无日志"));
    }
    return h(
      "div",
      { className: "skill-sync-logs" },
      logs.map((entry, index) =>
        h(
          "div",
          { key: `${entry.at}-${index}`, className: `skill-sync-log skill-sync-log-${entry.level}` },
          h("span", { className: "skill-sync-log-time" }, formatTime(entry.at)),
          h("span", { className: "skill-sync-log-text" }, entry.text),
        ),
      ),
    );
  };

  return h(
    "div",
    { className: "skill-sync-panel" },
    h(
      "div",
      { className: "skill-sync-header" },
      h("div", { className: "skill-sync-header-title" }, cloudIcon(h), t("skillSync.title", "Skills 云同步")),
      h("span", { className: statusClass }, statusText),
    ),
    h("div", { className: "skill-sync-detail" }, state.detail || ""),
    state.lastError ? h("div", { className: "skill-sync-banner" }, state.lastError) : null,
    notice ? h("div", { className: "skill-sync-notice" }, notice) : null,
    stalled
      ? h(
          "div",
          { className: "skill-sync-banner" },
          t("skillSync.stalled", "后台没有响应，请确认插件已启用（设置 → 插件）。已解除锁定，可重新提交。"),
        )
      : null,
    !configured
      ? h(
          "div",
          { className: "skill-sync-notice" },
          t(
            "skillSync.notConfigured",
            "请先填写账户 ID、存储桶、Access Key ID，并保存 Secret Access Key，然后点「测试连接」。",
          ),
        )
      : null,

    h(
      "section",
      { className: "skill-sync-section" },
      h("h3", { className: "skill-sync-section-title" }, t("skillSync.section.connection", "云存储连接（Cloudflare R2）")),
      field(
        t("skillSync.accountId", "账户 ID"),
        t("skillSync.accountIdHint", "Cloudflare 控制台 R2 页面右侧的账户 ID（32 位）"),
        textInput("accountId", "32 位十六进制"),
      ),
      field(
        t("skillSync.bucket", "存储桶"),
        t("skillSync.bucketHint", "建议专用的私有存储桶，不要与其他数据混用"),
        textInput("bucket", "my-skills-sync"),
      ),
      field(
        t("skillSync.accessKeyId", "Access Key ID"),
        t("skillSync.accessKeyIdHint", "R2 → 管理 API 令牌 → 创建令牌，权限选「对象读和写」并限定到该存储桶"),
        textInput("accessKeyId", "Access Key ID"),
      ),
      field(
        t("skillSync.secret", "Secret Access Key"),
        state.hasSecret
          ? t("skillSync.secretSaved", "已保存到系统安全存储（留空表示不修改）")
          : t("skillSync.secretEmpty", "尚未保存，将写入系统安全存储"),
        h("input", {
          className: "skill-sync-input",
          type: "password",
          value: secret,
          placeholder: state.hasSecret ? "••••••••" : "Secret Access Key",
          autoComplete: "new-password",
          disabled: busy,
          onChange: (event) => setSecret(event.target.value),
        }),
      ),
      field(
        t("skillSync.endpoint", "自定义端点（可选）"),
        t("skillSync.endpointHint", "仅司法辖区存储桶需要，如 https://<账户ID>.eu.r2.cloudflarestorage.com；留空使用默认端点"),
        textInput("endpoint", "https://<账户ID>.r2.cloudflarestorage.com"),
      ),
      field(
        t("skillSync.prefix", "云端前缀"),
        t("skillSync.prefixHint", "文件存放在 <前缀>/snow/ 与 <前缀>/agents/ 下；留空时使用 snow-skills"),
        textInput("prefix", "snow-skills"),
      ),
      field(
        t("skillSync.proxyUrl", "出网代理（可选）"),
        t("skillSync.proxyHint", "如 http://127.0.0.1:7890；留空直连。不会自动继承应用的代理设置"),
        textInput("proxyUrl", "http://127.0.0.1:7890"),
      ),
      h(
        "div",
        { className: "skill-sync-actions" },
        button(
          "skill-sync-secondary",
          t("skillSync.test", "测试连接"),
          () => sendCommand("ping"),
          locked || !configured,
        ),
        state.hasSecret
          ? button("skill-sync-secondary", t("skillSync.clearSecret", "清除密钥"), clearSecret, locked)
          : null,
      ),
      h("p", { className: "skill-sync-hint" }, connText),
    ),

    h(
      "section",
      { className: "skill-sync-section" },
      h("h3", { className: "skill-sync-section-title" }, t("skillSync.section.scope", "同步范围")),
      checkbox("syncSnow", t("skillSync.syncSnow", "同步 ~/.snow/skills（全局 Skills）")),
      checkbox("syncAgents", t("skillSync.syncAgents", "同步 ~/.agents/skills")),
      field(
        t("skillSync.excludeIds", "排除的 Skill"),
        t("skillSync.excludeHint", "用逗号或换行分隔的 Skill 路径；默认排除应用内置的 snow-app-docs"),
        h("input", {
          className: "skill-sync-input",
          value: form.excludeIds ?? "",
          placeholder: "snow-app-docs",
          disabled: busy,
          onChange: (event) => setField("excludeIds", event.target.value),
        }),
      ),
      field(
        t("skillSync.autoInterval", "定时双向同步"),
        t("skillSync.autoHint", "仅在应用运行时生效；批量删除保护同样适用，触发时不会自动允许批量删除"),
        h(
          "select",
          {
            className: "skill-sync-select",
            value: String(form.autoIntervalMinutes ?? 0),
            disabled: busy,
            onChange: (event) => setField("autoIntervalMinutes", Number(event.target.value)),
          },
          AUTO_OPTIONS.map((minutes) =>
            h(
              "option",
              { key: minutes, value: String(minutes) },
              minutes === 0
                ? t("skillSync.autoOff", "关闭（仅手动）")
                : tv("skillSync.autoEvery", "每 {{minutes}} 分钟", { minutes }),
            ),
          ),
        ),
      ),
      h(
        "div",
        { className: "skill-sync-actions" },
        button("skill-sync-primary", t("skillSync.save", "保存设置"), saveSettings, busy),
      ),
    ),

    h(
      "section",
      { className: "skill-sync-section" },
      h("h3", { className: "skill-sync-section-title" }, t("skillSync.section.run", "同步操作")),
      field(
        t("skillSync.modeLabel", "同步方式"),
        t(`skillSync.modeHint.${modeOption.value}`, modeOption.hint),
        h(
          "select",
          {
            className: "skill-sync-select",
            value: mode,
            disabled: locked,
            onChange: (event) => setMode(event.target.value),
          },
          MODE_OPTIONS.map((option) =>
            h("option", { key: option.value, value: option.value }, t(`skillSync.mode.${option.value}`, option.title)),
          ),
        ),
      ),
      h(
        "label",
        { className: "skill-sync-check skill-sync-danger-check" },
        h("input", {
          type: "checkbox",
          checked: allowBulk,
          disabled: locked,
          onChange: (event) => setAllowBulk(event.target.checked),
        }),
        h(
          "span",
          null,
          t("skillSync.allowBulk", "允许批量删除（本次删除数超过基线一半时需勾选；请先预览确认）"),
        ),
      ),
      h(
        "div",
        { className: "skill-sync-actions" },
        button(
          "skill-sync-secondary",
          t("skillSync.preview", "预览计划"),
          () => sendCommand("preview", { mode }),
          locked || !configured,
        ),
        button(
          "skill-sync-primary",
          t("skillSync.run", "执行同步"),
          () => sendCommand("run", { mode, allowBulkDelete: allowBulk }),
          locked || !configured,
        ),
        running
          ? button("skill-sync-secondary", t("skillSync.cancel", "取消"), () => sendCommand("cancel"), busy)
          : null,
      ),
      h(
        "p",
        { className: "skill-sync-hint" },
        t(
          "skillSync.backupHint",
          "覆盖或删除前的旧版本会备份到 ~/.snowapp/skill-sync-backups/，保留最近 20 次同步。",
        ),
      ),
    ),

    h(
      "section",
      { className: "skill-sync-section" },
      h("h3", { className: "skill-sync-section-title" }, t("skillSync.section.result", "上次结果")),
      renderResult(),
    ),

    h(
      "section",
      { className: "skill-sync-section" },
      h("h3", { className: "skill-sync-section-title" }, t("skillSync.section.plan", "计划明细")),
      renderPlan(),
    ),

    h(
      "section",
      { className: "skill-sync-section" },
      h("h3", { className: "skill-sync-section-title" }, t("skillSync.section.logs", "运行日志")),
      renderLogs(),
    ),
  );
}
