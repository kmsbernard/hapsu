// Manifest conformance (§6.5) and rendered-batch Layer 1 verification (H1c).
import {
  bytesToBase64,
  bytesToUtf8,
  type Call,
  checkManifestConformance,
  DEFAULT_EXPECT,
  findStubResponse,
  type LoadedFixture,
  loadFixtureFile,
} from "@hapsu/harness/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Vite } from "vitest/node";
import {
  discoverCorpus,
  isExplicitlyPendingUnadaptedFixture,
  MANIFESTS,
  runFixtureLayer1,
} from "./harness-runner.ts";

declare global {
  interface ImportMeta {
    glob: Vite.ImportGlobFunction;
  }
}

const REPO_FIXTURE_FILES = import.meta.glob<unknown>("../../../fixtures/**/*.json", {
  eager: true,
  import: "default",
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("manifest conformance and rendered batches (H1c)", () => {
  it("passes all 6 manifest conformance checks (§6.5) across the entire corpus", async () => {
    const discovered = discoverCorpus([REPO_FIXTURE_FILES], MANIFESTS);
    const loaded: LoadedFixture[] = discovered.map((item) =>
      loadFixtureFile(item.relativePath, item.raw, item.manifest),
    );

    const failures = await checkManifestConformance(MANIFESTS, loaded);
    expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
  });

  it("replays rendered batches for every adapted manifest and sender (server + client) through Layer 1", async () => {
    const now = new Date("2026-12-05T12:00:00.000Z");
    const calls: Call[] = [
      {
        marker: "render-test#1",
        kind: "track",
        name: "Order Completed",
        user: "render-user-1",
        properties: { amount: 42 },
      },
      {
        marker: "render-test#2",
        kind: "identify",
        user: "render-user-1",
        anonymousId: "render-anon-1",
        traits: { plan: "pro" },
        edge: true,
      },
      {
        marker: "render-test#3",
        kind: "page",
        name: "Checkout",
        user: "render-user-1",
        properties: { url: "https://example.test/checkout?extra=keep#frag" },
      },
      {
        marker: "render-test#4",
        kind: "screen",
        name: "Home",
        user: "render-user-1",
      },
      {
        marker: "render-test#5",
        kind: "group",
        user: "render-user-1",
        groupType: "company",
        groupId: "acme",
        traits: { name: "Acme" },
      },
      {
        marker: "render-test#6",
        kind: "alias",
        user: "render-user-1",
        previousId: "render-anon-1",
      },
    ];

    for (const manifest of MANIFESTS) {
      if (!manifest.adapter) continue;
      const render = manifest.wire.render;
      if (!render) throw new Error(`${manifest.protocol} must define wire.render`);

      for (const sender of manifest.senders) {
        const senderCalls = calls.filter((c) => sender.steps.includes(c.kind));
        const key = manifest.wire.fakeKeys[sender.id] ?? Object.values(manifest.wire.fakeKeys)[0];
        if (!key) throw new Error(`No fake key for ${manifest.protocol}/${sender.id}`);

        // Mixpanel routes `/track`, `/engage` (`set_profile`), and `/groups` (`group`) separately.
        const callBatches: Call[][] =
          manifest.protocol === "mixpanel"
            ? [
                senderCalls.filter((c) => c.kind !== "group" && c.kind !== "set_profile"),
                senderCalls.filter((c) => c.kind === "group"),
                senderCalls.filter((c) => c.kind === "set_profile"),
              ].filter((batch) => batch.length > 0)
            : [senderCalls];

        for (let batchIdx = 0; batchIdx < callBatches.length; batchIdx++) {
          const batchCalls = callBatches[batchIdx] as Call[];
          const eventIds = batchCalls.map(
            (_, i) =>
              `019ac9e2-0000-7000-8000-${manifest.protocol.length}${sender.id.length}${String(batchIdx * 10 + i + 1).padStart(10, "0")}`,
          );
          const rendered = await render(batchCalls, {
            key,
            now,
            eventIds,
            senderId: sender.id,
          });
          const stub = findStubResponse(manifest.wire, rendered.method, rendered.path);
          if (!stub) throw new Error(`No stub response for rendered ${manifest.protocol} request`);
          const defaults = manifest.wire.defaultExpect?.(rendered);

          const fixture: LoadedFixture = {
            format: 2,
            id: `rendered/${manifest.protocol}/${sender.id}/${batchIdx}`,
            protocol: manifest.protocol,
            scenario: "rendered-batch",
            seq: batchIdx + 1,
            origin: "constructed",
            upstream: "stub",
            wire: "original",
            sender: {
              id: sender.id,
              ...(sender.package !== undefined ? { package: sender.package } : {}),
              version: sender.version,
            },
            received_at: now.toISOString(),
            client_ip: "192.0.2.10",
            request: {
              method: rendered.method,
              path: rendered.path,
              query: rendered.query,
              headers: rendered.headers,
              body_base64: rendered.body ? bytesToBase64(rendered.body) : "",
              body_text: rendered.body ? bytesToUtf8(rendered.body) : null,
            },
            response: stub,
            expect: { ...DEFAULT_EXPECT, ...defaults },
          };

          const { outcome, passA } = await runFixtureLayer1(fixture, manifest);
          expect(
            outcome.failures,
            `Rendered batch failed Layer 1 for ${manifest.protocol}/${sender.id}: ${JSON.stringify(outcome.failures, null, 2)}`,
          ).toEqual([]);

          // Verify alias edge direction matches the real SDK recordings (B6):
          // - Segment alias: previousId → userId
          // - PostHog Python (7.x & 8.x) $create_alias: properties.alias (user) → distinct_id (previousId)
          // - PostHog Node 6.x $create_alias: properties.alias (previousId) → distinct_id (user)
          // - Mixpanel $create_alias: distinct_id (existing ID) → properties.alias (new name)
          if (
            outcome.adapted &&
            sender.class === "server" &&
            batchCalls.some((c) => c.kind === "alias")
          ) {
            const aliasEdge = passA?.identityEdges.find((e) => e.edge_type === "alias");
            expect(aliasEdge, `${manifest.protocol}/${sender.id} alias edge`).toBeDefined();
            if (manifest.protocol === "posthog" && sender.id !== "node-v1") {
              expect(aliasEdge).toMatchObject({ from_id: "render-user-1", to_id: "render-anon-1" });
            } else {
              expect(aliasEdge).toMatchObject({ from_id: "render-anon-1", to_id: "render-user-1" });
            }
          }
        }
      }
    }
  });

  it("refuses to downgrade a removed legacy adapter route to wire-only checks (regression guard)", async () => {
    const posthog = MANIFESTS.find((m) => m.protocol === "posthog");
    if (!posthog?.adapter) throw new Error("expected adapted posthog manifest");

    // Simulate accidentally deleting POST /batch/ from posthogAdapter.ingestRoutes.
    const strippedManifest = {
      ...posthog,
      adapter: {
        ...posthog.adapter,
        ingestRoutes: posthog.adapter.ingestRoutes.filter(
          (r) => r.path !== "/batch/" && r.path !== "/batch",
        ),
      },
    };
    expect(isExplicitlyPendingUnadaptedFixture(strippedManifest, "python", "POST", "/batch/")).toBe(
      false,
    );
    // Capture v1 routes are adapted now (#64), so neither v1 nor legacy senders are exempted.
    expect(
      isExplicitlyPendingUnadaptedFixture(posthog, "python-v1", "POST", "/i/v1/analytics/events"),
    ).toBe(false);
    expect(
      isExplicitlyPendingUnadaptedFixture(posthog, "python", "POST", "/i/v1/analytics/events"),
    ).toBe(false);

    // An unrouted legacy path that returns 404 from the Worker MUST fail Layer 1, never downgrade.
    const key = posthog.wire.fakeKeys.python ?? "";
    const bodyText = JSON.stringify({
      api_key: key,
      batch: [
        {
          event: "order_completed",
          distinct_id: "u1",
          uuid: "019ac9e2-0000-7000-8000-000000000077",
          timestamp: "2026-12-05T12:00:00.000Z",
          properties: { $lib: "posthog-python", $lib_version: "7.91.4" },
        },
      ],
    });
    const removedRouteFixture: LoadedFixture = {
      format: 2,
      id: "regression/posthog/removed-legacy-route",
      protocol: "posthog",
      scenario: "removed-route",
      seq: 1,
      origin: "recorded",
      upstream: "worker",
      wire: "original",
      sender: { id: "python", package: "posthog", version: "7.91.4" },
      received_at: "2026-12-05T12:00:00.000Z",
      client_ip: "192.0.2.10",
      request: {
        method: "POST",
        path: "/batch-removed/",
        query: "",
        headers: { "content-type": "application/json" },
        body_base64: bytesToBase64(new TextEncoder().encode(bodyText)),
        body_text: bodyText,
      },
      response: { status: 200, body: { status: 1 } },
      expect: DEFAULT_EXPECT,
    };
    // Even if the manifest classified /batch-removed/ as ingest while the Worker lacks the route,
    // replay must stay adapted and fail loudly on 404.
    const classifiedRemoved = {
      ...strippedManifest,
      wire: {
        ...strippedManifest.wire,
        classify: (req: Parameters<typeof strippedManifest.wire.classify>[0]) =>
          req.path === "/batch-removed/"
            ? ({ kind: "ingest" } as const)
            : strippedManifest.wire.classify(req),
      },
    };
    await expect(runFixtureLayer1(removedRouteFixture, classifiedRemoved)).rejects.toThrow(
      /emitted no ingest\.request log line/,
    );
  });
});
