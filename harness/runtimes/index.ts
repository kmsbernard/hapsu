import type { HarnessRegistry, Runtime } from "../core/index.ts";

export const pythonUvRuntime: Runtime = {
  id: "python-uv",
  kind: "sdk",
  automated: true,
  description: "Python SDK driver executed via `uv run --script` with PEP 723 version pin",
  registry: "pypi",
};

export const nodeRuntime: Runtime = {
  id: "node",
  kind: "sdk",
  automated: true,
  description: "Node.js SDK driver executed via Node against the local recorder proxy",
  registry: "npm",
};

export const webPlaywrightRuntime: Runtime = {
  id: "web-playwright",
  kind: "sdk",
  automated: true,
  description: "Browser SDK driver executed via Playwright against a local fixture page",
  registry: "npm",
};

export const rnExpoRuntime: Runtime = {
  id: "rn-expo",
  kind: "sdk",
  automated: false,
  description: "React Native SDK driver in the Expo recorder app (device, emulator, or simulator)",
  registry: "npm",
};

export const vendorWebhookRuntime: Runtime = {
  id: "vendor-webhook",
  kind: "vendor",
  automated: false,
  description: "Third-party service webhook triggered from a vendor dashboard or sandbox",
};

export const BUILTIN_RUNTIMES: readonly Runtime[] = [
  pythonUvRuntime,
  nodeRuntime,
  webPlaywrightRuntime,
  rnExpoRuntime,
  vendorWebhookRuntime,
];

export function registerBuiltinRuntimes(registry: HarnessRegistry): HarnessRegistry {
  for (const runtime of BUILTIN_RUNTIMES) {
    registry.registerRuntime(runtime);
  }
  return registry;
}
