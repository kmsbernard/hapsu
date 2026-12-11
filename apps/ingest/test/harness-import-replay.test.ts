// Generic Import Level 1 (Check C) replay suite (§9.3, H6a).
// Protocol-agnostic: discovers `fixtures/*/export/*/*.jsonl` + `*.seed.json`, looks up each
// service's `ImportSpec` from `@hapsu/harness/import-specs`, runs `runCheckC` (stored normalization,
// schema validation, `checkTimes`, marker check, exact event_id set, Layer 2 call facts), and
// replays the exact same seed slice through the live Miniflare Worker (`SELF.fetch`) to verify
// live-vs-import parity!
import { SELF } from "cloudflare:test";
import type { RawRequest } from "@hapsu/harness/core";
import {
  type CheckableImportSpec,
  type LiveReplayResult,
  runCheckC,
  runProfileSnapshotCheck,
} from "@hapsu/harness/import";
import { PURE_IMPORT_SPECS } from "@hapsu/harness/import-specs";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Vite } from "vitest/node";
import { observedEdgeCache } from "../src/pipeline/edges.ts";
import { clearIsolateQuotaGate } from "../src/quota/gate.ts";
import { quarantineSampler } from "../src/shell/quarantine.ts";
import { readHarnessTestConfig } from "./harness-runner.ts";
import { fakeStreams, ORIGIN } from "./shell/helpers.ts";

declare global {
  interface ImportMeta {
    glob: Vite.ImportGlobFunction;
  }
}

interface ExportSeedMeta {
  readonly service: string;
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly now: string;
  readonly projectId: string;
}

const EXPORT_JSONL_FILES = import.meta.glob<string>("../../../fixtures/*/export/*/*.jsonl", {
  eager: true,
  query: "?raw",
  import: "default",
});

const EXPORT_SEED_FILES = import.meta.glob<ExportSeedMeta>(
  "../../../fixtures/*/export/*/*.seed.json",
  {
    eager: true,
    import: "default",
  },
);

/** One profile snapshot page as the vendor returns it, committed next to the event export. */
const ENGAGE_FILES = import.meta.glob<{ readonly results?: readonly unknown[] }>(
  "../../../fixtures/*/export/*/*.engage.json",
  { eager: true, import: "default" },
);

async function replayLiveThroughWorker(
  requests: readonly RawRequest[],
  nowIso: string,
): Promise<LiveReplayResult> {
  observedEdgeCache.clear();
  quarantineSampler.clear();
  // Fixtures of different services run at different fake times; a gate kept from a later time
  // would wait on a timer the rewound fake clock never fires.
  clearIsolateQuotaGate();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(nowIso));
  const streams = fakeStreams();

  for (const req of requests) {
    const query = req.query ? `?${req.query}` : "";
    const res = await SELF.fetch(`${ORIGIN}${req.path}${query}`, {
      method: req.method,
      headers: req.headers,
      body: req.body ? new Uint8Array(req.body) : null,
    });
    expect(res.status, `live Worker failed on ${req.method} ${req.path}`).toBe(200);
  }

  return {
    events: streams.eventRows as unknown as EventsRow[],
    identityEdges: streams.edgeRows as unknown as IdentityEdgesRow[],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function serviceFromExportPath(globPath: string): string | undefined {
  const match = /fixtures\/([^/]+)\/export\//.exec(globPath);
  return match?.[1];
}

describe("H6a generic Import Level 1 (Check C) export fixture replay & live parity (§9.3)", () => {
  const testConfig = readHarnessTestConfig();
  const filterService = testConfig.importService;
  const allEntries = Object.entries(EXPORT_JSONL_FILES).sort(([a], [b]) => a.localeCompare(b));
  const entries = filterService
    ? allEntries.filter(([jsonlPath]) => {
        const meta = EXPORT_SEED_FILES[jsonlPath.replace(/\.jsonl$/, ".seed.json")];
        const entryService = meta?.service ?? serviceFromExportPath(jsonlPath);
        return entryService === filterService;
      })
    : allEntries;

  it("discovers committed export fixtures", () => {
    if (filterService) {
      expect(
        entries.length,
        `expected at least one committed export fixture for service "${filterService}"`,
      ).toBeGreaterThanOrEqual(1);
    } else {
      expect(entries.length).toBeGreaterThanOrEqual(2);
    }
  });

  for (const [jsonlPath, rawContent] of entries) {
    const metaPath = jsonlPath.replace(/\.jsonl$/, ".seed.json");
    const meta = EXPORT_SEED_FILES[metaPath];

    it(`passes Check C + live-vs-import parity for ${jsonlPath.replace(/^(\.\.\/)+/, "")}`, async () => {
      expect(meta, `missing sibling seed metadata ${metaPath}`).toBeDefined();
      if (!meta) return;

      const spec = PURE_IMPORT_SPECS.find((s) => s.service === meta.service);
      expect(spec, `missing ImportSpec for service "${meta.service}"`).toBeDefined();
      if (!spec) return;

      const report = await runCheckC({
        spec: spec as CheckableImportSpec,
        lines: rawContent.split("\n"),
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
        runLiveRequests: (reqs) => replayLiveThroughWorker(reqs, meta.now),
      });

      expect(report.failures, JSON.stringify(report, null, 2)).toEqual([]);
      expect(report.missingEventIds).toEqual([]);
      expect(report.extraEventIds).toEqual([]);
      expect(report.parityDiffs).toEqual([]);
      expect(report.verdict).toBe("PASS");
    });
  }

  // One self-test per service, on that service's first committed fixture.
  const firstEntryPerService = new Map<string, (typeof entries)[number]>();
  for (const entry of entries) {
    const meta = EXPORT_SEED_FILES[entry[0].replace(/\.jsonl$/, ".seed.json")];
    const service = meta?.service ?? serviceFromExportPath(entry[0]) ?? "";
    if (!firstEntryPerService.has(service)) firstEntryPerService.set(service, entry);
  }

  for (const [selfTestService, firstEntry] of firstEntryPerService) {
    it(`Check C self-test (${selfTestService}): catches missing event, extra event, missing marker, bad time_basis, and live parity drift`, async () => {
      const [jsonlPath, rawContent] = firstEntry;
      const meta = EXPORT_SEED_FILES[jsonlPath.replace(/\.jsonl$/, ".seed.json")];
      const spec = PURE_IMPORT_SPECS.find((s) => s.service === meta?.service) as
        | CheckableImportSpec
        | undefined;
      if (!meta || !spec) throw new Error("missing meta or spec");

      const lines = rawContent.split("\n").filter((l) => l.trim().length > 0);
      const markerIdx = lines.findIndex((l) => l.includes("hapsu_seed_marker"));
      const nonMarkerIdx = lines.findIndex((l) => !l.includes("hapsu_seed_marker"));
      expect(markerIdx).toBeGreaterThanOrEqual(0);
      expect(nonMarkerIdx).toBeGreaterThanOrEqual(0);

      // 1. Missing event (drop one non-marker line) -> FAIL with missingEventIds
      const dropped = await runCheckC({
        spec,
        lines: lines.filter((_, i) => i !== nonMarkerIdx),
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
      });
      expect(dropped.verdict).toBe("FAIL");
      expect(dropped.missingEventIds).toHaveLength(1);

      // 2. Extra unexpected event -> FAIL with extraEventIds
      // Exports carry the event ID at the top level (`uuid`) or inside `properties` (`$insert_id`).
      const extraRec = JSON.parse(lines[nonMarkerIdx] as string) as Record<string, unknown>;
      if ("uuid" in extraRec) extraRec.uuid = "99999999-9999-4999-a999-999999999999";
      if (typeof extraRec.properties === "object" && extraRec.properties !== null) {
        const props = extraRec.properties as Record<string, unknown>;
        if ("$insert_id" in props) props.$insert_id = "99999999-9999-4999-a999-999999999999";
      }
      const withExtra = await runCheckC({
        spec,
        lines: [...lines, JSON.stringify(extraRec)],
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
      });
      expect(withExtra.verdict).toBe("FAIL");
      expect(withExtra.extraEventIds).toContain("99999999-9999-4999-a999-999999999999");

      // 3. Missing seed marker -> BLOCKED_STALE_SEED
      const withoutMarker = await runCheckC({
        spec,
        lines: lines.filter((_, i) => i !== markerIdx),
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
      });
      expect(withoutMarker.verdict).toBe("BLOCKED_STALE_SEED");

      // 4. checkTimes enforces EVERY brief §6.9 rule (B5):
      //    - valid client, reset_past, reset_future, received -> null
      //    - client > 30d past or > 5m future -> violation
      //    - received with mismatched occurred_at -> violation
      //    - corrected/adjusted -> violation
      //    - non-null sent_at -> violation
      //    - __ingest_ts !== received_at -> violation
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T11:59:55.000Z",
          original_at: "2026-12-05T11:59:55.000Z",
          sent_at: null,
          time_basis: "client",
          __ingest_ts: "2026-12-05T12:00:00.000Z",
        }),
      ).toBeNull();
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2025-10-01T00:00:00.000Z", // 400+ days before received_at
          original_at: "2025-10-01T00:00:00.000Z",
          sent_at: null,
          time_basis: "client",
        }),
      ).toContain("30d");
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-06T12:00:00.000Z", // +1d in future
          original_at: "2026-12-06T12:00:00.000Z",
          sent_at: null,
          time_basis: "client",
        }),
      ).toContain("5min");
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T12:00:00.000Z",
          original_at: "2025-10-01T00:00:00.000Z",
          sent_at: null,
          time_basis: "reset_past",
          __ingest_ts: "2026-12-05T12:00:00.000Z",
        }),
      ).toBeNull();
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T12:00:00.000Z",
          original_at: "2026-12-06T12:00:00.000Z",
          sent_at: null,
          time_basis: "reset_future",
          __ingest_ts: "2026-12-05T12:00:00.000Z",
        }),
      ).toBeNull();
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T11:55:00.000Z",
          original_at: null,
          sent_at: null,
          time_basis: "received",
        }),
      ).toContain("occurred_at === received_at");
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T11:59:55.000Z",
          original_at: "2026-12-05T11:59:55.000Z",
          sent_at: "2026-12-05T12:00:00.000Z",
          time_basis: "client",
        }),
      ).toContain("sent_at=null");
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T11:59:55.000Z",
          original_at: "2026-12-05T11:59:55.000Z",
          sent_at: null,
          time_basis: "corrected",
        }),
      ).toContain("time_basis");
      expect(
        spec.checkTimes({
          received_at: "2026-12-05T12:00:00.000Z",
          occurred_at: "2026-12-05T11:59:55.000Z",
          original_at: "2026-12-05T11:59:55.000Z",
          sent_at: null,
          time_basis: "client",
          __ingest_ts: "2026-12-04T00:00:00.000Z",
        }),
      ).toContain("__ingest_ts === received_at");

      // 4b. Duplicate exported lines must fail (N14) and mismatched marker metadata must fail (N17).
      const doubled = await runCheckC({
        spec,
        lines: [...lines, lines[nonMarkerIdx] as string],
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
      });
      expect(doubled.verdict).toBe("FAIL");
      expect(doubled.failures.some((f) => f.check === "duplicate_event_ids")).toBe(true);

      const wrongSeed = await runCheckC({
        spec,
        lines,
        generatorVersion: meta.generatorVersion,
        seed: "wrong-seed-name",
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
      });
      expect(wrongSeed.verdict).toBe("FAIL");
      expect(wrongSeed.failures.some((f) => f.check === "marker_metadata_mismatch")).toBe(true);

      // 5. Live parity drift -> FAIL on unwaived field difference under BOTH JSON-object
      //    (real PostHog File Download JSONLines) and JSON-string `properties` encodings,
      //    independent of how the committed fixtures encode `properties`.
      // A service whose stored records never carry JSON-string `properties` skips that encoding.
      const stringProbe = JSON.parse(lines[nonMarkerIdx] as string) as Record<string, unknown>;
      if (typeof stringProbe.properties !== "string") {
        stringProbe.properties = JSON.stringify(stringProbe.properties);
      }
      const acceptsStringProperties =
        (await spec.normalizeStored(stringProbe, { projectId: meta.projectId })).events.length ===
        1;
      const encodings = acceptsStringProperties
        ? (["object", "string"] as const)
        : (["object"] as const);
      for (const encoding of encodings) {
        const mutatedLines = [...lines];
        const targetObj = JSON.parse(mutatedLines[nonMarkerIdx] as string) as {
          properties: string | Record<string, unknown>;
          [k: string]: unknown;
        };
        const baseProps = (
          typeof targetObj.properties === "string"
            ? JSON.parse(targetObj.properties)
            : { ...(targetObj.properties as Record<string, unknown>) }
        ) as Record<string, unknown>;
        baseProps.hapsu_parity_drift = `drifted-${encoding}`;
        targetObj.properties = encoding === "string" ? JSON.stringify(baseProps) : baseProps;
        mutatedLines[nonMarkerIdx] = JSON.stringify(targetObj);

        const drifted = await runCheckC({
          spec,
          lines: mutatedLines,
          generatorVersion: meta.generatorVersion,
          seed: meta.seed,
          day: meta.day,
          projectId: meta.projectId,
          now: new Date(meta.now),
          runLiveRequests: (reqs) => replayLiveThroughWorker(reqs, meta.now),
        });
        expect(drifted.verdict).toBe("FAIL");
        expect(drifted.parityDiffs.some((d) => d.field === "properties")).toBe(true);
      }

      // 6. project_id drift on normalized rows/edges -> FAIL even if all other columns match
      const wrongProjectSpec: CheckableImportSpec = {
        ...spec,
        async normalizeStored(record, ctx) {
          const res = await spec.normalizeStored(record, ctx);
          return {
            ...res,
            events: res.events.map((e) => ({ ...e, project_id: "wrong_project" })),
            identityEdges: res.identityEdges.map((e) => ({ ...e, project_id: "wrong_project" })),
          };
        },
      };
      const wrongProject = await runCheckC({
        spec: wrongProjectSpec,
        lines,
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        projectId: meta.projectId,
        now: new Date(meta.now),
        runLiveRequests: (reqs) => replayLiveThroughWorker(reqs, meta.now),
      });
      expect(wrongProject.verdict).toBe("FAIL");
      expect(wrongProject.failures.some((f) => f.check === "project_id_mismatch")).toBe(true);
      expect(wrongProject.parityDiffs.some((d) => d.field === "project_id")).toBe(true);
    });
  }
});

describe("Import Level 1 profile snapshot fixtures (Check C, spec 6.9 profiles)", () => {
  const testConfig = readHarnessTestConfig();
  const filterService = testConfig.importService;
  const entries = Object.entries(ENGAGE_FILES)
    .sort(([a], [b]) => a.localeCompare(b))
    .filter(([enginePath]) => {
      const meta = EXPORT_SEED_FILES[enginePath.replace(/\.engage\.json$/, ".seed.json")];
      return !filterService || meta?.service === filterService;
    });

  // Always present, so a run filtered to a service without profiles still has a test here.
  it("has a profile fixture for every import spec that declares a profile snapshot", () => {
    const withProfiles = PURE_IMPORT_SPECS.filter(
      (s) => s.profiles && (!filterService || s.service === filterService),
    ).map((s) => s.service);
    const covered = new Set(
      entries.map(
        ([enginePath]) =>
          EXPORT_SEED_FILES[enginePath.replace(/\.engage\.json$/, ".seed.json")]?.service,
      ),
    );
    expect(withProfiles.filter((service) => !covered.has(service))).toEqual([]);
  });

  async function normalizeSnapshot(
    spec: CheckableImportSpec,
    records: readonly unknown[],
    meta: ExportSeedMeta,
  ) {
    const profiles = spec.profiles;
    if (!profiles) throw new Error(`${spec.service} declares no profile snapshot`);
    const rows = [];
    let rejected = 0;
    for (const record of records) {
      const result = await profiles.normalizeProfile(record, {
        projectId: meta.projectId,
        snapshotDay: meta.day,
      });
      rows.push(...result.events);
      rejected += result.rejected.length;
    }
    return { rows, rejected };
  }

  for (const [enginePath, page] of entries) {
    const meta = EXPORT_SEED_FILES[enginePath.replace(/\.engage\.json$/, ".seed.json")];

    it(`passes the profile snapshot check + live parity for ${enginePath.replace(/^(\.\.\/)+/, "")}`, async () => {
      expect(meta, `missing sibling seed metadata for ${enginePath}`).toBeDefined();
      if (!meta) return;
      const spec = PURE_IMPORT_SPECS.find((s) => s.service === meta.service) as
        | CheckableImportSpec
        | undefined;
      expect(spec?.profiles, `missing profile snapshot spec for "${meta.service}"`).toBeDefined();
      if (!spec?.profiles) return;

      const { rows, rejected } = await normalizeSnapshot(spec, page.results ?? [], meta);
      expect(rejected).toBe(0);
      expect(rows.every((row) => spec.profiles?.isSnapshotRow(row, meta.day))).toBe(true);
      const expected = spec.profiles.computeExpectedProfiles({
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        now: new Date(meta.now),
      });
      const report = await runProfileSnapshotCheck({
        spec,
        rows,
        snapshotDay: meta.day,
        expected: expected.profiles,
        liveRequests: expected.liveRequests,
        runLiveRequests: (reqs) => replayLiveThroughWorker(reqs, meta.now),
      });
      expect(report.failures, JSON.stringify(report, null, 2)).toEqual([]);
      expect(report.verdict).toBe("PASS");
    });

    it(`profile snapshot self-test catches a missing profile, trait drift, a wrong day and live drift (${enginePath.replace(/^(\.\.\/)+/, "")})`, async () => {
      if (!meta) throw new Error("missing meta");
      const spec = PURE_IMPORT_SPECS.find((s) => s.service === meta.service) as CheckableImportSpec;
      const profiles = spec.profiles;
      if (!profiles) throw new Error("missing profiles");
      const records = page.results ?? [];
      const expected = profiles.computeExpectedProfiles({
        generatorVersion: meta.generatorVersion,
        seed: meta.seed,
        day: meta.day,
        now: new Date(meta.now),
      });
      const { rows } = await normalizeSnapshot(spec, records, meta);

      const missing = await runProfileSnapshotCheck({
        spec,
        rows: [],
        snapshotDay: meta.day,
        expected: expected.profiles,
      });
      expect(missing.verdict).toBe("FAIL");
      expect(missing.missingDistinctIds.length).toBe(expected.profiles.length);

      const drifted = rows.map((row) => ({
        ...row,
        traits: { ...(row.traits as Record<string, unknown>), plan: "drifted" },
      }));
      const traitDrift = await runProfileSnapshotCheck({
        spec,
        rows: drifted,
        snapshotDay: meta.day,
        expected: expected.profiles,
      });
      expect(traitDrift.failures.some((f) => f.check === "profiles_trait")).toBe(true);

      const wrongDay = await runProfileSnapshotCheck({
        spec,
        rows,
        snapshotDay: "2026-01-01",
        expected: expected.profiles,
      });
      expect(wrongDay.failures.some((f) => f.check === "profiles_received_at")).toBe(true);

      const duplicated = await runProfileSnapshotCheck({
        spec,
        rows: [...rows, ...rows],
        snapshotDay: meta.day,
        expected: expected.profiles,
      });
      expect(duplicated.failures.some((f) => f.check === "profiles_duplicate")).toBe(true);

      const extra = await runProfileSnapshotCheck({
        spec,
        rows: [...rows, { ...(rows[0] as (typeof rows)[number]), distinct_id: "other-profile" }],
        snapshotDay: meta.day,
        expected: expected.profiles,
      });
      expect(extra.verdict).toBe("PASS");
      expect(extra.extraProfileCount).toBe(1);

      const liveDrift = await runProfileSnapshotCheck({
        spec,
        rows: drifted,
        snapshotDay: meta.day,
        expected: [],
        liveRequests: expected.liveRequests,
        runLiveRequests: (reqs) => replayLiveThroughWorker(reqs, meta.now),
      });
      expect(liveDrift.verdict).toBe("PASS");
      const liveDriftExpected = await runProfileSnapshotCheck({
        spec,
        rows: drifted,
        snapshotDay: meta.day,
        expected: expected.profiles.map((p) => ({ ...p, traits: {} })),
        liveRequests: expected.liveRequests,
        runLiveRequests: (reqs) => replayLiveThroughWorker(reqs, meta.now),
      });
      expect(
        liveDriftExpected.failures.some((f) => f.check === "profiles_live_parity:traits"),
      ).toBe(true);
    });
  }
});
