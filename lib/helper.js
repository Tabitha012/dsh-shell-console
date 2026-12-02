// <dshell> Self-compiling Windows desktop helper.
//
// Why a JS builder instead of a prebuilt .exe:
//   The package is a local link, and shipping an opaque binary in a text repo
//   is hard to review. This module compiles src/dshell.cs with the .NET
//   Framework compiler that ships with Windows, caches the result under bin/,
//   and re-compiles only when the source is newer than the binary.
//
// Failure modes are surfaced, never swallowed: the caller gets the compiler's
// own stderr, which is exactly what the settings page's log viewer shows.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");
const sourcePath = join(packageRoot, "src", "dshell.cs");
const binDir = join(packageRoot, "bin");
export const helperPath = join(binDir, "dshell.exe");

/** The .NET Framework compiler that ships with every Windows install. */
function findCompiler() {
  const windir = process.env.WINDIR ?? "C:\\Windows";
  const candidates = [
    join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return null;
}

function isStale() {
  if (!existsSync(helperPath)) return true;
  try {
    return statSync(sourcePath).mtimeMs > statSync(helperPath).mtimeMs;
  } catch {
    return true;
  }
}

function run(executable, args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(executable, args, { windowsHide: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve({ status: -1, stdout, stderr: `${stderr}\n[killed after ${timeoutMs}ms]`.trim() });
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: String(error?.message ?? error) });
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: status ?? -1, stdout, stderr });
    });
  });
}

/**
 * Compile the helper when needed.
 * @returns {Promise<{ ok: true, path: string, compiled: boolean } | { ok: false, error: string, output: string }>}
 */
export async function ensureHelper({ force = false } = {}) {
  if (!force && !isStale()) return { ok: true, path: helperPath, compiled: false };

  const compiler = findCompiler();
  if (compiler === null) {
    return {
      ok: false,
      error:
        "no .NET Framework C# compiler found (expected csc.exe under %WINDIR%\\Microsoft.NET\\Framework64\\v4.0.30319)",
      output: "",
    };
  }

  mkdirSync(binDir, { recursive: true });

  // A helper process may still be running from a previous build and hold the
  // image; retry once after deleting it rather than failing the whole call.
  const attempt = async () => {
    const result = await run(
      compiler,
      [
        "/nologo",
        "/target:exe",
        "/platform:anycpu",
        "/optimize+",
        "/utf8output",
        `/out:${helperPath}`,
        sourcePath,
      ],
      { timeoutMs: 180000 },
    );
    return result;
  };

  let result = await attempt();
  if (result.status !== 0 && existsSync(helperPath)) {
    try {
      unlinkSync(helperPath);
    } catch {
      /* still locked: fall through and report the compiler output */
    }
    result = await attempt();
  }

  if (result.status !== 0) {
    return {
      ok: false,
      error: `csc.exe exited with code ${result.status}`,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
    };
  }
  return { ok: true, path: helperPath, compiled: true };
}

/**
 * Flatten a payload into `name=value` argv tokens.
 *
 * A single JSON argv looked tidier, but Windows quoting is applied per argv
 * string by whatever spawns us, and a quoted JSON blob arrives mangled often
 * enough that the helper saw an empty object. Plain `key=value` tokens survive
 * every shell and every spawn path.
 */
function toArgv(payload) {
  const argv = [];
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === "object") continue; // helper has no nested payloads
    argv.push(`${key}=${typeof value === "boolean" ? (value ? "true" : "false") : String(value)}`);
  }
  return argv;
}

/**
 * Run one helper command and parse its single JSON line.
 * @param {string} command - helper subcommand (info, move, click, ...).
 * @param {object} payload - command arguments, passed as argv tokens.
 * @returns {Promise<{ ok: boolean, value?: any, error?: { code: string, message: string }, raw: string, compiled: boolean }>}
 */
export async function runHelper(command, payload = {}, { timeoutMs = 60000, forceCompile = false } = {}) {
  const build = await ensureHelper({ force: forceCompile });
  if (!build.ok) {
    return {
      ok: false,
      error: { code: "helper-build-failed", message: `${build.error}\n${build.output}` },
      raw: build.output,
      compiled: false,
    };
  }

  const result = await run(helperPath, [command, ...toArgv(payload)], { timeoutMs });
  const trimmed = (result.stdout ?? "").trim();

  if (trimmed.length === 0) {
    const stderr = (result.stderr ?? "").trim();
    return {
      ok: false,
      error: {
        code: "helper-no-output",
        message: `dshell ${command} produced no output (exit ${result.status})${stderr ? `: ${stderr}` : ""}`,
      },
      raw: stderr,
      compiled: build.compiled,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed.split(/\r?\n/).pop());
  } catch {
    return {
      ok: false,
      error: {
        code: "helper-bad-output",
        message: `dshell ${command} returned non-JSON output: ${trimmed.slice(0, 400)}`,
      },
      raw: trimmed,
      compiled: build.compiled,
    };
  }

  const value = parsed?.ok === true ? parsed : undefined;
  return {
    ok: parsed?.ok === true,
    ...(value === undefined
      ? { error: parsed?.error ?? { code: "helper-error", message: trimmed.slice(0, 400) } }
      : { value }),
    raw: trimmed,
    compiled: build.compiled,
  };
}

export function listBinaries() {
  if (!existsSync(binDir)) return [];
  return readdirSync(binDir).filter((name) => name.endsWith(".exe"));
}

export default { ensureHelper, runHelper, helperPath, listBinaries };
