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
import { discoverCorpus, MANIFESTS, runFixtureLayer1 } from "./harness-runner.ts";

declare global {
  interface ImportMeta {
    glob: Vite.ImportGlobFunction;
  }
}

const REPO_FIXTURE_FILES = import.meta.glob<unknown>("../../../fixtures/**/*.json", {
  eager: true,
  import: "default",
});
const WEB_FIXTURE_FILES = import.meta.glob<unknown>("./fixtures/recorded-web/*.json", {
  eager: true,
  import: "default",
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("manifest conformance and rendered batches (H1c)", () => {
  it("passes all 6 manifest conformance checks (§6.5) across the entire corpus", async () => {
    const discovered = discoverCorpus([REPO_FIXTURE_FILES, WEB_FIXTURE_FILES], MANIFESTS);
    const loaded: LoadedFixture[] = [];
    for (const item of discovered) {
      const fixtures = await loadFixtureFile(
        item.relativePath,
        item.raw,
        item.manifest,
        item.sidecar,
      );
      loaded.push(...fixtures);
    }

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

        const eventIds = senderCalls.map(
          (_, i) =>
            `019ac9e2-0000-7000-8000-${manifest.protocol.length}${sender.id.length}${String(i + 1).padStart(10, "0")}`,
        );
        const rendered = await render(senderCalls, {
          key,
          now,
          eventIds,
          senderId: sender.id,
        });
        const stub = findStubResponse(manifest.wire, rendered.method, rendered.path);
        if (!stub) throw new Error(`No stub response for rendered ${manifest.protocol} request`);

        const fixture: LoadedFixture = {
          format: 2,
          id: `rendered/${manifest.protocol}/${sender.id}`,
          protocol: manifest.protocol,
          scenario: "rendered-batch",
          seq: 1,
          origin: "constructed",
          upstream: "stub",
          wire: "original",
          legacy: false,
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
          expect: DEFAULT_EXPECT,
        };

        const { outcome, passA } = await runFixtureLayer1(fixture, manifest);
        expect(
          outcome.failures,
          `Rendered batch failed Layer 1 for ${manifest.protocol}/${sender.id}: ${JSON.stringify(outcome.failures, null, 2)}`,
        ).toEqual([]);

        // Verify alias edge direction matches the real SDK recordings (B6):
        // Segment alias: previousId → userId; PostHog $create_alias: properties.alias (user) → distinct_id (previousId).
        if (sender.class === "server" && sender.steps.includes("alias")) {
          const aliasEdge = passA?.identityEdges.find((e) => e.edge_type === "alias");
          expect(aliasEdge, `${manifest.protocol}/${sender.id} alias edge`).toBeDefined();
          if (manifest.protocol === "posthog") {
            expect(aliasEdge).toMatchObject({ from_id: "render-user-1", to_id: "render-anon-1" });
          } else {
            expect(aliasEdge).toMatchObject({ from_id: "render-anon-1", to_id: "render-user-1" });
          }
        }
      }
    }
  });
});
