// <dshell> Plugin host half.
//
// Registers the tools that let the assistant drive a Windows desktop: keyboard,
// mouse, and real cmd / PowerShell sessions that can be typed into and read
// back. Everything here is plugin-scoped, not conversation-scoped, so a brand
// new chat window loads the same tools and sees the same live sessions.
//
// Diagnostics are written to a rotating JSONL log under %TEMP% and served to the
// settings UI over the local web server, so "view this plugin's errors" works
// from Settings without any extra RPC plumbing.

import { spawn } from "node:child_process";
import { z } from "./schema.js";
import { defineTool } from "./tooldsl.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, runHelper, helperPath } from "./helper.js";
import { decodePipe } from "./encoding.js";
import { writeScriptFile } from "./scratch.js";
import {
  detectBackend,
  openShell,
  listSessions,
  closeShell,
  runInShell,
  readScreen,
  typeIntoShell,
} from "./sessions.js";

export const name = "dsh-shell-console";

/** Where the log and the last-seen state live. Stable across sessions. */
const STATE_DIR = join(tmpdir(), "dsh-shell-console");
const LOG_FILE = join(STATE_DIR, "plugin.log");
const STATE_FILE = join(STATE_DIR, "state.json");
const LOG_LIMIT_BYTES = 2 * 1024 * 1024;

/** Absolute interpreter paths: CreateProcess and spawn never search PATH for us. */
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";
const PS_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * [cmd-batch-v1] Write a UTF-8 batch file (no BOM) and return its path.
 *
 * cmd decodes a pipe's bytes with the console input code page, so a command
 * line containing CJK arrives as mojibake and an earlier chcp cannot help —
 * the bytes were already decoded. A .bat saved as UTF-8 without a BOM, whose
 * first line sets the code page, is read correctly.
 */
// [scratch-dir-v1] The batch file lives in the shared, trimmed script directory.
function writeBatch(command) {
  return writeScriptFile("once", "bat", "@echo off\r\nchcp 65001>nul\r\n" + command + "\r\n");
}

/** One-shot command through a pipe. No window, no persistent process. */
function runOnce({ shell, command, workdir, timeoutMs }) {
  return new Promise((resolve) => {
    const isPs = shell !== "cmd";
    const exe = isPs ? PS_EXE : CMD_EXE;
    const argv = isPs
      ? [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          // Windows PowerShell 5.1 writes OEM bytes to a redirected stdout, so
          // CJK would arrive as mojibake. Pin both directions to UTF-8 first.
          "$ErrorActionPreference='Continue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + command,
        ]
      : ["/d", "/c", "call", writeBatch(command)];

    let outChunks = [];
    let errChunks = [];
    let settled = false;
    let child;
    const finish = (exitCode, note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = decodePipe(Buffer.concat(outChunks));
      const errText = decodePipe(Buffer.concat(errChunks));
      resolve({ stdout, stderr: note ? errText + note : errText, exitCode });
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch {}
      finish(124, "\n[dsh-shell-console] timeout after " + timeoutMs + "ms");
    }, timeoutMs);
    try {
      child = spawn(exe, argv, {
        cwd: workdir || process.cwd(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      });
    } catch (error) {
      finish(1, String(error?.message ?? error));
      return;
    }
    child.stdout.on("data", (d) => { outChunks.push(Buffer.from(d)); });
    child.stderr.on("data", (d) => { errChunks.push(Buffer.from(d)); });
    child.on("error", (error) => finish(1, String(error?.message ?? error)));
    child.on("close", (code) => finish(Number(code ?? 0), ""));
  });
}


function ensureStateDir() {
  mkdirSync(STATE_DIR, { recursive: true });
  return STATE_DIR;
}

function rotateIfNeeded() {
  try {
    if (!existsSync(LOG_FILE)) return;
    if (statSync(LOG_FILE).size < LOG_LIMIT_BYTES) return;
    writeFileSync(`${LOG_FILE}.1`, readFileSync(LOG_FILE));
    writeFileSync(LOG_FILE, "");
  } catch {
    /* logging must never break a tool call */
  }
}

let logChain = Promise.resolve();

/**
 * Append one structured line to the log. Errors land here with the failing
 * operation and a short message, which is exactly what the settings panel
 * shows; successes are recorded at "debug" so failures stay readable.
 */
export function logEvent(level, op, message, extra = {}) {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    level,
    op,
    message: String(message ?? ""),
    ...extra,
  });
  logChain = logChain
    .then(() => {
      ensureStateDir();
      rotateIfNeeded();
      appendFileSync(LOG_FILE, `${line}\n`, "utf8");
    })
    .catch(() => {});
  return logChain;
}

function writeState(patch) {
  try {
    ensureStateDir();
    let prev = {};
    if (existsSync(STATE_FILE)) {
      try {
        prev = JSON.parse(readFileSync(STATE_FILE, "utf8"));
      } catch {
        prev = {};
      }
    }
    writeFileSync(STATE_FILE, JSON.stringify({ ...prev, ...patch, updatedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch {
    /* state is a convenience */
  }
}

export function readState() {
  try {
    if (!existsSync(STATE_FILE)) return {};
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function readLogTail(lines) {
  try {
    if (!existsSync(LOG_FILE)) return [];
    const raw = readFileSync(LOG_FILE, "utf8");
    const all = raw.split(/\r?\n/).filter((l) => l.trim());
    const tail = all.slice(-Math.max(1, Math.min(2000, lines)));
    return tail.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { at: null, level: "info", op: "raw", message: line };
      }
    });
  } catch {
    return [];
  }
}

export function clearLog() {
  try {
    ensureStateDir();
    writeFileSync(LOG_FILE, "", "utf8");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

export const Config = z.object({
  logLevel: z.union([z.const("errors"), z.const("all")]).default("errors").description("写入日志的详细程度"),
  defaultTimeoutMs: z.number().default(30000).description("命令等待输出完成的默认超时（毫秒）"),
  preferBackend: z
    .union([z.const("auto"), z.const("inject"), z.const("relay")])
    .default("auto")
    .description("auto 优先真实注入；inject 只用可见控制台；relay 只用管道"),
});

export const inject = ["tools", "webServer"];

/** Unwrap a helper result into a tool value or throw a readable error. */
function must(result, op) {
  if (result?.ok) return result.value;
  const error = result?.error ?? { code: "unknown", message: "no result" };
  throw new Error(`${op} failed: ${error.code}: ${error.message}`);
}

function text(value) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

export function apply(ctx, config) {
  const timeout = Math.max(1000, Math.min(600000, Number(config?.defaultTimeoutMs) || 30000));
  const prefer = config?.preferBackend ?? "auto";

  ctx.effect(() => {
    ensureStateDir();
    writeState({ plugin: name, version: "1.0.0", startedAt: new Date().toISOString(), helper: helperPath });
    logEvent("info", "apply", "plugin loaded", { prefer, timeout });
    // Warm the helper so the very first tool call is not paying C# compile time.
    ensureHelper()
      .then((r) => logEvent(r.ok ? "info" : "error", "helper", r.ok ? "helper ready" : r.error?.message ?? "helper failed"))
      .catch((e) => logEvent("error", "helper", e?.message ?? String(e)));
    return () => logEvent("info", "dispose", "plugin unloaded");
  });

  async function backend(override) {
    const chosen = override && override !== "auto" ? override : prefer;
    if (chosen === "inject" || chosen === "relay") return chosen;
    const detected = await detectBackend();
    writeState({ backend: detected.backend, backendReason: detected.reason });
    return detected.backend;
  }

  // ---------------------------------------------------------------- sessions

  ctx.tools.register(
    defineTool({
      name: "shell_open",
      description:
        "打开一个持久的 cmd 或 PowerShell 会话。会话归插件管理、跨对话共享，之后可用 shell_run 在其中执行命令、shell_read 读回屏幕。inject 后端会弹出可见的控制台窗口并真实键入；relay 后端没有窗口但输出精确。",
      parameters: {
        shell: { type: "string", enum: ["cmd", "powershell"], description: "cmd 或 powershell，默认 cmd" },
        workdir: { type: "string", description: "起始工作目录" },
        title: { type: "string", description: "窗口标题（便于人工识别）" },
        backend: { type: "string", enum: ["auto", "inject", "relay"], description: "auto 由插件探测决定" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            id: { type: "string" },
            backend: { type: "string" },
            shell: { type: "string" },
            hwnd: { type: "number" },
            title: { type: "string" },
          },
        },
        render: (_args, value) => text(`session ${value.id} (${value.backend}/${value.shell}) ${value.title ?? ""}`),
      },
      async execute(args) {
        const id = args.shell === "powershell" ? "powershell" : "cmd";
        const be = await backend(args.backend);
        const result = await openShell({ shell: id, workdir: args.workdir, title: args.title, backend: be });
        if (!result.ok) {
          logEvent("error", "shell_open", result.error.message, { code: result.error.code });
          throw new Error(`shell_open failed: ${result.error.code}: ${result.error.message}`);
        }
        logEvent("info", "shell_open", `opened ${result.value.id}`, { backend: result.value.backend });
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "shell_run",
      description:
        "在指定会话里执行一条命令并等它跑完，返回输出。inject 后端返回的是控制台屏幕文本（含命令回显）；relay 后端返回精确 stdout。",
      parameters: {
        id: { type: "string", required: true, description: "shell_open 返回的会话 id" },
        command: { type: "string", required: true, description: "要执行的命令行（单个命令，不含换行）" },
        timeoutMs: { type: "number", description: "等待超时，默认取插件配置" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            id: { type: "string" },
            backend: { type: "string" },
            output: { type: "string" },
            finished: { type: "boolean" },
            captureMethod: { type: "string" },
          },
        },
        render: (_args, value) => text(value.output?.trim() || `(no output, finished=${value.finished})`),
      },
      async execute(args) {
        const result = await runInShell(args.id, args.command, { timeoutMs: args.timeoutMs ?? timeout });
        if (!result.ok) {
          logEvent("error", "shell_run", result.error.message, { code: result.error.code, id: args.id });
          throw new Error(`shell_run failed: ${result.error.code}: ${result.error.message}`);
        }
        logEvent("debug", "shell_run", args.command, { id: args.id, finished: result.value.finished });
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "shell_read",
      description: "读取会话当前可见内容。relay 返回精确文本；inject 优先返回控制台屏幕文本，读不到时返回截图路径。",
      parameters: {
        id: { type: "string", required: true, description: "会话 id" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            id: { type: "string" },
            backend: { type: "string" },
            captureMethod: { type: "string" },
            text: { type: "string" },
            imagePath: { type: "string" },
            note: { type: "string" },
          },
        },
        render: (_args, value) =>
          text(value.text?.trim() || `[${value.captureMethod}] ${value.imagePath ?? ""} ${value.note ?? ""}`.trim()),
      },
      async execute(args) {
        const result = await readScreen(args.id);
        if (!result.ok) {
          logEvent("error", "shell_read", result.error.message, { code: result.error.code, id: args.id });
          throw new Error(`shell_read failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "shell_type",
      description: "向会话键入一段文字（可含回车），用于交互式程序、密码提示、REPL 等。不返回输出，需要输出用 shell_read。",
      parameters: {
        id: { type: "string", required: true, description: "会话 id" },
        text: { type: "string", required: true, description: "要键入的文字" },
        enter: { type: "boolean", description: "末尾是否按回车，默认 true" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, typed: { type: "string" } } },
        render: (_args, value) => text(`typed ${value.typed?.length ?? 0} chars`),
      },
      async execute(args) {
        const result = await typeIntoShell(args.id, args.text, { enter: args.enter !== false });
        if (!result.ok) {
          logEvent("error", "shell_type", result.error.message, { code: result.error.code, id: args.id });
          throw new Error(`shell_type failed: ${result.error.code}: ${result.error.message}`);
        }
        return { ok: true, typed: args.text };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "shell_list",
      description: "列出当前所有会话（跨对话共享）及其存活状态与所用后端。",
      parameters: {},
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            sessions: { type: "array", items: { type: "object", additionalProperties: true } },
            backend: { type: "string" },
          },
        },
        render: (_args, value) =>
          text(value.sessions.length ? value.sessions.map((s) => `${s.id}\t${s.backend}\t${s.shell}\t${s.alive ? "alive" : "dead"}\t${s.title ?? ""}`).join("\n") : "no sessions"),
      },
      async execute() {
        const result = await listSessions();
        if (!result.ok) throw new Error(`shell_list failed: ${result.error.code}: ${result.error.message}`);
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "shell_close",
      description: "关闭并忘记一个会话。",
      parameters: {
        id: { type: "string", required: true, description: "会话 id" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { id: { type: "string" }, closed: { type: "boolean" } } },
        render: (_args, value) => text(`closed ${value.id}`),
      },
      async execute(args) {
        const result = await closeShell(args.id);
        if (!result.ok) {
          logEvent("error", "shell_close", result.error.message, { code: result.error.code, id: args.id });
          throw new Error(`shell_close failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  // ----------------------------------------------------------- desktop input

  ctx.tools.register(
    defineTool({
      name: "screen_state",
      description: "报告输入注入是否可用（锁屏时 SendInput 会被拒绝）、当前前台窗口、光标位置，以及插件选用哪个后端。",
      parameters: {},
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            backend: { type: "string" },
            reason: { type: "string" },
            cursor: { type: "object", additionalProperties: true },
            foreground: { type: "object", additionalProperties: true },
          },
        },
        render: (_args, value) => text(`${value.backend}: ${value.reason}\ncursor ${value.cursor?.x},${value.cursor?.y}\nforeground ${value.foreground?.title ?? ""}`),
      },
      async execute() {
        const detected = await detectBackend({ force: true });
        const info = await runHelper("info", {}, { timeoutMs: 15000 });
        const cursor = await runHelper("cursor", {}, { timeoutMs: 10000 });
        writeState({ backend: detected.backend, backendReason: detected.reason });
        logEvent("info", "screen_state", detected.reason);
        return {
          backend: detected.backend,
          reason: detected.reason,
          cursor: cursor.ok ? cursor.value : null,
          foreground: info.ok ? info.value.foreground : null,
          session: info.ok ? info.value.session : null,
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_key",
      description: "发送按键或组合键，例如 enter、tab、esc、ctrl+c、alt+f4、win+r。支持按住修饰键组合。",
      parameters: {
        combo: { type: "string", required: true, description: "组合键，用 + 连接，如 ctrl+shift+esc" },
        repeat: { type: "number", description: "重复次数，默认 1" },
        delayMs: { type: "number", description: "每次之间间隔毫秒" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, combo: { type: "string" } } },
        render: (_args, value) => text(`sent ${value.combo}`),
      },
      async execute(args) {
        const result = await runHelper("key", { combo: args.combo, repeat: args.repeat ?? 1, delayMs: args.delayMs ?? 0 }, { timeoutMs: 20000 });
        if (!result.ok) {
          logEvent("error", "screen_key", result.error.message, { code: result.error.code, combo: args.combo });
          throw new Error(`screen_key failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_type",
      description: "键入任意 Unicode 文本（中文可以），发到当前前台窗口。只打字，不按回车——需要回车用 screen_key combo=enter。",
      parameters: {
        text: { type: "string", required: true, description: "要键入的文本" },
        delayMs: { type: "number", description: "字符间隔毫秒" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, characters: { type: "number" } } },
        render: (_args, value) => text(`typed ${value.characters ?? 0} characters`),
      },
      async execute(args) {
        const result = await runHelper("type", { text: args.text, delayMs: args.delayMs ?? 10 }, { timeoutMs: 60000 });
        if (!result.ok) {
          logEvent("error", "screen_type", result.error.message, { code: result.error.code });
          throw new Error(`screen_type failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_move",
      description: "移动鼠标。给 x/y 用绝对屏幕坐标；给 dx/dy 用相对位移。",
      parameters: {
        x: { type: "number", description: "绝对 X" },
        y: { type: "number", description: "绝对 Y" },
        dx: { type: "number", description: "相对位移 X" },
        dy: { type: "number", description: "相对位移 Y" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, x: { type: "number" }, y: { type: "number" } } },
        render: (_args, value) => text(`cursor ${value.x},${value.y}`),
      },
      async execute(args) {
        const result = await runHelper("move", args, { timeoutMs: 15000 });
        if (!result.ok) {
          logEvent("error", "screen_move", result.error.message, { code: result.error.code });
          throw new Error(`screen_move failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_click",
      description: "在指定坐标点击鼠标；不给坐标则在当前位置点击。",
      parameters: {
        x: { type: "number", description: "绝对 X（可选）" },
        y: { type: "number", description: "绝对 Y（可选）" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "默认 left" },
        count: { type: "number", description: "点击次数，默认 1；2 为双击" },
        delayMs: { type: "number", description: "两次点击之间的间隔毫秒" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, x: { type: "number" }, y: { type: "number" } } },
        render: (_args, value) => text(`clicked ${value.button ?? ""} at ${value.x},${value.y}`),
      },
      async execute(args) {
        const result = await runHelper("click", args, { timeoutMs: 20000 });
        if (!result.ok) {
          logEvent("error", "screen_click", result.error.message, { code: result.error.code });
          throw new Error(`screen_click failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_scroll",
      description: "滚动鼠标滚轮。amount 正数向上、负数向下；可指定滚轮位置。",
      parameters: {
        amount: { type: "number", required: true, description: "滚动格数，正上负下" },
        horizontal: { type: "boolean", description: "是否横向滚动" },
        x: { type: "number", description: "滚动位置 X（可选）" },
        y: { type: "number", description: "滚动位置 Y（可选）" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" } } },
        render: () => text("scrolled"),
      },
      async execute(args) {
        const result = await runHelper("scroll", args, { timeoutMs: 15000 });
        if (!result.ok) {
          logEvent("error", "screen_scroll", result.error.message, { code: result.error.code });
          throw new Error(`screen_scroll failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_windows",
      description: "列出可见顶层窗口（hwnd、标题、类名、进程、矩形），可按标题/进程过滤。",
      parameters: {
        title: { type: "string", description: "标题包含匹配" },
        process: { type: "string", description: "进程名精确匹配" },
        limit: { type: "number", description: "最多返回多少条，默认 40" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: { windows: { type: "array", items: { type: "object", additionalProperties: true } } },
        },
        render: (_args, value) =>
          text(value.windows.map((w) => `${w.hwnd}\t${w.process}\t${w.title}`).join("\n") || "no windows"),
      },
      async execute(args) {
        const result = await runHelper("windows", { title: args.title, process: args.process, limit: args.limit ?? 40 }, { timeoutMs: 20000 });
        if (!result.ok) {
          logEvent("error", "screen_windows", result.error.message, { code: result.error.code });
          throw new Error(`screen_windows failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_focus",
      description: "把某个窗口切到前台。可用 hwnd，或按 title / process / className 匹配第一个可见窗口。",
      parameters: {
        hwnd: { type: "number", description: "窗口句柄" },
        title: { type: "string", description: "标题包含匹配" },
        process: { type: "string", description: "进程名" },
        className: { type: "string", description: "窗口类名" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, hwnd: { type: "number" }, title: { type: "string" } } },
        render: (_args, value) => text(`focused ${value.hwnd} ${value.title ?? ""}`),
      },
      async execute(args) {
        const result = await runHelper("focus", args, { timeoutMs: 15000 });
        if (!result.ok) {
          logEvent("error", "screen_focus", result.error.message, { code: result.error.code });
          throw new Error(`screen_focus failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "screen_capture",
      description: "截取一个窗口保存为 PNG，返回文件路径。GPU 合成的窗口（Windows Terminal）也能截。",
      parameters: {
        hwnd: { type: "number", description: "窗口句柄" },
        title: { type: "string", description: "标题匹配（不给 hwnd 时用）" },
        path: { type: "string", description: "保存路径（可选）" },
      },
      output: {
        schema: { type: "object", additionalProperties: true, properties: { path: { type: "string" }, width: { type: "number" }, height: { type: "number" } } },
        render: (_args, value) => text(`saved ${value.path} (${value.width}x${value.height})`),
      },
      async execute(args) {
        const result = await runHelper("capture", args, { timeoutMs: 30000 });
        if (!result.ok) {
          logEvent("error", "screen_capture", result.error.message, { code: result.error.code });
          throw new Error(`screen_capture failed: ${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "shell_run_once",
      description: "不必开会话，直接跑一条命令并取回 stdout/exitCode（无窗口、不起持久进程）。适合一次性查询。",
      parameters: {
        shell: { type: "string", enum: ["cmd", "powershell"], description: "默认 powershell" },
        command: { type: "string", required: true, description: "命令" },
        workdir: { type: "string", description: "工作目录" },
        timeoutMs: { type: "number", description: "超时，默认取配置" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: { stdout: { type: "string" }, stderr: { type: "string" }, exitCode: { type: "number" } },
        },
        render: (_args, value) => text(value.stdout?.trim() || value.stderr?.trim() || `exit ${value.exitCode}`),
      },
      async execute(args, exec) {
        const result = await runOnce({
          shell: args.shell,
          command: args.command,
          workdir: args.workdir,
          timeoutMs: args.timeoutMs ?? timeout,
        });
        if (result?.exitCode !== 0) {
          logEvent("info", "shell_run_once", args.command, { exitCode: result?.exitCode });
        }
        return {
          stdout: String(result?.stdout ?? ""),
          stderr: String(result?.stderr ?? ""),
          exitCode: Number(result?.exitCode ?? 0),
        };
      },
    }),
  );

  // ------------------------------------------------------- self-service logs

  ctx.tools.register(
    defineTool({
      name: "shell_control_log",
      description: "查看本插件最近的日志/报错，或清空日志。给 clear=true 清空。",
      parameters: {
        lines: { type: "number", description: "返回最近多少行，默认 50" },
        clear: { type: "boolean", description: "清空日志" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: { entries: { type: "array", items: { type: "object", additionalProperties: true } } },
        },
        render: (_args, value) =>
          text(
            value.entries.length
              ? value.entries.map((e) => `${e.at ?? ""}\t${e.level}\t${e.op}\t${e.message}`).join("\n")
              : "(no log entries)",
          ),
      },
      async execute(args) {
        if (args.clear) {
          const cleared = clearLog();
          return { entries: [], cleared: cleared.ok };
        }
        return { entries: readLogTail(args.lines ?? 50) };
      },
    }),
  );

  // The settings panel needs a Remote face to read status and logs; mount it
  // from here so enabling the plugin enables both halves together.
  ctx.inject(["typert"], async (inner) => {
    try {
      const mod = await import("./remote.js");
      mod.applyRemote(inner);
      logEvent("info", "remote", "shellControl service mounted");
    } catch (error) {
      logEvent("error", "remote", `could not mount shellControl: ${error?.message ?? error}`);
    }
  });

  // The settings panel is a browser page: it cannot call the tools above, so it
  // also reads the same log and state as static files over the local web
  // server. Useful when the Remote face is unavailable.
  const ROUTE_PATH = "/dsh-shell-console";

  ctx.inject(["webServer"], (inner) => {
    // [route-idempotent-v1] The webServer route table is process-wide, while a
    // hot reload builds a fresh plugin scope. Registering the same prefix twice
    // throws "duplicate prefix route", so the table is claimed once per process
    // and the live handler is swapped through a slot the dispatcher reads.
    const ROUTE_KEY = "__dshShellConsoleRoute";
    const slot = (globalThis[ROUTE_KEY] ??= { path: ROUTE_PATH, handler: null });
    slot.path = ROUTE_PATH;
    slot.handler = async function handler(req, res) {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status, type, body) => {
        res.statusCode = status;
        res.setHeader("content-type", type);
        res.setHeader("cache-control", "no-store");
        res.end(body);
      };
      try {
        if (url.pathname.endsWith("/state.json")) {
          // [state-sessions-v1] The settings panel shows the live session list
          // beside the backend verdict, so the state file carries both.
          const live = await listSessions();
          const sessions = live.ok ? live.value.sessions : [];
          const state = { ...readState(), helper: helperPath, sessions, inputSession: sessions.length };
          return send(200, "application/json; charset=utf-8", JSON.stringify(state));
        }
        if (url.pathname.endsWith("/logs.json")) {
          const lines = Number(url.searchParams.get("lines") ?? 200);
          const entries = readLogTail(Number.isFinite(lines) ? lines : 200);
          return send(200, "application/json; charset=utf-8", JSON.stringify({ entries }));
        }
        if (url.pathname.endsWith("/clear") && req.method === "POST") {
          return send(200, "application/json; charset=utf-8", JSON.stringify(clearLog()));
        }
        return send(404, "application/json; charset=utf-8", JSON.stringify({ error: "not found" }));
      } catch (error) {
        return send(500, "application/json; charset=utf-8", JSON.stringify({ error: String(error?.message ?? error) }));
      }
    };

    // [route-disposer-v1] A hot reload evaluates a fresh module while the process-wide
    // route table survives, so the previous generation's disposer is called
    // before claiming the prefix again. Claiming can still fail when a stale
    // route from an older build owns the path: that must never break activation,
    // so the failure is logged and the tools keep working.
    try {
      if (typeof slot.dispose === "function") slot.dispose();
    } catch (error) {
      logEvent("warn", "http", "could not release the previous route: " + (error?.message ?? error));
    }
    try {
      slot.dispose = inner.webServer.register({
        kind: "prefix",
        path: slot.path,
        handler: (req, res) => slot.handler(req, res),
      });
    } catch (error) {
      slot.dispose = null;
      logEvent("warn", "http", "route claim failed (a restart frees it): " + (error?.message ?? error));
    }
    logEvent("info", "http", "log endpoint registered at " + slot.path);
  });
}

