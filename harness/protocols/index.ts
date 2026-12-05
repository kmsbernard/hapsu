import type { HarnessRegistry, ProtocolHarness } from "../core/index.ts";
import { mixpanelManifest } from "./mixpanel/index.ts";
import { posthogManifest } from "./posthog/index.ts";
import { revenuecatManifest } from "./revenuecat/index.ts";
import { segmentManifest } from "./segment/index.ts";

export { mixpanelManifest } from "./mixpanel/index.ts";
export { posthogManifest } from "./posthog/index.ts";
export { revenuecatManifest } from "./revenuecat/index.ts";
export { segmentManifest } from "./segment/index.ts";

export const BUILTIN_PROTOCOLS: readonly ProtocolHarness[] = [
  segmentManifest,
  posthogManifest,
  mixpanelManifest,
  revenuecatManifest,
];

export function registerBuiltinProtocols(registry: HarnessRegistry): HarnessRegistry {
  for (const manifest of BUILTIN_PROTOCOLS) {
    registry.registerProtocol(manifest);
  }
  return registry;
}
