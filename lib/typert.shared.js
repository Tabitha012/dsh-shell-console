// <dshell> Remote contract shared by the host manifest and the client half.
//
// Shape rules enforced by @deepseek-ai/dsh-typert-loader:
//   * package must equal this package's own name;
//   * face must be "host";
//   * every codec needs mode: "strict", a typeSymbol string, and create();
//   * parameter wires must be unique within one invocation.
// The client gateway enforces the same "strict" test on the descriptors it
// mounts, so both sides read their descriptors from here - one source of truth,
// no chance of the two faces drifting apart.

import { parseStatus, parseLogs, parseClear, parseLogsInput } from "./wire.js";

export const PACKAGE = "dsh-shell-console";

export const codec = {
  statusResult: {
    mode: "strict",
    typeSymbol: "dsh-shell-console#shellControl/status:result",
    create: () => parseStatus,
  },
  logsInput: {
    mode: "strict",
    typeSymbol: "dsh-shell-console#shellControl/logs:input",
    create: () => parseLogsInput,
  },
  logsResult: {
    mode: "strict",
    typeSymbol: "dsh-shell-console#shellControl/logs:result",
    create: () => parseLogs,
  },
  clearResult: {
    mode: "strict",
    typeSymbol: "dsh-shell-console#shellControl/clearLogs:result",
    create: () => parseClear,
  },
};

export function descriptors() {
  return [
    {
      id: `${PACKAGE}#shellControl/status`,
      service: "shellControl",
      namespace: "shellControl",
      method: "status",
      invocation: { kind: "direct" },
      parameters: [],
      result: codec.statusResult,
    },
    {
      id: `${PACKAGE}#shellControl/logs`,
      service: "shellControl",
      namespace: "shellControl",
      method: "logs",
      invocation: { kind: "direct" },
      parameters: [{ name: "input", wire: "input", source: "json", codec: codec.logsInput }],
      result: codec.logsResult,
    },
    {
      id: `${PACKAGE}#shellControl/clearLogs`,
      service: "shellControl",
      namespace: "shellControl",
      method: "clearLogs",
      invocation: { kind: "direct" },
      parameters: [],
      result: codec.clearResult,
    },
  ];
}

export default { PACKAGE, codec, descriptors };
