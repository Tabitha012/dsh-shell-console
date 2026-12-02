// <dshell> Minimal schema builders standing in for @deepseek-ai/schemastery.
//
// The plugin Config only needs three things from schemastery: an object with
// declared fields, defaults, and `union([...consts])` for enum-like choices.
// Importing the real package would drag the whole host dependency graph into a
// linked profile plugin, so the surface is re-declared here in schemastery's own
// calling convention: call the builder with no argument to read the default,
// call it with a value to validate/coerce.
//
// [standard-schema-v1] Cordis resolves plugin config through the Standard Schema
// hook (`runtime.Config["~standard"].validate(config)`), NOT through `parse`.
// Every builder therefore has to expose a `~standard` getter, otherwise the host
// dies with "Cannot read properties of undefined (reading 'validate')".

/** Wrap a coercion function into the Standard Schema v1 contract. */
function standardFor(coerce) {
  return {
    version: 1,
    vendor: "dshell-mini",
    validate(value) {
      try {
        return { value: coerce(value) };
      } catch (error) {
        return { issues: [{ message: String(error?.message ?? error) }] };
      }
    },
  };
}

function withStandard(fn, coerce) {
  Object.defineProperty(fn, "~standard", {
    configurable: true,
    get: () => standardFor(coerce),
  });
  return fn;
}

/**
 * Give every builder the full chainable surface. `coerce(value)` turns raw input
 * into the resolved value; `fallback` is what the field resolves to when the
 * input is undefined (and what `.default(v)` overrides).
 */
function build(meta, coerce, fallback) {
  const fn = (input) => coerce(input === undefined ? fallback : input);
  fn.parse = fn;
  fn.defaultValue = () => fallback;
  fn.meta = { default: fallback };
  fn.description = (text) => {
    fn.meta.description = text;
    return fn;
  };
  fn.volatile = () => {
    fn.meta.volatile = true;
    return fn;
  };
  fn.required = () => {
    fn.meta.required = true;
    return fn;
  };
  fn.default = (value) => build({ ...meta, default: value }, coerce, value);
  fn.toJSON = () => meta.type;
  fn.toString = () => meta.type;
  return withStandard(fn, coerce);
}

const identity = (value) => value;

export const z = {
  object(shape) {
    const fields = shape ?? {};
    const coerce = (input) => {
      const source = input ?? {};
      const out = {};
      for (const [key, field] of Object.entries(fields)) {
        const raw = source[key];
        out[key] = raw === undefined ? field.defaultValue() : field.parse(raw);
      }
      return out;
    };
    const fn = build({ type: "object" }, coerce, undefined);
    fn.fields = fields;
    fn.defaultValue = () => coerce(undefined);
    fn.meta = { default: undefined };
    return fn;
  },

  string: () => build({ type: "string" }, (value) => String(value), undefined),
  number: () => build({ type: "number" }, (value) => Number(value), undefined),
  boolean: () => build({ type: "boolean" }, (value) => Boolean(value), undefined),
  const: (value) => build({ type: "const", value }, identity, value),

  union(members) {
    const allowed = members.map((m) => (typeof m === "function" ? m.defaultValue() : m));
    const coerce = (value) => {
      if (allowed.length && !allowed.includes(value)) {
        // Unknown values fall back to the first member rather than throwing: a
        // stale saved config must never stop the plugin from activating.
        return allowed[0];
      }
      return value;
    };
    const fn = build({ type: "union", list: allowed }, coerce, allowed[0]);
    fn.list = allowed;
    return fn;
  },
};

export default { z };
