// <dshell> Console sessions that work with or without input injection.
//
// Two backends, chosen automatically per machine and reported back to the
// caller so nothing is silently degraded:
//
//   1. "inject"  -- open a real visible console, focus it, type the command as
//                   scan codes and read the console's text buffer back through
//                   UI Automation / PrintWindow capture. This is the honest
//                   "a human is typing" path and it is what the plugin uses
//                   wherever Windows allows it.
//
//   2. "relay"   -- a pipe-owned shell. Commands go down stdin and output
//                   streams back, so a locked desktop (SendInput returns
//                   ERROR_ACCESS_DENIED) still gives exact command -> output.
//                   Trade-off: no window, nothing to watch or take over.
//
// The backend is decided once by probing SendInput and cached. Every session
// records which one it used, and tools report it. The registry lives in memory
// and is mirrored to %TEMP%\dsh-shell-console\sessions.json so a host restart
// does not orphan the sessions it opened. It belongs to the plugin, not to the
// chat, so a brand new conversation sees exactly the same sessions.
//
// Read-only text capture differs by backend and is never faked:
//   relay  -> exact stdout text.
//   inject -> UIA text if the machine exposes it, otherwise a PNG screenshot
//             path plus an explicit captureMethod, so the caller knows it is
//             looking at pixels rather than text.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHelper } from "./helper.js";
import { readConsoleText, cleanConsoleScreen } from "./console-text.js";
import {
  openRelay,
  runRelayCommand,
  readRelay,
  closeRelay,
  listRelay,
} from "./relay.js";

/** Marker echoed after every command so we can tell when it finished. */
const SENTINEL = "__dsh_sc_done_";

/** How many characters of a session's console we keep for the screen view. */
const SCREEN_LIMIT = 60000;

const registry = new Map();
let counter = 0;
let backendProbe = null;

function stateDir() {
  const dir = join(tmpdir(), "dsh-shell-console");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionFile() {
  return join(stateDir(), "sessions.json");
}

function persist() {
  try {
    const rows = [...registry.values()].map((s) => ({ ...s, text: (s.text ?? "").slice(-SCREEN_LIMIT) }));
    writeFileSync(sessionFile(), JSON.stringify(rows, null, 2), "utf8");
  } catch {
    /* a missing temp directory must never break a command */
  }
}

function restore() {
  if (registry.size > 0) return;
  try {
    if (!existsSync(sessionFile())) return;
    const rows = JSON.parse(readFileSync(sessionFile(), "utf8"));
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.id) continue;
      registry.set(row.id, { ...row, text: String(row.text ?? ""), stale: true });
      const n = Number(String(row.id).replace(/\D/g, ""));
      if (Number.isFinite(n)) counter = Math.max(counter, n);
    }
  } catch {
    /* corrupt state: start clean rather than crash the host */
  }
}

function publicView(session) {
  if (!session) return null;
  const { text, ...rest } = session;
  return { ...rest, textLength: (text ?? "").length };
}

/**
 * Decide once whether real input injection works on this desktop.
 * A locked / non-interactive session makes SendInput return ERROR_ACCESS_DENIED
 * without throwing, so the probe result is the only reliable signal.
 */
export async function detectBackend({ force = false } = {}) {
  if (backendProbe && !force) return backendProbe;
  const info = await runHelper("info", {}, { timeoutMs: 15000 });
  if (!info.ok) {
    backendProbe = {
      backend: "relay",
      reason: `helper unavailable (${info.error.code}); using pipes`,
      session: null,
    };
    return backendProbe;
  }
  const v = info.value ?? {};
  const injected = await runHelper("move", { dx: 0, dy: 0 }, { timeoutMs: 10000 });
  if (injected.ok) {
    backendProbe = {
      backend: "inject",
      reason: "SendInput accepted (desktop is interactive and unlocked)",
      session: v.session ?? null,
    };
  } else {
    backendProbe = {
      backend: "relay",
      reason: `SendInput rejected (${injected.error?.code}: ${injected.error?.message}); using pipes`,
      session: v.session ?? null,
    };
  }
  return backendProbe;
}

/** Counts as a live window only if the plugin still has a handle route to it. */
function isLive(session) {
  return !session.stale;
}

/**
 * Restored rows come back marked stale because their window handle may have
 * died while the host was not looking. Every listing re-checks them against the
 * window table instead of trusting that flag, so a console that survived a
 * restart is reported alive rather than lost.
 */
async function revalidate(appended = null) {
  if (!registry.size) return;
  const known = await runHelper("windows", { limit: 400 }, { timeoutMs: 15000 });
  const live = new Set(
    (known.ok ? known.value?.windows ?? [] : []).map((w) => Number(w.hwnd)).filter((n) => n > 0),
  );
  for (const session of registry.values()) {
    if (session.backend !== "inject") continue;
    if (Number(session.hwnd) > 0) session.stale = !live.has(Number(session.hwnd));
  }
  if (appended) appended.stale = false;
}

export async function openShell({ shell = "cmd", workdir, title, backend } = {}) {
  restore();
  const chosen = backend || (await detectBackend()).backend;

  if (chosen === "relay") {
    const opened = openRelay({ shell, workdir, title });
    if (!opened.ok) return opened;
    registry.set(opened.value.id, {
      ...opened.value,
      backend: "relay",
      text: "",
      stale: false,
      openedAt: opened.value.openedAt ?? new Date().toISOString(),
    });
    persist();
    return { ok: true, value: publicView(registry.get(opened.value.id)) };
  }

  counter += 1;
  const id = `sh${counter}`;
  const name = String(title ?? `DSH-Shell-Control-${counter}`).replace(/["%\r\n]/g, "").trim() || `DSH-Shell-Control-${counter}`;
  const isPs = /^(powershell|ps|pwsh)$/i.test(String(shell));
  const shellKind = isPs ? "powershell" : "cmd";

  const started = await runHelper(
    "start",
    { shell: shellKind, title: name, workdir: workdir || "", command: "" },
    { timeoutMs: 30000 },
  );
  if (!started.ok) return started;

  const session = {
    id,
    backend: "inject",
    shell: shellKind,
    hwnd: started.value.hwnd,
    pid: started.value.pid ?? 0,
    title: name,
    cwd: workdir || "",
    openedAt: new Date().toISOString(),
    commands: 0,
    text: "",
    stale: false,
  };
  registry.set(id, session);
  persist();
  return { ok: true, value: publicView(session) };
}

export async function listSessions() {
  restore();
  await revalidate();
  const relayRows = listRelay().value?.sessions ?? [];
  const alive = new Map(relayRows.map((r) => [r.id, r.alive]));
  const sessions = [...registry.values()].map((s) => ({
    ...publicView(s),
    alive: s.backend === "relay" ? Boolean(alive.get(s.id)) : isLive(s),
  }));
  return { ok: true, value: { sessions, backend: backendProbe?.backend ?? "auto" } };
}

export async function closeShell(id) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };
  if (session.backend === "relay") closeRelay(id);
  else await runHelper("close", { hwnd: session.hwnd }, { timeoutMs: 15000 });
  registry.delete(id);
  persist();
  return { ok: true, value: { id, closed: true } };
}

/** Append to the in-memory text tail used by the read tool and the UI. */
function remember(session, chunk) {
  if (!chunk) return;
  const next = `${session.text ?? ""}${chunk}`;
  session.text = next.length > SCREEN_LIMIT ? next.slice(-SCREEN_LIMIT) : next;
}

export async function runInShell(id, command, { timeoutMs = 30000, wait = true } = {}) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };

  if (session.backend === "relay") {
    const result = await runRelayCommand(id, command, { timeoutMs, wait });
    if (result.ok) remember(session, `${result.value.output}\n`);
    persist();
    return result;
  }

  // inject backend: type the line, press a real Enter, wait for the sentinel to
  // show up in the console text (or give up after timeoutMs).
  //
  // A "\r" character inside the typed text does NOT submit the line in cmd -
  // conhost translates keys, not control characters - so Enter must be sent as
  // a separate keystroke. That was verified against a real console window.
  session.commands += 1;
  const marker = `${SENTINEL}${session.commands}_${Date.now()}`;
  const echo = session.shell === "cmd" ? `echo ${marker}` : `Write-Output '${marker}'`;

  // [focus-warn-v1] SetForegroundWindow is allowed to be refused (the
  // foreground lock is not ours to break), and it does not decide where
  // keystrokes land here: SendInput goes to the console's own input queue.
  // Treating the refusal as fatal made every command fail on a window that
  // was simply not the active one. Try, and carry on either way.
  const focused = await runHelper("focus", { hwnd: session.hwnd }, { timeoutMs: 10000 });
  const focusNote = focused.ok ? null : (focused.value?.foreground ?? null);

  // [wmchar-submit-v1] One call per line, with the newline carried by the same
  // message stream: the console submits on the WM_CHAR CR that follows the
  // text, so there is no separate Enter keystroke that could land somewhere
  // else in between.
  const lines = [String(command), echo];
  for (const line of lines) {
    const typed = await runHelper("type", { hwnd: session.hwnd, text: line, enter: true }, { timeoutMs: 30000 });
    if (!typed.ok) return typed;
  }

  if (!wait) return { ok: true, value: { id, backend: "inject", command, output: "", finished: false, marker } };

  const deadline = Date.now() + Math.max(500, Math.min(600000, timeoutMs));
  let text = "";
  let method = "uia-helper";
  while (Date.now() < deadline) {
    // dshell.exe's own UIA route is dead on hosts without the CUIAutomation
    // ProgID, so fall back to the PowerShell reader before giving up.
    const screen = await runHelper("screen", { hwnd: session.hwnd }, { timeoutMs: 15000 });
    if (screen.ok && String(screen.value.text ?? "").length > 0) {
      text = String(screen.value.text ?? "");
    } else {
      const uia = await readConsoleText(session.hwnd);
      if (uia.ok) {
        method = "uia-powershell";
        text = cleanConsoleScreen(uia.value.text);
      }
    }
    if (text.includes(marker)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  remember(session, text);
  persist();
  const finished = text.includes(marker);
  return { ok: true, value: { id, backend: "inject", command, output: text, finished, marker, captureMethod: method } };
}

/**
 * Read what a session is showing. relay returns exact text; inject returns UIA
 * text when available and otherwise a screenshot path with an explicit method,
 * because pretends-to-be-text would be worse than saying "look at the picture".
 */
export async function readScreen(id) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };

  if (session.backend === "relay") {
    const r = readRelay(id);
    if (!r.ok) return r;
    remember(session, "");
    return { ok: true, value: { id, backend: "relay", alive: r.value.alive, captureMethod: "pipe", text: r.value.text ?? "" } };
  }

  const screen = await runHelper("screen", { hwnd: session.hwnd }, { timeoutMs: 20000 });
  if (screen.ok && String(screen.value.text ?? "").length > 0) {
    return { ok: true, value: { id, backend: "inject", captureMethod: "uia", text: String(screen.value.text) } };
  }

  const uia = await readConsoleText(session.hwnd);
  if (uia.ok) {
    remember(session, uia.value.text);
    persist();
    return {
      ok: true,
      value: {
        id,
        backend: "inject",
        captureMethod: "uia-powershell",
        text: cleanConsoleScreen(uia.value.text),
        note: "console screen text; command echoes and line wrapping are part of the picture",
      },
    };
  }

  const shot = await runHelper("capture", { hwnd: session.hwnd }, { timeoutMs: 20000 });
  if (shot.ok) {
    return {
      ok: true,
      value: {
        id,
        backend: "inject",
        captureMethod: "screenshot",
        text: "",
        imagePath: shot.value.path,
        note: `console text unreadable (${uia.error?.code}); a PNG was saved instead`,
      },
    };
  }
  return uia.ok ? shot : uia;
}

export async function typeIntoShell(id, text, { enter = true, delayMs = 20 } = {}) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };

  if (session.backend === "relay") {
    const payload = enter ? `${text}\r\n` : text;
    return runRelayCommand(id, payload, { timeoutMs: 2000, wait: false }).then((r) => ({
      ok: true,
      value: { id, backend: "relay", typed: text, enter, note: "written to stdin; use run to get output" },
    }));
  }

  await runHelper("focus", { hwnd: session.hwnd }, { timeoutMs: 10000 });
  const typed = await runHelper("type", { text, delayMs }, { timeoutMs: 30000 });
  if (!typed.ok) return typed;
  if (enter) {
    const sent = await runHelper("key", { combo: "enter" }, { timeoutMs: 15000 });
    if (!sent.ok) return sent;
  }
  return { ok: true, value: { id, backend: "inject", typed: text, enter } };
}

export const internals = { SENTINEL, registry };
