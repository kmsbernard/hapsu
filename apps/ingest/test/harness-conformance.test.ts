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

  it("replays a rendered batch for every manifest with `render` through Layer 1 invariants", async () => {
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
        kind: "screen",
        name: "Checkout",
        user: "render-user-1",
      },
      {
        marker: "render-test#4",
        kind: "group",
        user: "render-user-1",
        groupType: "company",
        groupId: "acme",
        traits: { name: "Acme" },
      },
      {
        marker: "render-test#5",
        kind: "alias",
        user: "render-user-1",
        previousId: "render-anon-1",
      },
    ];

    for (const manifest of MANIFESTS) {
      if (!manifest.wire.render || !manifest.adapter) continue;
      const serverSender =
        manifest.senders.find((s) => s.class === "server") ?? manifest.senders[0];
      if (!serverSender) throw new Error(`No sender on ${manifest.protocol}`);
      const key =
        manifest.wire.fakeKeys[serverSender.id] ?? Object.values(manifest.wire.fakeKeys)[0];
      if (!key) throw new Error(`No fake key for ${manifest.protocol}/${serverSender.id}`);

      const eventIds = calls.map(
        (_, i) =>
          `019ac9e2-0000-7000-8000-${manifest.protocol.length}${String(i + 1).padStart(11, "0")}`,
      );
      const rendered = await manifest.wire.render(calls, {
        key,
        now,
        eventIds,
        senderId: serverSender.id,
      });
      const stub = findStubResponse(manifest.wire, rendered.method, rendered.path);
      if (!stub) throw new Error(`No stub response for rendered ${manifest.protocol} request`);

      const fixture: LoadedFixture = {
        format: 2,
        id: `rendered/${manifest.protocol}/${serverSender.id}`,
        protocol: manifest.protocol,
        scenario: "rendered-batch",
        seq: 1,
        origin: "constructed",
        upstream: "stub",
        wire: "original",
        legacy: false,
        sender: {
          id: serverSender.id,
          ...(serverSender.package !== undefined ? { package: serverSender.package } : {}),
          version: serverSender.version,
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

      const { outcome } = await runFixtureLayer1(fixture, manifest);
      expect(
        outcome.failures,
        `Rendered batch failed Layer 1 for ${manifest.protocol}: ${JSON.stringify(outcome.failures, null, 2)}`,
      ).toEqual([]);
    }
  });
});
