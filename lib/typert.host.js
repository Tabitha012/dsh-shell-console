// <dshell> Host face of the Remote contract.
//
// The typert loader imports this module during activation, validates it, and
// registers every invocation so the gateway can resolve shellControl/status,
// shellControl/logs and shellControl/clearLogs from the settings panel.
//
// Kept dependency-free on purpose: this file is loaded inside the host's module
// graph while the plugin activates, so anything it imports must resolve. See
// ./tooldsl.js for the same reasoning about @deepseek-ai/dsh-tools.

import { PACKAGE, descriptors } from "./typert.shared.js";

export const TYPERT = {
  package: PACKAGE,
  face: "host",
  schemas: [],
  invocations: descriptors().map((descriptor) => ({
    id: descriptor.id,
    service: descriptor.service,
    namespace: descriptor.namespace,
    method: descriptor.method,
    invocation: descriptor.invocation,
    parameters: descriptor.parameters,
    result: descriptor.result,
  })),
  model: {
    services: [],
    events: [],
    objects: [],
  },
};

export default TYPERT;
