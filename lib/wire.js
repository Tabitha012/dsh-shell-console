// <dshell> Local validators for the Remote wire schemas.
//
// The Remote faces need the same strict codec on both sides: the host loader
// wants { mode, typeSymbol, create }, and the client gateway wants to decode a
// result with it. schemastery is not resolvable from a local package and zod is
// not installed in the profile, so the four small shapes this plugin actually
// sends get a hand-written validator with the same contract:
//
//   create() -> (value) => value        parse and return, throw on mismatch
//
// Type-safety here is about catching a wire-format slip (a number arriving as a
// string, a missing field), not about rejecting extra keys: the host service
// and this file ship together, so the shape is not adversarial.

function fail(path, expected, got) {
  throw new Error(`remote schema: ${path} expected ${expected}, got ${typeof got}`);
}

function str(value, path) {
  if (typeof value !== "string") fail(path, "string", value);
  return value;
}

function num(value, path) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "number", value);
  return value;
}

function bool(value, path) {
  if (typeof value !== "boolean") fail(path, "boolean", value);
  return value;
}

function obj(value, path, shape) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, "object", value);
  const out = {};
  for (const [key, fn] of Object.entries(shape)) {
    if (value[key] === undefined || value[key] === null) continue;
    out[key] = fn(value[key], `${path}.${key}`);
  }
  return out;
}

function arr(value, path, fn) {
  if (!Array.isArray(value)) fail(path, "array", value);
  return value.map((item, i) => fn(item, `${path}[${i}]`));
}

const sessionShape = (value, path) =>
  obj(value, path, {
    id: str,
    backend: str,
    shell: str,
    title: str,
    alive: bool,
    hwnd: num,
  });

export function parseStatus(value) {
  return obj(value, "status", {
    plugin: str,
    version: str,
    helperPath: str,
    backend: str,
    backendReason: str,
    inputSession: (v, p) => (v === null ? null : num(v, p)),
    startedAt: str,
    sessions: (v, p) => arr(v, p, sessionShape),
  });
}

export function parseLogs(value) {
  return obj(value, "logs", {
    entries: (v, p) =>
      arr(v, p, (entry, path) =>
        obj(entry, path, {
          at: str,
          level: str,
          op: str,
          message: str,
        }),
      ),
  });
}

export function parseClear(value) {
  return obj(value, "clear", { ok: bool });
}

export function parseLogsInput(value) {
  return obj(value ?? {}, "logsInput", { lines: num });
}
