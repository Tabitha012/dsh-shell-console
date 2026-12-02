// <dshell> Settings-facing remote service.
//
// This is the read side of the plugin: the settings panel shows whether the
// desktop is drivable, what backend was chosen and why, the live session list,
// and the plugin's own error log. It never drives the desktop itself - actions
// belong to the tools, which carry the assistant's intent.
//
// Registered like any other Cordis service; the client half reaches it through
// the generated Remote manifest in ./typert.host.js and the matching descriptor
// list in ./typert.client.js.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperPath } from "./helper.js";
import { detectBackend, listSessions } from "./sessions.js";

const STATE_DIR = join(tmpdir(), "dsh-shell-console");
const LOG_FILE = join(STATE_DIR, "plugin.log");

export const SERVICE_NAME = "shellControl";
export const NAMESPACE = "shellControl";

function readState() {
  try {
    if (!existsSync(join(STATE_DIR, "state.json"))) return {};
    return JSON.parse(readFileSync(join(STATE_DIR, "state.json"), "utf8"));
  } catch {
    return {};
  }
}

export function readLogTail(lines = 200) {
  try {
    if (!existsSync(LOG_FILE)) return [];
    const all = readFileSync(LOG_FILE, "utf8").split(/\r?\n/).filter((l) => l.trim());
    return all
      .slice(-Math.max(1, Math.min(2000, lines)))
      .map((line) => {
        try {
          const row = JSON.parse(line);
          return {
            at: String(row.at ?? ""),
            level: String(row.level ?? "info"),
            op: String(row.op ?? ""),
            message: String(row.message ?? ""),
          };
        } catch {
          return { at: "", level: "info", op: "raw", message: line };
        }
      });
  } catch {
    return [];
  }
}

/** Empty the log file, keeping the path so the reader never has to guess. */
export function clearPluginLog() {
  try {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(LOG_FILE, "", "utf8");
    return { ok: true };
  } catch (error) {
    return { ok: false };
  }
}

/** One snapshot the settings panel can render without guessing. */
export async function describePlugin() {
  const detected = await detectBackend();
  const sessions = await listSessions();
  const state = readState();
  return {
    plugin: "dsh-shell-console",
    version: "1.0.0",
    helperPath: helperPath,
    backend: detected.backend,
    backendReason: detected.reason,
    inputSession: detected.session ?? null,
    startedAt: String(state.startedAt ?? ""),
    sessions: (sessions.value?.sessions ?? []).map((s) => ({
      id: String(s.id),
      backend: String(s.backend ?? ""),
      shell: String(s.shell ?? ""),
      title: String(s.title ?? ""),
      alive: Boolean(s.alive),
      hwnd: Number(s.hwnd ?? 0),
    })),
  };
}
