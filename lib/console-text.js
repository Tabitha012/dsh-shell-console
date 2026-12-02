// <dshell> Reading a *visible* console back as text when the .NET helper cannot.
//
// dshell.exe cannot reach UIA on this machine: the COM registration for
// "UIAutomationClient.CUIAutomation" is missing, so Type.GetTypeFromProgID
// returns null and every TextPattern lookup comes back empty. The same
// assemblies load fine from PowerShell, where a console window exposes its
// screen text as a TextPattern on a child Document element. Verified end to
// end: type "echo x" into a console, and the return value contains "x".
//
// This is the text route for the inject backend. It reads the console's screen
// layout (fixed-width, space padded), not stdout, so output keeps command
// echoes and wrapping. The pipe backend exists for exact streams.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "..", "bin", "console-text.ps1");

const POWERSHELL = "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * @param {number} hwnd console window handle
 * @returns {Promise<{ok:true,value:{text:string,rows:string[],visited:number}}|{ok:false,error:{code:string,message:string}}>}
 */
export function readConsoleText(hwnd) {
  if (!hwnd) {
    return Promise.resolve({ ok: false, error: { code: "no-hwnd", message: "no window handle given" } });
  }
  if (!existsSync(scriptPath)) {
    return Promise.resolve({
      ok: false,
      error: { code: "reader-missing", message: `console text reader not found at ${scriptPath}` },
    });
  }
  const exe = existsSync(POWERSHELL) ? POWERSHELL : "powershell.exe";
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Hwnd", String(hwnd)];

  return new Promise((resolve) => {
    execFile(exe, args, { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout ?? "").trim();
      const line = text.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop();
      if (line) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.ok) {
            return resolve({ ok: true, value: { text: parsed.text ?? "", rows: parsed.rows ?? [], visited: parsed.visited ?? 0 } });
          }
          return resolve({
            ok: false,
            error: { code: parsed.code ?? "reader-failed", message: `console text reader returned ${parsed.code ?? "an error"}` },
          });
        } catch {
          /* fall through to the generic failure below */
        }
      }
      resolve({
        ok: false,
        error: {
          code: err ? "reader-spawn-failed" : "reader-bad-output",
          message: String(stderr ?? "").trim() || (err?.message ?? "console text reader produced no JSON"),
        },
      });
    });
  });
}

/** Trim the trailing prompt/padding that a console screen always carries. */
export function cleanConsoleScreen(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line, i, all) => !(line === "" && (i === 0 || i === all.length - 1)))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

export default { readConsoleText, cleanConsoleScreen };
