// <dshell> Settings-facing Remote service.
//
// Read-only view of the plugin for the settings panel: whether the desktop can
// actually be driven, which backend was chosen and why, the live session list,
// and the plugin's own error log. It never drives the desktop - actions belong
// to the tools, which carry the assistant's intent.
//
// Two things learned the hard way, both reflected below:
//   * @Remote is a decorator, and this runtime's module loader does not enable
//     decorator syntax for plugin files. The decorator's whole effect is a
//     non-enumerable marker property on the prototype, so that is written by
//     hand instead of changing the file to a decorator dialect nobody else uses.
//   * Cordis services are ordinary classes; constructing one with a key binds
//     it. The remote marker is what lets the gateway see the methods.

import { describePlugin, readLogTail, clearPluginLog } from "./service.js";

export const REMOTE_MARKER = "@deepseek-ai/dsh-typert-protocol/remote-methods";

class ShellControlService {
  constructor(ctx, key) {
    this.ctx = ctx;
    this.name = key ?? "shellControl";
  }

  /** Whether the desktop is drivable right now, and the live sessions. */
  async status() {
    return describePlugin();
  }

  /** Recent plugin log entries, newest last. */
  async logs(input) {
    const lines = Number(input?.lines ?? 200);
    return { entries: readLogTail(Number.isFinite(lines) ? lines : 200) };
  }

  /** Empty the log file. */
  async clearLogs() {
    return clearPluginLog();
  }
}

/** Write the marker the @Remote decorator would have written. */
function declareRemote(instance, methodNames) {
  Object.defineProperty(Object.getPrototypeOf(instance), REMOTE_MARKER, {
    value: { version: 1, methods: methodNames.map((method) => ({ method, invocation: { kind: "direct" } })) },
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

/** Mount the service on a context that already carries `typert`. */
export function applyRemote(ctx) {
  const service = new ShellControlService(ctx, "shellControl");
  declareRemote(service, ["status", "logs", "clearLogs"]);
  return service;
}

export { ShellControlService };
