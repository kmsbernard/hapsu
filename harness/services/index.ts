import type { HarnessRegistry, ServiceHarness } from "../core/index.ts";

/**
 * Uniform service modules (§1, §6.2).
 * Every service has the same two members (`oracle` and `import`); anything not yet built or
 * awaiting H0 is an explicit `NotAvailable` with state and reason.
 */
export const segmentService: ServiceHarness = {
  service: "segment",
  protocol: "segment",
  oracle: {
    state: "unverified",
    reason:
      "Awaiting H0 probe to determine how to read back what a Segment source kept (built in H13)",
  },
  import: {
    state: "no tool",
    reason: "`hapsu import segment` is a planned product feature not built yet",
  },
};

export const posthogService: ServiceHarness = {
  service: "posthog",
  protocol: "posthog",
  oracle: {
    state: "unverified",
    reason: "Awaiting H0 vendor probe (built in H6b)",
  },
  import: {
    state: "unverified",
    reason: "Awaiting H0 free-plan File Download Batch Export verification (built in H6a/H9)",
  },
};

export const mixpanelService: ServiceHarness = {
  service: "mixpanel",
  protocol: "mixpanel",
  oracle: {
    state: "unverified",
    reason: "Awaiting H0 free-plan Raw Event Export verification (built in H5)",
  },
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

export function registerBuiltinServices(registry: HarnessRegistry): HarnessRegistry {
  for (const service of BUILTIN_SERVICES) {
    registry.registerService(service);
  }
  return registry;
}
