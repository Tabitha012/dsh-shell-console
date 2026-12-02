// <dshell> Client half of the plugin.
//
// Two surfaces, both inside Settings -> Plugins:
//
//   1. a "Shell & Mouse Control" tab that shows whether the desktop can
//      actually be driven right now (with the reason when it cannot), the live
//      session list, and the plugin's own error log with refresh / copy / clear;
//   2. a card in the plugin list so the plugin can be found where every other
//      plugin lives.
//
// The tab reads the host through the plugin's own HTTP endpoints
// (/dsh-shell-console/state.json, /logs.json, POST /clear). That keeps the
// panel rendering even when the Remote face is unavailable, and the endpoints
// are plain JSON on the same origin the settings page already talks to.

window.__ModuleLoader__.load({
  id: "dsh-shell-console",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    // [h-createelement-v1] react/jsx-runtime exports (type, props, key) only:
// extra arguments are dropped and children must live in props. Use
// createElement instead so h(type, props, ...children) behaves as written.
const h = React.createElement;
    const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
const slots = require("@deepseek-ai/dsh-client-ui-slots");

    const NS = "dsh-shell-console";

    const ZH = {
      "tab.label": "Shell 与鼠标控制",
      "card.title": "Shell 与鼠标控制",
      "card.summary": "让助手直接键入目标窗口、打开真实 cmd/PowerShell 会话并读回输出。",
      "card.description":
        "插件级工具，任何会话都能调用。会话与日志归插件管理，不随对话消失。设置页可查看输入注入是否可用、当前后端、活动会话与报错日志。",
      "status.title": "运行状态",
      "status.backend": "当前后端",
      "status.reason": "判定依据",
      "status.helper": "Helper 路径",
      "status.session": "输入会话",
      "status.started": "加载时间",
      "backend.inject": "真实注入（键鼠 + 可见控制台）",
      "backend.relay": "管道（无窗口，输出精确）",
      "sessions.title": "活动会话",
      "sessions.empty": "当前没有会话。助手调用 shell_open 后会出现在这里。",
      "logs.title": "报错日志",
      "logs.empty": "暂无日志。",
      "logs.refresh": "刷新",
      "logs.copy": "复制",
      "logs.clear": "清空",
      "logs.copied": "已复制",
      "logs.cleared": "已清空",
      "logs.level": "级别",
      "logs.loading": "读取中…",
      "logs.failed": "读取日志失败",
      "status.failed": "读取状态失败",
      "status.loading": "读取状态中…",
    };

    const EN = {
      "tab.label": "Shell & Mouse",
      "card.title": "Shell & Mouse Control",
      "card.summary": "Type into real windows, open live cmd/PowerShell sessions, and read the output back.",
      "card.description":
        "Plugin-level tools available to every conversation. Sessions and logs belong to the plugin, not the chat. Settings shows whether input injection works, which backend is active, the live sessions and the error log.",
      "status.title": "Status",
      "status.backend": "Backend",
      "status.reason": "Why",
      "status.helper": "Helper path",
      "status.session": "Input session",
      "status.started": "Loaded at",
      "backend.inject": "Real injection (keys + visible console)",
      "backend.relay": "Pipe (no window, exact output)",
      "sessions.title": "Live sessions",
      "sessions.empty": "No sessions yet. They appear once the assistant calls shell_open.",
      "logs.title": "Error log",
      "logs.empty": "No log entries yet.",
      "logs.refresh": "Refresh",
      "logs.copy": "Copy",
      "logs.clear": "Clear",
      "logs.copied": "Copied",
      "logs.cleared": "Cleared",
      "logs.level": "Level",
      "logs.loading": "Loading…",
      "logs.failed": "Could not read the log",
      "status.failed": "Could not read status",
      "status.loading": "Loading status…",
    };

    function t(key) {
      const dict = (typeof navigator !== "undefined" && navigator.language || "").startsWith("zh") ? ZH : EN;
      return dict[key] ?? key;
    }

    const css = `
.dsc-root { display: flex; flex-direction: column; gap: 14px; }
.dsc-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); padding: 14px 16px; background: var(--dsw-alias-bg-layer-1); }
.dsc-card h3 { margin: 0 0 10px; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsc-grid { display: grid; grid-template-columns: 120px 1fr; gap: 6px 12px; font-size: 12px; }
.dsc-key { color: var(--dsw-alias-label-tertiary); }
.dsc-val { color: var(--dsw-alias-label-primary); word-break: break-all; }
.dsc-badge { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
.dsc-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.dsc-ok { background: var(--dsw-alias-state-business-primary); }
.dsc-warn { background: var(--dsw-alias-state-error-primary); }
.dsc-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsc-spacer { flex: 1; }
.dsc-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.dsc-table th, .dsc-table td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.dsc-table th { color: var(--dsw-alias-label-tertiary); font-weight: 500; }
.dsc-mono { font-family: var(--ds-font-family-code); font-size: 11.5px; }
.dsc-log { max-height: 320px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); padding: 8px; background: var(--dsw-alias-bg-module-platform); }
.dsc-line { display: grid; grid-template-columns: 132px 52px 110px 1fr; gap: 8px; font-family: var(--ds-font-family-code); font-size: 11.5px; padding: 2px 0; }
.dsc-line-error { color: var(--dsw-alias-state-error-primary); }
.dsc-line-warn { color: var(--dsw-alias-state-business-primary); }
.dsc-muted { color: var(--dsw-alias-label-tertiary); }
.dsc-empty { color: var(--dsw-alias-label-tertiary); font-size: 12px; padding: 8px 0; }
`;

    const tagId = `${NS}/client.css`;
    if (typeof document !== "undefined" && document.querySelector(`style[data-plugin-css="${tagId}"]`) === null) {
      const style = document.createElement("style");
      style.setAttribute("data-plugin", "");
      style.setAttribute("data-plugin-css", tagId);
      style.textContent = css;
      document.head.appendChild(style);
    }

    function fmtTime(iso) {
      if (!iso) return "—";
      try {
        return new Date(iso).toLocaleString();
      } catch {
        return iso;
      }
    }

    function StatusCard({ status, error }) {
      const backend = status?.backend;
      const ok = backend === "inject";
      return h(
        "div",
        { className: "dsc-card" },
        h("h3", null, t("status.title")),
        error
          ? h("div", { className: "dsc-empty" }, `${t("status.failed")}: ${error}`)
          : h(
              "div",
              { className: "dsc-grid" },
              h("div", { className: "dsc-key" }, t("status.backend")),
              h(
                "div",
                { className: "dsc-val dsc-badge" },
                h("span", { className: `dsc-dot ${ok ? "dsc-ok" : "dsc-warn"}` }),
                t(ok ? "backend.inject" : "backend.relay"),
                h("span", { className: "dsc-mono dsc-muted" }, `(${backend ?? "?"})`),
              ),
              h("div", { className: "dsc-key" }, t("status.reason")),
              h("div", { className: "dsc-val dsc-muted" }, status?.backendReason ?? "—"),
              h("div", { className: "dsc-key" }, t("status.helper")),
              h("div", { className: "dsc-val dsc-mono" }, /* [helper-field-v1] state.json calls it helper, the remote face calls it helperPath */ status?.helperPath ?? status?.helper ?? "—"),
              h("div", { className: "dsc-key" }, t("status.session")),
              h("div", { className: "dsc-val" }, String(status?.inputSession ?? "—")),
              h("div", { className: "dsc-key" }, t("status.started")),
              h("div", { className: "dsc-val" }, fmtTime(status?.startedAt)),
            ),
      );
    }

    function SessionsCard({ status }) {
      const rows = status?.sessions ?? [];
      return h(
        "div",
        { className: "dsc-card" },
        h("h3", null, t("sessions.title")),
        rows.length === 0
          ? h("div", { className: "dsc-empty" }, t("sessions.empty"))
          : h(
              "table",
              { className: "dsc-table" },
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  h("th", null, "id"),
                  h("th", null, "shell"),
                  h("th", null, "backend"),
                  h("th", null, "hwnd"),
                  h("th", null, "state"),
                ),
              ),
              h(
                "tbody",
                null,
                rows.map((s) =>
                  h(
                    "tr",
                    { key: s.id },
                    h("td", { className: "dsc-mono" }, s.id),
                    h("td", null, s.shell),
                    h("td", null, s.backend),
                    h("td", { className: "dsc-mono" }, s.hwnd ? String(s.hwnd) : "—"),
                    h("td", null, s.alive ? "alive" : "dead"),
                  ),
                ),
              ),
            ),
      );
    }

    function LogCard({ entries, loading, error, onRefresh, onClear, onCopy }) {
      return h(
        "div",
        { className: "dsc-card" },
        h(
          "div",
          { className: "dsc-row" },
          h("h3", { style: { margin: 0 } }, t("logs.title")),
          h("span", { className: "dsc-spacer" }),
          h(primitives.Button, { size: "sm", variant: "outline", onClick: onRefresh }, t("logs.refresh")),
          h(primitives.Button, { size: "sm", variant: "outline", onClick: onCopy }, t("logs.copy")),
          h(primitives.Button, { size: "sm", variant: "ghost", onClick: onClear }, t("logs.clear")),
        ),
        loading
          ? h("div", { className: "dsc-empty" }, t("logs.loading"))
          : error
            ? h("div", { className: "dsc-empty" }, `${t("logs.failed")}: ${error}`)
            : entries.length === 0
              ? h("div", { className: "dsc-empty" }, t("logs.empty"))
              : h(
                  "div",
                  { className: "dsc-log" },
                  entries.map((e, i) =>
                    h(
                      "div",
                      {
                        key: `${e.at}-${i}`,
                        className: `dsc-line${e.level === "error" ? " dsc-line-error" : e.level === "warn" ? " dsc-line-warn" : ""}`,
                      },
                      h("span", { className: "dsc-muted" }, fmtTime(e.at)),
                      h("span", null, e.level),
                      h("span", { className: "dsc-muted" }, e.op),
                      h("span", null, e.message),
                    ),
                  ),
                ),
      );
    }

    // [panel-http-v1] The settings panel reads the plugin's own HTTP endpoints.
    // It deliberately does not wait on a Remote service: the panel must render
    // even when the remote face is unavailable, and the endpoints are plain
    // JSON on the same origin the settings page is already talking to.
    const ENDPOINT = "/dsh-shell-console";

    async function readJson(path) {
      const response = await fetch(ENDPOINT + path, { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(path + " -> HTTP " + response.status);
      return response.json();
    }

    function Panel() {
      const [status, setStatus] = React.useState(null);
      const [statusError, setStatusError] = React.useState(null);
      const [entries, setEntries] = React.useState([]);
      const [loading, setLoading] = React.useState(true);
      const [logError, setLogError] = React.useState(null);

      const loadStatus = React.useCallback(async () => {
        try {
          setStatus(await readJson("/state.json"));
          setStatusError(null);
        } catch (error) {
          setStatusError(String(error?.message ?? error));
        }
      }, []);

      const loadLogs = React.useCallback(async () => {
        setLoading(true);
        try {
          const body = await readJson("/logs.json?lines=300");
          setEntries(body.entries ?? []);
          setLogError(null);
        } catch (error) {
          setLogError(String(error?.message ?? error));
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        loadStatus();
        loadLogs();
      }, [loadStatus, loadLogs]);

      return h(
        "div",
        { className: "dsc-root" },
        h(StatusCard, { status, error: statusError }),
        h(SessionsCard, { status }),
        h(LogCard, {
          entries,
          loading,
          error: logError,
          onRefresh: () => {
            loadStatus();
            loadLogs();
          },
          onClear: async () => {
            try {
              await fetch(ENDPOINT + "/clear", { method: "POST" });
            } finally {
              loadLogs();
            }
          },
          onCopy: () => {
            const text = entries.map((e) => e.at + "\t" + e.level + "\t" + e.op + "\t" + e.message).join("\n");
            try {
              primitives.writeClipboard(text);
            } catch {
              /* clipboard may be blocked; the panel still shows the rows */
            }
          },
        }),
      );
    }

    function PluginCard({ view }) {
      if (view === "summary") return h("span", null, t("card.summary"));
      return h(
        "div",
        { className: "dsc-root" },
        h("p", { style: { margin: 0 } }, t("card.description")),
        h("div", { className: "dsc-muted dsc-mono" }, "tools: shell_open · shell_run · shell_read · shell_type · shell_list · shell_close · shell_run_once · screen_state · screen_key · screen_type · screen_move · screen_click · screen_scroll · screen_windows · screen_focus · screen_capture · shell_control_log"),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }));
      const translate = ctx.locale.bind(NS);

      ctx.slots.inject("settings.plugins.tab", () =>
        ctx.slots.register(
          {
            name: "settings.plugins.tab",
            id: "shell-control",
            order: 20,
            label: () => translate("tab.label"),
            locale: NS,
          },
          Panel,
        ),
      );

      ctx.slots.inject("plugins.item", () =>
        ctx.slots.register(
          {
            name: "plugins.item",
            id: "shell-control",
            order: 20,
            label: () => translate("card.title"),
            locale: NS,
          },
          PluginCard,
        ),
      );
    }

    exports.name = "dsh-shell-console";
    // [panel-http-v2] Only real services: the panel talks HTTP, so it must not
    // wait on a Remote face that may never mount.
    exports.inject = ["slots", "locale"];
    exports.apply = apply;
    return module.exports;
  },
});
