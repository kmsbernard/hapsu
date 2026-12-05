import type { HarnessRegistry, ServiceHarness } from "../core/index.ts";
import { createMixpanelOracle } from "./mixpanel/probes.ts";
import {
  type RefreshSampleResult,
  refreshMixpanelSampleInventory,
} from "./mixpanel/sample-inventory.ts";
import { createPostHogOracle } from "./posthog/probes.ts";

/**
 * Uniform service modules (§1, §6.2).
 * Every service has the same two members (`oracle` and `import`); anything not yet built or
 * awaiting a human decision is an explicit `NotAvailable` with state and reason.
 */
export const segmentService: ServiceHarness = {
  service: "segment",
  protocol: "segment",
  oracle: {
    state: "unverified",
    reason:
      "Segment free plan has no Export API (H0); awaits human decision on read-back receiver for H13",
  },
  import: {
    state: "no tool",
    reason: "`hapsu import segment` is a planned product feature not built yet",
  },
};

export const posthogService: ServiceHarness = {
  service: "posthog",
  protocol: "posthog",
  oracle: createPostHogOracle(),
  import: {
    state: "unverified",
    reason:
      "PostHog ImportSpec & Check B/C built in H6a (Day 1 seeded 2026-12-05, readable 2026-12-08 UTC)",
  },
};

export const mixpanelService: ServiceHarness = {
  service: "mixpanel",
  protocol: "mixpanel",
  oracle: createMixpanelOracle(),
  import: {
    state: "no tool",
    reason: "`hapsu import mixpanel` is a planned product feature not built yet",
  },
};

export const revenuecatService: ServiceHarness = {
  service: "revenuecat",
  protocol: "revenuecat",
  oracle: {
    state: "n/a",
    reason: "The vendor is the sender, so ingest level 2 already is the real service",
  },
  import: {
    state: "n/a",
    reason: "A webhook source's own history is a non-goal (brief §5)",
  },
};

export const BUILTIN_SERVICES: readonly ServiceHarness[] = [
  segmentService,
  posthogService,
  mixpanelService,
  revenuecatService,
];

export type SampleInventoryRefresher = (options?: {
  readonly fromDate?: string | undefined;
  readonly toDate?: string | undefined;
  readonly limit?: number | undefined;
  readonly keepRaw?: boolean | undefined;
}) => Promise<RefreshSampleResult>;

export const SAMPLE_INVENTORY_REFRESHERS: Readonly<Record<string, SampleInventoryRefresher>> = {
  mixpanel: refreshMixpanelSampleInventory,
};

export function registerBuiltinServices(registry: HarnessRegistry): HarnessRegistry {
  for (const service of BUILTIN_SERVICES) {
    registry.registerService(service);
  }
  return registry;
}
