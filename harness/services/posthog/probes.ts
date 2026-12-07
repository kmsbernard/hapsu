/**
 * PostHog Ingest Level 3 Oracle & Acceptance Probes (H6b, design §6.2, §9, §9.1).
 *
 * Kept in its own file apart from H6a's `import.ts` per work-plan row H6b.
 * Uses `posthogManifest.wire.render` to construct probes, sends to `posthog/scratch`,
 * reads back via PostHog HogQL query API, and compares with local `hapsu-ingest` through
 * an explicit per-service comparison table.
 */
import { inspectStateDir } from "../../cli/state-dir.ts";
import {
  bytesToUtf8,
  type CheckAOracleExtension,
  type ComparisonTableRow,
  type NormalizedStoredSummary,
  OracleBlockedError,
  type OraclePreflight,
  type Probe,
  type RawRequest,
  type SendResult,
  type StoredEvent,
  type TimeWindow,
  utf8ToBytes,
} from "../../core/index.ts";
import { posthogManifest } from "../../protocols/index.ts";

const PLACEHOLDER_WRITE_KEY = "__HAPSU_POSTHOG_PLACEHOLDER_WRITE_KEY__";
const DELIBERATE_UNKNOWN_WRITE_KEY = "phc_000000000000000000000000000000000000000000";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function parseJsonOrText(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function deterministicUuid(tag: string): string {
  // Simple pure deterministic UUIDv4-shaped ID (no crypto import needed here; uses hex hash).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  for (let i = 0; i < tag.length; i++) {
    const c = tag.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c * 7), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (c * 13), 0x27d4eb2d) >>> 0;
  }
  const hex =
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0") +
    h4.toString(16).padStart(8, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Intended differences between PostHog Cloud and local `hapsu-ingest` (§9).
 * Any difference outside this table fails Check A `diff` mode; every row is a tracked waiver.
 */
export const POSTHOG_COMPARISON_TABLE: readonly ComparisonTableRow[] = [
  {
    probeId: "duplicate-uuid",
    dimension: "kept_count",
    expectedVendor: 1,
    expectedHapsu: 2,
    reason:
      "PostHog deduplicates identical event UUIDs on storage/query (kept 1); Hapsu streams both rows with identical event_id for query-time dedup (emits 2)",
    briefRef: "brief §6.2",
  },
  {
    probeId: "unknown-write-key",
    dimension: "status_class",
    expectedVendor: 200,
    expectedHapsu: 401,
    reason:
      "PostHog Cloud returns 200 { status: 'Ok' } and silently drops unknown phc_ keys; Hapsu fails closed with 401 unknown_write_key (common rule 1)",
    briefRef: "brief §6.2",
  },
  {
    probeId: "unknown-write-key",
    dimension: "body_acceptance",
    expectedVendor: "accepted",
    expectedHapsu: "rejected",
    reason:
      "PostHog Cloud answers 200 { status: 'Ok' } (accepted) on unknown phc_ keys while Hapsu fails closed with 401 (rejected)",
    briefRef: "brief §6.2",
  },
];

export function createPostHogOracle(options?: {
  readonly pollDelaysMs?: readonly number[] | undefined;
}): CheckAOracleExtension {
  const render = posthogManifest.wire.render;
  if (!render) {
    throw new Error("posthogManifest.wire.render is required for PostHog L3 probes");
  }
  const pollDelaysMs = options?.pollDelaysMs ?? [35_000, 15_000, 15_000, 15_000];

  return {
    comparisonTable: POSTHOG_COMPARISON_TABLE,
    canaryProbeId: "baseline-track",

    async preflight(): Promise<OraclePreflight> {
      const { state, credentials } = inspectStateDir();
      if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `State directory or projects.json missing/invalid (${state.projectsPath})`,
        };
      }
      if (state.credentialsModeError) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail: state.credentialsModeError,
        };
      }
      const scratch = state.projects.projects.find(
        (p) => p.service === "posthog" && p.role === "scratch",
      );
      if (!scratch) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `No posthog project with role "scratch" in ${state.projectsPath}`,
        };
      }
      const writeKey = credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY;
      const apiKey = credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_API_KEY;
      if (!writeKey || !apiKey) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail:
            "Missing HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY or HAPSU_HARNESS_POSTHOG_SCRATCH_API_KEY",
        };
      }
      if (writeKey.startsWith("phx_")) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail:
            "HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY must be a Project API Key (phc_...), not phx_...",
        };
      }
      return { ok: true, verdict: "PASS", detail: "PostHog scratch project & credentials ready" };
    },

    probes({ runId, now }): readonly Probe[] {
      const renderSync = (
        calls: Parameters<typeof render>[0],
        ctx: Parameters<typeof render>[1],
      ): RawRequest => {
        const out = render(calls, ctx);
        if (out instanceof Promise) {
          throw new Error("Expected synchronous render on posthogManifest");
        }
        return out;
      };

      const uid = (name: string) => deterministicUuid(`${runId}:${name}`);
      const baseProps = (probeId: string) => ({
        hapsu_harness_run_id: runId,
        hapsu_probe_id: probeId,
      });

      const dupReqBase = renderSync(
        [
          {
            kind: "track",
            name: "h6b_dup_event",
            user: `h6b-user-${runId}`,
            properties: { ...baseProps("duplicate-uuid"), seq: 1 },
          },
          {
            kind: "track",
            name: "h6b_dup_event",
            user: `h6b-user-${runId}`,
            properties: { ...baseProps("duplicate-uuid"), seq: 2 },
          },
        ],
        {
          key: PLACEHOLDER_WRITE_KEY,
          now,
          senderId: "python",
          eventIds: [uid("dup"), uid("dup")],
        },
      );

      const oldTimeIso = new Date(now.getTime() - 10 * 86_400_000).toISOString();

      return [
        {
          id: "baseline-track",
          description: "Valid PostHog batch track event",
          request: renderSync(
            [
              {
                kind: "track",
                name: "h6b_baseline_track",
                user: `h6b-user-${runId}`,
                properties: { ...baseProps("baseline-track"), amount: 42 },
              },
            ],
            { key: PLACEHOLDER_WRITE_KEY, now, senderId: "python", eventIds: [uid("baseline")] },
          ),
        },
        {
          id: "identify-with-edge",
          description: "PostHog $identify event linking $anon_distinct_id -> distinct_id",
          request: renderSync(
            [
              {
                kind: "identify",
                user: `h6b-user-${runId}`,
                anonymousId: `h6b-anon-${runId}`,
                traits: { plan: "probe" },
                properties: baseProps("identify-with-edge"),
              },
            ],
            { key: PLACEHOLDER_WRITE_KEY, now, senderId: "python", eventIds: [uid("identify")] },
          ),
        },
        {
          id: "pageview-with-query",
          description: "PostHog $pageview event with $current_url and UTM query params",
          request: renderSync(
            [
              {
                kind: "page",
                user: `h6b-user-${runId}`,
                properties: {
                  ...baseProps("pageview-with-query"),
                  $current_url: "https://synthetic.example.test/h6b?utm_source=probe&extra=keep",
                },
              },
            ],
            { key: PLACEHOLDER_WRITE_KEY, now, senderId: "python", eventIds: [uid("pageview")] },
          ),
        },
        {
          id: "duplicate-uuid",
          description: "Batch containing 2 events sharing the exact same UUID",
          request: dupReqBase,
        },
        {
          id: "old-timestamp-10d",
          description: "Event dated 10 days ago (within Hapsu 30d window)",
          request: renderSync(
            [
              {
                kind: "track",
                name: "h6b_old_10d",
                user: `h6b-user-${runId}`,
                timestamp: oldTimeIso,
                properties: baseProps("old-timestamp-10d"),
              },
            ],
            { key: PLACEHOLDER_WRITE_KEY, now, senderId: "python", eventIds: [uid("old10d")] },
          ),
        },
        {
          id: "unknown-write-key",
          description: "POST /batch/ with an unknown phc_ write key",
          request: renderSync(
            [
              {
                kind: "track",
                name: "h6b_unknown_key",
                user: `h6b-user-${runId}`,
                properties: baseProps("unknown-write-key"),
              },
            ],
            {
              key: DELIBERATE_UNKNOWN_WRITE_KEY,
              now,
              senderId: "python",
              eventIds: [uid("unknown")],
            },
          ),
        },
        {
          id: "malformed-json",
          description: "POST /batch/ with broken JSON body",
          request: {
            method: "POST",
            path: "/batch/",
            query: "",
            headers: { "content-type": "application/json" },
            body: utf8ToBytes("{broken-json"),
          },
        },
      ];
    },

    toLocalHapsuRequest(probe: Probe): RawRequest {
      const localKey = posthogManifest.wire.fakeKeys.python;
      if (!localKey || !probe.request.body) return probe.request;
      const text = bytesToUtf8(probe.request.body);
      const replaced = text.split(PLACEHOLDER_WRITE_KEY).join(localKey);
      return { ...probe.request, body: utf8ToBytes(replaced) };
    },

    async send(
      requests: readonly RawRequest[],
      role: "scratch" | "seeded",
    ): Promise<readonly SendResult[]> {
      if (role !== "scratch" && role !== "seeded") {
        throw new Error(`SAFETY REFUSAL: PostHog oracle send() rejected role "${String(role)}"`);
      }
      const { state, credentials } = inspectStateDir();
      const project = state.projects?.projects.find(
        (p) => p.service === "posthog" && p.role === role,
      );
      if (!project) throw new Error(`No PostHog project configured for role "${role}"`);
      const realKey =
        role === "scratch"
          ? credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY
          : credentials.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY;
      if (!realKey) throw new Error(`Missing PostHog write key for role "${role}"`);

      const host = project.host.replace(/\/$/, "");
      const results: SendResult[] = [];
      for (const req of requests) {
        const rawText = req.body ? bytesToUtf8(req.body) : "";
        const outgoingText = rawText.split(PLACEHOLDER_WRITE_KEY).join(realKey);
        const query = req.query ? `?${req.query}` : "";
        let res: Response;
        try {
          res = await fetch(`${host}${req.path}${query}`, {
            method: req.method,
            headers: req.headers,
            ...(outgoingText.length > 0 ? { body: outgoingText } : {}),
          });
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog capture network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.status === 429) {
          throw new OracleBlockedError("BLOCKED_RATE_LIMIT", "PostHog capture returned HTTP 429");
        }
        const respText = await res.text();
        const safeText = respText.split(realKey).join("<REDACTED>");
        results.push({ status: res.status, body: parseJsonOrText(safeText) });
      }
      return results;
    },

    async *export(_window: TimeWindow, runId: string): AsyncIterable<StoredEvent> {
      const { state, credentials } = inspectStateDir();
      const scratch = state.projects?.projects.find(
        (p) => p.service === "posthog" && p.role === "scratch",
      );
      if (!scratch) throw new Error("Missing posthog/scratch project in projects.json");
      const apiKey = credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_API_KEY;
      if (!apiKey) throw new Error("Missing HAPSU_HARNESS_POSTHOG_SCRATCH_API_KEY");
      const exportHost = (scratch.export_host ?? scratch.host).replace(/\/$/, "");

      // Escape single quote defensively (runId is alphanumeric/dash).
      const safeRunId = runId.replace(/'/g, "");
      const query = `SELECT uuid, event, distinct_id, timestamp, JSONExtractString(properties, 'hapsu_probe_id') AS probe_id FROM events WHERE timestamp >= now() - INTERVAL 15 DAY AND JSONExtractString(properties, 'hapsu_harness_run_id') = '${safeRunId}' ORDER BY timestamp`;

      let rows: unknown[][] = [];
      let prevCount = -1;
      let succeededPolls = 0;
      let serverErrors = 0;
      // Wait 35s on the first poll so PostHog ClickHouse ingestion finishes before stabilization checks.
      for (const waitMs of pollDelaysMs) {
        if (waitMs > 0) await sleep(waitMs);
        let res: Response;
        try {
          res = await fetch(
            `${exportHost}/api/projects/${encodeURIComponent(scratch.project_id)}/query/`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
            },
          );
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog HogQL network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.status === 401 || res.status === 403) {
          throw new OracleBlockedError(
            "BLOCKED_CREDENTIALS",
            `PostHog HogQL rejected credentials with HTTP ${res.status}`,
          );
        }
        if (res.status === 429) {
          throw new OracleBlockedError(
            "BLOCKED_RATE_LIMIT",
            "PostHog returned HTTP 429 during HogQL query",
          );
        }
        if (res.status >= 500) {
          serverErrors++;
          if (serverErrors > 1) {
            throw new OracleBlockedError(
              "BLOCKED_ENV",
              `PostHog HogQL returned HTTP ${res.status} (${serverErrors} server errors)`,
            );
          }
          continue;
        }
        if (!res.ok) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog HogQL query failed with HTTP ${res.status}`,
          );
        }
        succeededPolls++;
        const json = (await res.json()) as { results?: unknown[][] };
        rows = Array.isArray(json.results) ? json.results : [];
        if (rows.length > 0 && rows.length === prevCount) break;
        prevCount = rows.length;
      }

      if (succeededPolls === 0) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          "PostHog HogQL query did not succeed on any poll attempt",
        );
      }

      for (const row of rows) {
        yield {
          raw: {
            uuid: row[0],
            event: row[1],
            distinct_id: row[2],
            timestamp: row[3],
            probe_id: row[4],
          },
        };
      }
    },

    summarizeStored(event: StoredEvent): NormalizedStoredSummary | null {
      const rec = event.raw as Record<string, unknown>;
      return {
        probeId:
          typeof rec.probe_id === "string" && rec.probe_id.length > 0 ? rec.probe_id : undefined,
        eventId: typeof rec.uuid === "string" ? rec.uuid : undefined,
        eventName: typeof rec.event === "string" ? rec.event : undefined,
        distinctId: typeof rec.distinct_id === "string" ? rec.distinct_id : undefined,
        timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
      };
    },
  };
}
