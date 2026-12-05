// Generic Level 1 fixture replay suite (§7.1–7.4, §7.6).
// Protocol-agnostic: reads all registered manifests from @hapsu/harness/protocols, attaches
// Worker adapters by protocol name, loads every Format 2 and legacy fixture (including
// *-contract/ and recorded-web/), runs Layer 1 invariants + Layer 3 golden rows via
// `harness-runner.ts`, checks per-sender privacy marker presence, and emits the Level 1 report.
import {
  buildLevel1Report,
  type CallsFile,
  checkLayer2CallFacts,
  checkSenderPrivacyPresence,
  type FailureItem,
  type FixtureOutcome,
  type LoadedFixture,
  loadFixtureFile,
  type MultiRequestRowsFile,
  type ProtocolHarness,
  type RowsFile,
  type Sender,
  toSerializableRowsFile,
} from "@hapsu/harness/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Vite } from "vitest/node";
import {
  discoverCorpus,
  MANIFESTS,
  readHarnessTestConfig,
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
const WEB_FIXTURE_FILES = import.meta.glob<unknown>("./fixtures/recorded-web/*.json", {
  eager: true,
  import: "default",
});

function toRepoRelative(globPath: string): string {
  if (globPath.startsWith("../../../")) return globPath.slice("../../../".length);
  if (globPath.startsWith("./")) return `apps/ingest/test/${globPath.slice(2)}`;
  return globPath;
}

function buildGoldenRowsIndex(globMaps: readonly Record<string, unknown>[]): Map<string, RowsFile> {
  const index = new Map<string, RowsFile>();
  for (const map of globMaps) {
    for (const [globPath, raw] of Object.entries(map)) {
      const rel = toRepoRelative(globPath);
      if (!rel.endsWith(".rows.json")) continue;
      const baseId = rel.slice(0, -".rows.json".length);
      if (
        typeof raw === "object" &&
        raw !== null &&
        "requests" in raw &&
        typeof (raw as MultiRequestRowsFile).requests === "object"
      ) {
        for (const [seqKey, entry] of Object.entries((raw as MultiRequestRowsFile).requests)) {
          index.set(`${baseId}#${seqKey}`, entry);
        }
      } else {
        index.set(baseId, raw as RowsFile);
      }
    }
  }
  return index;
}

function buildCallsIndex(globMaps: readonly Record<string, unknown>[]): Map<string, CallsFile> {
  const index = new Map<string, CallsFile>();
  for (const map of globMaps) {
    for (const [globPath, raw] of Object.entries(map)) {
      const rel = toRepoRelative(globPath);
      if (!rel.endsWith(".calls.json")) continue;
      const scenarioKey = rel.slice(0, -".calls.json".length);
      index.set(scenarioKey, raw as CallsFile);
    }
  }
  return index;
}

function scenarioKeyForFixture(fixture: LoadedFixture): string {
  const filePart = fixture.id.split("#")[0] as string;
  const slash = filePart.lastIndexOf("/");
  const dir = slash === -1 ? "" : filePart.slice(0, slash);
  return dir ? `${dir}/${fixture.scenario}` : fixture.scenario;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("generic Level 1 fixture replay (H1a + H1b + H2a Layer 2)", () => {
  const discovered = discoverCorpus([REPO_FIXTURE_FILES, WEB_FIXTURE_FILES], MANIFESTS);
  const goldenIndex = buildGoldenRowsIndex([REPO_FIXTURE_FILES, WEB_FIXTURE_FILES]);
  const callsIndex = buildCallsIndex([REPO_FIXTURE_FILES, WEB_FIXTURE_FILES]);

  it("discovers every committed fixture file (including *-contract/ and recorded-web/)", () => {
    expect(discovered.length).toBeGreaterThanOrEqual(129);
  });

  it("replays every fixture through Layer 1 invariants and Layer 3 golden rows and produces a PASS Level 1 report", async (ctx) => {
    const cfg = readHarnessTestConfig();
    const isFiltered = Boolean(cfg.filterProtocol || cfg.filterSender || cfg.filterFixture);
    const checkGolden = !cfg.skipGolden;

    const outcomes: FixtureOutcome[] = [];
    const actualRowsDump: Record<
      string,
      {
        readonly protocol: string;
        readonly senderId: string;
        readonly rows: RowsFile;
      }
    > = {};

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
    const totalFixturesPerScenario = new Map<string, number>();
    const loaded: { fixture: LoadedFixture; manifest: ProtocolHarness; ts: number }[] = [];
    for (const item of discovered) {
      if (cfg.filterProtocol && item.manifest.protocol !== cfg.filterProtocol) continue;
      const fixtures = await loadFixtureFile(
        item.relativePath,
        item.raw,
        item.manifest,
        item.sidecar,
      );
      for (const fixture of fixtures) {
        if (cfg.filterSender && fixture.sender.id !== cfg.filterSender) continue;
        const sKey = scenarioKeyForFixture(fixture);
        totalFixturesPerScenario.set(sKey, (totalFixturesPerScenario.get(sKey) ?? 0) + 1);
        if (cfg.filterFixture && !fixture.id.includes(cfg.filterFixture)) continue;
        const ts = Date.parse(fixture.received_at);
        if (Number.isNaN(ts)) {
          throw new Error(`Invalid received_at on ${fixture.id}: "${fixture.received_at}"`);
        }
        loaded.push({ fixture, manifest: item.manifest, ts });
      }
    }
    loaded.sort((a, b) => a.ts - b.ts || a.fixture.id.localeCompare(b.fixture.id));

    const scenarioAccum = new Map<
      string,
      {
        protocol: string;
        sender: Sender;
        adapted: boolean;
        events: Record<string, unknown>[];
        identityEdges: Record<string, unknown>[];
        outcomeIndices: number[];
      }
    >();

    for (const { fixture, manifest } of loaded) {
      const goldenRows = goldenIndex.get(fixture.id);
      const { outcome, passA, decodedText, privacyMarkers } = await runFixtureLayer1(
        fixture,
        manifest,
        { goldenRows, checkGolden },
      );
      const outcomeIdx = outcomes.push(outcome) - 1;

      const sKey = scenarioKeyForFixture(fixture);
      const senderObj = manifest.senders.find((s) => s.id === fixture.sender.id);
      if (senderObj) {
        let acc = scenarioAccum.get(sKey);
        if (!acc) {
          acc = {
            protocol: manifest.protocol,
            sender: senderObj,
            adapted: outcome.adapted,
            events: [],
            identityEdges: [],
            outcomeIndices: [],
          };
          scenarioAccum.set(sKey, acc);
        }
        acc.outcomeIndices.push(outcomeIdx);
        if (passA) {
          acc.events.push(...passA.events);
          acc.identityEdges.push(...passA.identityEdges);
        }
      }

      if (cfg.filterFixture) {
        // Diagnostic output for `pnpm harness check --fixture F` (§4.1)
        console.log(
          JSON.stringify(
            {
              fixture: fixture.id,
              routeKind: outcome.routeKind,
              decodedBody: decodedText,
              events: passA?.events ?? [],
              identityEdges: passA?.identityEdges ?? [],
              rejected: passA?.rejected ?? {},
              discarded: passA?.discarded ?? {},
              failures: outcome.failures,
            },
            null,
            2,
          ),
        );
      }

      if (outcome.routeKind === "ingest" && outcome.adapted) {
        const stat = privacyBySender.get(`${fixture.protocol}:${fixture.sender.id}`);
        if (stat) {
          stat.ingestCount++;
          if (privacyMarkers.hasClientIp) stat.fixturesWithClientIp++;
          if (privacyMarkers.hasUa) stat.fixturesWithUserAgent++;
          if (privacyMarkers.hasUrlQuery) stat.fixturesWithUrlQuery++;
        }
        if (cfg.dumpActual && passA && outcome.failures.length === 0) {
          actualRowsDump[fixture.id] = {
            protocol: fixture.protocol,
            senderId: fixture.sender.id,
            rows: toSerializableRowsFile(passA.events, passA.identityEdges),
          };
        }
      }
    }

    // Layer 2 — Call facts (§7.2): verify every scenario that has a sibling `*.calls.json`.
    // In a `--fixture` filtered run, skip Layer 2 for scenarios that were only partially loaded (B1)
    // and surface the skip in `partialReason`; unfiltered runs always verify every scenario.
    const layer2Failures: FailureItem[] = [];
    const matchedCallKeys = new Set<string>();
    const unclaimedBySender: Record<string, number> = {};
    let skippedIncompleteLayer2 = 0;

    for (const [sKey, acc] of scenarioAccum.entries()) {
      const callsFile = callsIndex.get(sKey);
      if (!callsFile) continue;
      matchedCallKeys.add(sKey);
      const expectedCount = totalFixturesPerScenario.get(sKey) ?? acc.outcomeIndices.length;
      if (cfg.filterFixture && acc.outcomeIndices.length < expectedCount) {
        skippedIncompleteLayer2++;
        continue;
      }
      for (const idx of acc.outcomeIndices) {
        const prev = outcomes[idx];
        if (prev) outcomes[idx] = { ...prev, hasCallFacts: true };
      }
      if (!acc.adapted) continue;
      const l2 = checkLayer2CallFacts({
        scenarioId: sKey,
        protocol: acc.protocol,
        sender: acc.sender,
        calls: callsFile.calls,
        events: acc.events,
        identityEdges: acc.identityEdges,
      });
      layer2Failures.push(...l2.failures);
      const senderKey = `${acc.protocol}:${acc.sender.id}`;
      unclaimedBySender[senderKey] = (unclaimedBySender[senderKey] ?? 0) + l2.unclaimedRows;
    }

    const privacyFailures: FailureItem[] = [];
    const orphanFailures: FailureItem[] = [];
    if (!isFiltered) {
      for (const stat of privacyBySender.values()) {
        privacyFailures.push(...checkSenderPrivacyPresence(stat));
      }
      for (const callKey of callsIndex.keys()) {
        if (!matchedCallKeys.has(callKey)) {
          orphanFailures.push({
            fixtureId: `${callKey}.calls.json`,
            protocol: "*",
            senderId: "*",
            check: "call_fact",
            groupKey: "call_fact:orphan",
            detail: `Orphan calls.json with no matching scenario fixtures: ${callKey}.calls.json`,
          });
        }
      }
      if (checkGolden) {
        const matchedIds = new Set(outcomes.map((o) => o.fixture.id));
        for (const goldenId of goldenIndex.keys()) {
          if (!matchedIds.has(goldenId)) {
            orphanFailures.push({
              fixtureId: goldenId,
              protocol: "*",
              senderId: "*",
              check: "golden_rows",
              groupKey: "golden_rows:orphan",
              detail: `Orphan golden rows entry with no matching fixture: ${goldenId}`,
            });
          }
        }
      }
    }

    const partialReasons: string[] = [];
    if (cfg.skipGolden) partialReasons.push("skipGolden=1");
    if (cfg.filterProtocol) partialReasons.push(`protocol=${cfg.filterProtocol}`);
    if (cfg.filterSender) partialReasons.push(`sender=${cfg.filterSender}`);
    if (cfg.filterFixture) partialReasons.push(`fixture=${cfg.filterFixture}`);
    if (skippedIncompleteLayer2 > 0) {
      partialReasons.push(`layer2_skipped_incomplete_scenarios=${skippedIncompleteLayer2}`);
    }

    const report = buildLevel1Report({
      manifests: MANIFESTS,
      outcomes,
      extraFailures: [...layer2Failures, ...privacyFailures, ...orphanFailures],
      unclaimedBySender,
      partial: partialReasons.length > 0,
      partialReason: partialReasons.length > 0 ? partialReasons.join(", ") : undefined,
    });
    (ctx.task.meta as { harnessReport?: unknown }).harnessReport = report;
    if (cfg.dumpActual) {
      (ctx.task.meta as { harnessActualRows?: unknown }).harnessActualRows = actualRowsDump;
    }

    if (!isFiltered) {
      const totalCovered = report.coverage.reduce((sum, c) => sum + c.total, 0);
      expect(totalCovered).toBe(outcomes.length);
      expect(totalCovered).toBeGreaterThan(300);

      for (const cov of report.coverage) {
        expect(cov.skipped, `${cov.protocol}/${cov.senderId} skipped`).toBe(0);
        const manifest = MANIFESTS.find((m) => m.protocol === cov.protocol);
        const isDeclaredUncoveredSender = Boolean(
          manifest?.uncovered?.some((u) => u.kind === "sender" && u.target === cov.senderId),
        );
        if (!isDeclaredUncoveredSender) {
          expect(cov.total, `${cov.protocol}/${cov.senderId} has fixtures`).toBeGreaterThan(0);
        }
      }
    }

    expect(report.failures, JSON.stringify(report.failures, null, 2)).toEqual([]);
    expect(report.verdict).toBe("PASS");
  }, 30_000);
});
