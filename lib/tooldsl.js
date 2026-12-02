// <dshell> Local defineTool, mirroring @deepseek-ai/dsh-tools.
//
// Why not import the real one: that package does not live in the profile's
// node_modules. The host resolves it from its own install root, and when that
// resolution fails the failure happens at module top level, before any of this
// plugin's try/catch can run - the symptom is "every tool from this plugin is
// missing" with no error attached to the plugin itself. The sibling plugin in
// this same local-packages directory hit exactly that and solved it the same
// way; the parameter map here is small enough that re-implementing it costs
// less than depending on a resolver this code cannot control.
//
// Behaviour kept identical on purpose:
//   * `required: true` is a mark on the property, lifted into the parent's
//     required array and removed from the property node, because the host
//     validates the property node against a closed set of keys.
//   * output schemas are author-facing specs too, so `required: true` on a
//     property is lifted the same way.
//   * unknown keys throw at load time rather than producing a schema that
//     silently drops a constraint.

const ALLOWED_SPEC_KEYS = new Set(["type", "description", "required", "enum", "items"]);
const ALLOWED_OUTPUT_KEYS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "description",
]);

function schemaError(message) {
  throw new Error(`defineTool: ${message}`);
}

function specToSchema(spec, path) {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    schemaError(`${path} must be an object, got ${JSON.stringify(spec)}`);
  }
  for (const key of Object.keys(spec)) {
    if (!ALLOWED_SPEC_KEYS.has(key)) {
      schemaError(`${path} has unsupported property "${key}"; supported: ${[...ALLOWED_SPEC_KEYS].join(", ")}`);
    }
  }
  if (typeof spec.type !== "string") schemaError(`${path} is missing type`);

  const out = { type: spec.type };
  if (spec.description !== undefined) out.description = String(spec.description);
  if (spec.enum !== undefined) {
    if (!Array.isArray(spec.enum)) schemaError(`${path}.enum must be an array`);
    out.enum = spec.enum.slice();
  }
  if (spec.items !== undefined) {
    if (spec.type !== "array") schemaError(`${path}.items only means something when type is "array"`);
    out.items = specToSchema(spec.items, `${path}.items`);
  }
  if (spec.type === "array" && spec.items === undefined) {
    schemaError(`${path} is an array with no items - element type would be unconstrained`);
  }
  return out;
}

function compileParameters(parameters, toolName) {
  const where = `${toolName}.parameters`;
  if (parameters === undefined || parameters === null) return { type: "object", properties: {} };
  if (typeof parameters !== "object" || Array.isArray(parameters)) {
    schemaError(`${where} must be an object`);
  }

  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(parameters)) {
    properties[name] = specToSchema(spec, `${where}.${name}`);
    if (spec && spec.required === true) required.push(name);
  }

  const schema = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  return schema;
}

function normalizeOutputSchema(schema, toolName) {
  const where = `${toolName}.output.schema`;

  function walk(node, path) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      schemaError(`${path} must be an object`);
    }
    for (const key of Object.keys(node)) {
      if (!ALLOWED_OUTPUT_KEYS.has(key)) {
        schemaError(`${path} has unsupported key "${key}"; supported: ${[...ALLOWED_OUTPUT_KEYS].join(", ")}`);
      }
    }
    if (typeof node.type !== "string") schemaError(`${path} is missing type`);

    const out = { type: node.type };
    for (const key of Object.keys(node)) {
      if (key !== "type" && key !== "properties" && key !== "required" && key !== "items") out[key] = node[key];
    }

    if (node.type === "object") {
      const props = {};
      const lifted = [];
      for (const [name, sub] of Object.entries(node.properties ?? {})) {
        props[name] = walk(sub, `${path}.properties.${name}`);
        if (sub && sub.required === true) lifted.push(name);
      }
      if (Object.keys(props).length > 0 && node.additionalProperties === undefined) {
        // The host requires an explicit additionalProperties on object nodes.
        out.additionalProperties = true;
      }
      out.properties = props;

      const explicit = Array.isArray(node.required) ? node.required : [];
      if (node.required !== undefined && !Array.isArray(node.required)) {
        schemaError(`${path}.required must be an array`);
      }
      for (const name of explicit) {
        if (typeof name !== "string") schemaError(`${path}.required may only contain strings`);
        if (!Object.hasOwn(props, name)) schemaError(`${path}.required names "${name}" which is not a property`);
      }
      const merged = [...new Set([...lifted, ...explicit])];
      if (merged.length > 0) out.required = merged;
    }

    if (node.type === "array" && node.items !== undefined) out.items = walk(node.items, `${path}.items`);

    return out;
  }

  return walk(schema, where);
}

function validateArgs(schema, args) {
  const violations = [];
  if (args === null || typeof args !== "object" || Array.isArray(args)) return ["args must be an object"];
  for (const name of schema.required ?? []) {
    if (args[name] === undefined || args[name] === null) violations.push(`missing required argument "${name}"`);
  }
  for (const [name, spec] of Object.entries(schema.properties ?? {})) {
    const value = args[name];
    if (value === undefined || value === null) continue;
    const type = spec.type;
    const ok =
      type === "string"
        ? typeof value === "string"
        : type === "integer"
          ? Number.isInteger(value)
          : type === "number"
            ? typeof value === "number" && Number.isFinite(value)
            : type === "boolean"
              ? typeof value === "boolean"
              : type === "array"
                ? Array.isArray(value)
                : type === "object"
                  ? typeof value === "object" && !Array.isArray(value)
                  : true;
    if (!ok) violations.push(`argument "${name}" should be ${type}`);
    if (spec.enum && !spec.enum.includes(value)) {
      violations.push(`argument "${name}" must be one of ${spec.enum.map((x) => JSON.stringify(x)).join(" / ")}`);
    }
  }
  return violations;
}

export function defineTool(options) {
  const name = options?.name;
  if (typeof name !== "string" || name === "") schemaError("missing name");
  if (typeof options.description !== "string") schemaError(`${name}: missing description`);
  if (!options.output || typeof options.output.render !== "function") {
    schemaError(`${name}: output.render must be a function`);
  }
  if (typeof options.execute !== "function") schemaError(`${name}: execute must be a function`);

  const outputSchema = normalizeOutputSchema(options.output.schema, name);
  const parameters = compileParameters(options.parameters, name);
  const userExecute = options.execute;

  return {
    name,
    description: options.description,
    parameters,
    output: { schema: outputSchema, render: (args, value) => options.output.render(args, value) },
    async execute(args, exec) {
      const violations = validateArgs(parameters, args);
      if (violations.length > 0) {
        const error = new Error(`tool ${name}: invalid arguments: ${violations.join("; ")}`);
        error.name = "ToolArgsError";
        throw error;
      }
      return userExecute(args, exec);
    },
  };
}

export default defineTool;
