// Generic Level 1 fixture replay suite (§7.1–7.3, §7.6).
// Protocol-agnostic: reads all registered manifests from @hapsu/harness/protocols, attaches
// Worker adapters by protocol name, loads every Format 2 and legacy fixture (including
// *-contract/ and recorded-web/), runs Layer 1 invariants via `harness-runner.ts`, checks
// per-sender privacy marker presence, and emits the Level 1 coverage report.
import {
  buildLevel1Report,
  checkSenderPrivacyPresence,
  type FailureItem,
  type FixtureOutcome,
  type LoadedFixture,
  loadFixtureFile,
  type ProtocolHarness,
  type Sender,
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

describe("generic Level 1 fixture replay (H1a)", () => {
  const discovered = discoverCorpus([REPO_FIXTURE_FILES, WEB_FIXTURE_FILES], MANIFESTS);

  it("discovers every committed fixture file (including *-contract/ and recorded-web/)", () => {
    expect(discovered.length).toBeGreaterThanOrEqual(129);
  });

  it("replays every fixture through Layer 1 invariants and produces a PASS Level 1 report", async (ctx) => {
    const outcomes: FixtureOutcome[] = [];
    const privacyBySender = new Map<
      string,
      {
        protocol: string;
        sender: Sender;
        ingestCount: number;
        fixturesWithClientIp: number;
        fixturesWithUserAgent: number;
        fixturesWithUrlQuery: number;
      }
    >();

    for (const manifest of MANIFESTS) {
      for (const sender of manifest.senders) {
        privacyBySender.set(`${manifest.protocol}:${sender.id}`, {
          protocol: manifest.protocol,
          sender,
          ingestCount: 0,
          fixturesWithClientIp: 0,
          fixturesWithUserAgent: 0,
          fixturesWithUrlQuery: 0,
        });
      }
    }

    // Load every fixture first, validating `received_at`, then replay in chronological order so
    // fake clocks never move backwards across QuotaGate leases within a single Worker isolate.
    const loaded: { fixture: LoadedFixture; manifest: ProtocolHarness; ts: number }[] = [];
    for (const item of discovered) {
      const fixtures = await loadFixtureFile(
        item.relativePath,
        item.raw,
        item.manifest,
        item.sidecar,
      );
      for (const fixture of fixtures) {
        const ts = Date.parse(fixture.received_at);
        if (Number.isNaN(ts)) {
          throw new Error(`Invalid received_at on ${fixture.id}: "${fixture.received_at}"`);
        }
        loaded.push({ fixture, manifest: item.manifest, ts });
      }
    }
    loaded.sort((a, b) => a.ts - b.ts || a.fixture.id.localeCompare(b.fixture.id));

    for (const { fixture, manifest } of loaded) {
      const { outcome, privacyMarkers } = await runFixtureLayer1(fixture, manifest);
      outcomes.push(outcome);
      if (outcome.routeKind === "ingest" && outcome.adapted) {
        const stat = privacyBySender.get(`${fixture.protocol}:${fixture.sender.id}`);
        if (stat) {
          stat.ingestCount++;
          if (privacyMarkers.hasClientIp) stat.fixturesWithClientIp++;
          if (privacyMarkers.hasUa) stat.fixturesWithUserAgent++;
          if (privacyMarkers.hasUrlQuery) stat.fixturesWithUrlQuery++;
        }
      }
    }

    const privacyFailures: FailureItem[] = [];
    for (const stat of privacyBySender.values()) {
      privacyFailures.push(...checkSenderPrivacyPresence(stat));
    }

    const report = buildLevel1Report({
      manifests: MANIFESTS,
      outcomes,
      extraFailures: privacyFailures,
    });
    (ctx.task.meta as { harnessReport?: unknown }).harnessReport = report;

    const totalCovered = report.coverage.reduce((sum, c) => sum + c.total, 0);
    expect(totalCovered).toBe(outcomes.length);
    expect(totalCovered).toBeGreaterThan(300);

    for (const cov of report.coverage) {
      expect(cov.skipped, `${cov.protocol}/${cov.senderId} skipped`).toBe(0);
      expect(cov.total, `${cov.protocol}/${cov.senderId} has fixtures`).toBeGreaterThan(0);
    }

    expect(report.failures, JSON.stringify(report.failures, null, 2)).toEqual([]);
    expect(report.verdict).toBe("PASS");
  }, 30_000);
});
