// <dshell> Scratch files for command execution.
//
// A command cannot be handed to cmd through a pipe: the bytes would be decoded
// with the console input code page and CJK would arrive as mojibake. The way
// around it is a file, so every cmd / PowerShell command writes a small script
// under %TEMP% and asks the shell to run it. Those files are throwaway, and a
// long session would otherwise leave thousands of them behind, so this module
// owns their directory and keeps the pile trimmed.

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Files kept before the oldest ones are dropped. */
const KEEP = 200;

/** The one directory command scripts live in. Created on demand. */
export function scriptsDir() {
  const dir = join(tmpdir(), "dsh-shell-console", "scripts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Drop the oldest scripts once the directory outgrows KEEP entries. */
export function pruneScripts() {
  const dir = scriptsDir();
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  if (names.length <= KEEP) return 0;
  const dated = names
    .map((name) => {
      try {
        return { name, at: statSync(join(dir, name)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.at - b.at);
  const excess = dated.slice(0, Math.max(0, dated.length - KEEP));
  for (const entry of excess) {
    try {
      rmSync(join(dir, entry.name), { force: true });
    } catch {
      /* a file still open by a running shell simply stays one round longer */
    }
  }
  return excess.length;
}

/**
 * Write one command script and return its path.
 * `body` is written as UTF-8 without a BOM: cmd treats a leading BOM as part of
 * the first command name, and PowerShell 5.1 needs a BOM only for .ps1 files
 * that contain non-ASCII literals — those callers prepend \uFEFF themselves.
 */
export function writeScriptFile(prefix, extension, body) {
  pruneScripts();
  const file = join(scriptsDir(), `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${extension}`);
  writeFileSync(file, body, "utf8");
  return file;
}
