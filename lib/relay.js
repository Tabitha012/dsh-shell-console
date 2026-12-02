// Minimal, dependency-free console relay.
//
// Why not a visible cmd.exe window with pipes?
//   Windows gives a console process its stdio from conhost; a pipe only works
//   when the child is created with those handles inherited *and* the console
//   subsystem does not attach. Launching "cmd.exe" with stdio:pipe() silently
//   drops the pipes (the child gets a fresh console), so commands written to
//   stdin go nowhere. Spawning the shell with `windowsHide` + `shell:false` and
//   no console allocation gives a true pipe-based shell, which is what a host
//   that cannot inject keystrokes needs.
//
// The trade-off is deliberate and reported: this backend has no window. The
// "inject" backend opens the real visible console for people who want to watch
// or take over; this one exists so commands still work when injection is
// blocked by a locked / non-interactive desktop.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLineDecoder, decodePipe } from "./encoding.js";
import { writeScriptFile } from "./scratch.js";

const SENTINEL = "__dsh_sc_done_";
const BUFFER_LIMIT = 200000;

const registry = new Map();
let counter = 0;

/**
 * [relay-encoding-v1] Append bytes through a per-line decoder.
 *
 * A long-lived console can mix code pages: the startup banner is OEM (936 here),
 * while a script that ran `chcp 65001` prints UTF-8. Decoding the whole stream
 * one way corrupts half of it, so each complete line is decoded on its own.
 */
function appendChunk(session, chunk) {
  session.buffer += session.decoder.push(chunk);
  if (session.buffer.length > BUFFER_LIMIT) session.buffer = session.buffer.slice(-BUFFER_LIMIT);
}

function stateFile() {
  const dir = join(tmpdir(), "dsh-shell-console");
  mkdirSync(dir, { recursive: true });
  return join(dir, "relay-sessions.json");
}

function persist() {
  try {
    const rows = [...registry.values()].map(({ child, ...rest }) => rest);
    writeFileSync(stateFile(), JSON.stringify(rows, null, 2), "utf8");
  } catch {
    /* state is a convenience, never a requirement */
  }
}

function restore() {
  if (registry.size > 0) return;
  try {
    if (!existsSync(stateFile())) return;
    const rows = JSON.parse(readFileSync(stateFile(), "utf8"));
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.id) continue;
      // A restored session has no live child: mark it dead but visible, so the
      // list explains why nothing can be run in it any more.
      registry.set(row.id, { ...row, decoder: createLineDecoder(), child: null, dead: true, exitCode: row.exitCode ?? null });
      counter = Math.max(counter, Number(String(row.id).replace(/\D/g, "")) || 0);
    }
  } catch {
    /* corrupt state: start clean */
  }
}

function strip(session) {
  const { child, ...rest } = session;
  return { ...rest, alive: Boolean(child) && !session.dead };
}

/** Absolute interpreter paths: spawn never needs PATH to be sane. */ // [relay-exe-v1]
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";
const PS_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

export function openRelay({ shell = "cmd", workdir, title } = {}) {
  restore();
  counter += 1;
  const id = `relay${counter}`;
  const isPs = /^(powershell|ps|pwsh)$/i.test(String(shell));

  const child = isPs
    ? spawn(
        PS_EXE,
        // [relay-ps-policy-v1] Commands run from a .ps1 file so CJK survives the
        // pipe, and a machine whose policy forbids script execution would refuse
        // it. Bypass applies to this child process only; the user's own policy is
        // untouched.
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
        {
          windowsHide: true,
          cwd: workdir || process.cwd(),
          stdio: ["pipe", "pipe", "pipe"],
        },
      )
    : spawn(CMD_EXE, ["/Q", "/D"], {
        windowsHide: true,
        cwd: workdir || process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
      });

  const session = {
    id,
    backend: "relay",
    shell: isPs ? "powershell" : "cmd",
    pid: child.pid ?? 0,
    title: String(title ?? `relay-${id}`),
    cwd: workdir || process.cwd(),
    openedAt: new Date().toISOString(),
    commands: 0,
    buffer: "",
    decoder: createLineDecoder(),
    exitCode: null,
    dead: false,
    child,
  };

  // cmd echoes what it reads back on stdout; PowerShell in -Command - mode
  // does not, so its output is clean. Both are trimmed by the caller.
  child.stdout.on("data", (chunk) => appendChunk(session, chunk));
  child.stderr.on("data", (chunk) => appendChunk(session, chunk));
  child.on("exit", (code) => {
    session.exitCode = code ?? 0;
    session.dead = true;
    persist();
  });
  // EPIPE on a dead child must surface as an error result, not crash the host.
  child.stdin.on("error", () => {
    session.dead = true;
  });

  registry.set(id, session);
  persist();
  return { ok: true, value: strip(session) };
}

export function listRelay() {
  restore();
  return { ok: true, value: { sessions: [...registry.values()].map(strip) } };
}

export function closeRelay(id) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };
  try {
    session.child?.kill();
  } catch {
    /* already gone */
  }
  registry.delete(id);
  persist();
  return { ok: true, value: { id, closed: true } };
}

export function readRelay(id) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };
  return { ok: true, value: { id, backend: "relay", alive: !session.dead, text: session.buffer ?? "" } };
}

/**
 * [relay-script-v1] Write the command to a script file and run that instead.
 *
 * A pipe's stdin bytes are read with the console input code page, so a UTF-8
 * command line reaches cmd as mojibake and `chcp 65001` on an earlier line does
 * not change it. A `.bat` saved as UTF-8 *without* a BOM and starting with
 * `chcp 65001` is decoded correctly, and a `.ps1` saved as UTF-8 *with* a BOM is
 * decoded correctly by PowerShell 5.1. Both keep the session alive, so the
 * relay still behaves like a shell rather than a series of one-shots.
 */
// [scratch-dir-v1] Scripts live in one trimmed directory (see scratch.js):
// a long session must not leave thousands of throwaway files in %TEMP%.
function writeScript(shell, command, sentinel) {
  if (shell === "cmd") {
    const body = `@echo off\r\nchcp 65001>nul\r\n` + command + `\r\necho ` + sentinel;
    const file = writeScriptFile("relay", "bat", body + `\r\n`);
    return { file, invoke: "call " + String.fromCharCode(34) + file + String.fromCharCode(34) };
  }
  const body =
    `\uFEFF$ErrorActionPreference='Continue'\r\n` +
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8\r\n` +
    command +
    `\r\nWrite-Output '` + sentinel + `'\r\n`;
  const file = writeScriptFile("relay", "ps1", body);
  return { file, invoke: ". " + String.fromCharCode(34) + file + String.fromCharCode(34) };
}

export function runRelayCommand(id, command, { timeoutMs = 30000, wait = true } = {}) {
  restore();
  const session = registry.get(id);
  if (!session) return { ok: false, error: { code: "no-session", message: `unknown session: ${id}` } };
  if (!session.child || session.dead) {
    return { ok: false, error: { code: "session-exited", message: `session ${id} has exited (code ${session.exitCode})` } };
  }

  session.commands += 1;
  const sentinel = `${SENTINEL}${session.commands}_${Date.now()}`;
  const script = writeScript(session.shell, command, sentinel);
  const start = (session.buffer ?? "").length;

  session.child.stdin.write(`${script.invoke}\r\n`);
  persist();

  const deadline = Date.now() + Math.max(500, Math.min(600000, timeoutMs));

  const collect = (finished) => {
    const text = (session.buffer ?? "").slice(start);
    const head = text.includes(sentinel) ? text.split(sentinel)[0] : text;
    return {
      ok: true,
      value: {
        id,
        backend: "relay",
        command,
        output: cleanOutput(head, script.invoke, session.shell),
        finished,
        sentinel,
      },
    };
  };

  if (!wait) {
    return new Promise((resolve) => setTimeout(() => resolve(collect(false)), 300));
  }

  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if ((session.buffer ?? "").slice(start).includes(sentinel)) {
        clearInterval(timer);
        resolve(collect(true));
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        resolve(collect(false));
      }
    }, 100);
  });
}

/**
 * Drop the shell's own echo lines and the prompt clutter, keeping real output.
 *
 * The command runs from a script file, so what the shell echoes back is
 * `call "<path>"` (cmd) or `. "<path>"` (PowerShell), never the command text
 * itself. Both that echo and the `cwd>` prompt prefix are noise.
 */
function cleanOutput(text, echoLine, shell) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\r/g, ""));

  const echo = String(echoLine ?? "").trim();
  const promptRe = shell === "cmd" ? /^[A-Za-z]:\\[^>]*>(.*)$/ : null;
  // [relay-banner-v1] The shell prints a banner when the session starts; it is
  // noise in a command result, and a prompt with nothing after it is just a
  // scrolled position.
  const bannerRe = /Microsoft Windows|Microsoft Corporation|保留所有权利|Copyright (C)/;
  const out = [];
  for (const line of lines) {
    if (bannerRe.test(line)) continue;
    const raw = line;
    let body = line;
    if (promptRe) {
      const m = promptRe.exec(line);
      if (m) {
        if (m[1].trim() === "") continue;
        body = m[1];
      }
    }
    const trimmed = body.trim();
    // The echoed invocation of the script file carries no result.
    if (trimmed !== "" && (trimmed === echo || echo.includes(trimmed))) continue;
    if (trimmed === "") {
      out.push("");
      continue;
    }
    out.push(raw === body ? body : body);
  }
  const deduped = out.filter((line, i) => !(i > 0 && line === out[i - 1] && line.trim() !== ""));
  return deduped.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export default { openRelay, listRelay, closeRelay, readRelay, runRelayCommand };
