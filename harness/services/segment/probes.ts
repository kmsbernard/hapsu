/**
 * Segment Ingest Level 3 Oracle & Acceptance Probes (H13, design §6.2, §9, §9.1).
 *
 * Uses `segmentManifest.wire.render` to construct probes, sends to `segment/scratch`
 * (`https://api.segment.io`), reads back forwarded events from the standing H13 webhook
 * receiver Worker (`export_host` in `projects.json`, authenticated via
 * `HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN`), and compares against local `hapsu-ingest`
 * through a value-pinned comparison table.
 *
 * Segment Free MTU budget guard: probes reuse a tiny fixed pool of synthetic IDs
 * (`h13-probe-user`, `h13-probe-anon`) and correlate runs via `hapsu_harness_run_id`,
 * keeping monthly MTU consumption well below Segment Free's 1,000 MTU/month cap.
 */
import { inspectStateDir } from "../../cli/state-dir.ts";
import {
  bytesToUtf8,
  type CheckAOracleExtension,
  type ComparisonTableRow,
  isPlaceholderValue,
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
import { segmentManifest } from "../../protocols/index.ts";

const PLACEHOLDER_WRITE_KEY = "__HAPSU_SEGMENT_PLACEHOLDER_WRITE_KEY__";
const DELIBERATE_UNKNOWN_WRITE_KEY = "seg_unknown_00000000000000000000000000000000";

// Fixed synthetic IDs preserve Segment Free's 1,000 MTU/month allowance across weekly runs.
export const SEGMENT_PROBE_USER_ID = "h13-probe-user";
export const SEGMENT_PROBE_ANON_ID = "h13-probe-anon";

const SEGMENT_TYPE_EVENT_NAMES: Readonly<Record<string, string>> = {
  identify: "$identify",
  page: "$pageview",
  screen: "$screen",
  group: "$groupidentify",
  alias: "$create_alias",
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
 * Rewrites a Segment write key in both the request JSON body (`writeKey`) and the
 * `Authorization: Basic <base64(key + ":")>` header.
 */
export function replaceSegmentKey(req: RawRequest, fromKey: string, toKey: string): RawRequest {
  const fromBasic = btoa(`${fromKey}:`);
  const toBasic = btoa(`${toKey}:`);
  const nextHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    nextHeaders[k] = v.split(fromBasic).join(toBasic).split(fromKey).join(toKey);
  }
  const nextBody = req.body
    ? utf8ToBytes(bytesToUtf8(req.body).split(fromKey).join(toKey))
    : req.body;
  return { ...req, headers: nextHeaders, body: nextBody };
}

function isValidHttpsOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || isPlaceholderValue(trimmed) || /<[^>]+>/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.length > 0 &&
      parsed.username === "" &&
      parsed.password === "" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

function readTagFromPayload(payload: Record<string, unknown>, key: string): string | undefined {
  for (const src of [payload.properties, payload.traits, payload.context, payload]) {
    if (!isRecord(src)) continue;
    const val = src[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

/**
 * Intended differences between Segment Tracking API and local `hapsu-ingest` (§9).
 * Every row is exact and value-pinned; any difference outside this table fails Check A `diff` mode.
 */
export const SEGMENT_COMPARISON_TABLE: readonly ComparisonTableRow[] = [
  {
    probeId: "duplicate-message-id",
    dimension: "kept_count",
    expectedVendor: 1,
    expectedHapsu: 2,
    reason:
      "Segment deduplicates identical messageId values over its ~24h window (forwards 1); Hapsu streams both rows with identical event_id for query-time dedup (emits 2)",
    briefRef: "brief §6.2",
  },
  {
    probeId: "unknown-write-key",
    dimension: "status_class",
    expectedVendor: 200,
    expectedHapsu: 401,
    reason:
      "Segment Tracking API answers 200 { success: true } and silently drops unrecognized write keys; Hapsu fails closed with 401 unknown_write_key (common rule 1)",
    briefRef: "brief §6.2",
  },
  {
    probeId: "unknown-write-key",
    dimension: "body_acceptance",
    expectedVendor: "accepted",
    expectedHapsu: "rejected",
    reason:
      "Segment Tracking API answers 200 { success: true } (accepted) on unrecognized write keys while Hapsu fails closed with 401 (rejected)",
    briefRef: "brief §6.2",
  },
];

export interface SegmentOracleClient extends CheckAOracleExtension {
  /** Synchronous readiness check reused by `pnpm harness preflight` without network calls. */
  preflightSync(env?: NodeJS.ProcessEnv): OraclePreflight;
}

export function createSegmentOracle(options?: {
  readonly pollDelaysMs?: readonly number[] | undefined;
}): SegmentOracleClient {
  const render = segmentManifest.wire.render;
  if (!render) {
    throw new Error("segmentManifest.wire.render is required for Segment L3 probes");
  }
  // Observe the full webhook delivery window (25 s total across 4 polls) so late deliveries
  // or unexpected duplicates are never missed due to early stop on a partial count.
  const pollDelaysMs = options?.pollDelaysMs ?? [5_000, 5_000, 5_000, 10_000];

  const preflightSync = (env: NodeJS.ProcessEnv = process.env): OraclePreflight => {
    const { state, credentials } = inspectStateDir(env);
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
      (p) => p.service === "segment" && p.role === "scratch",
    );
    if (!scratch) {
      return {
        ok: false,
        verdict: "BLOCKED_ENV",
        detail: `No segment project with role "scratch" in ${state.projectsPath}`,
      };
    }
    if (!isValidHttpsOrigin(scratch.host)) {
      return {
        ok: false,
        verdict: "BLOCKED_ENV",
        detail:
          "Segment scratch entry in projects.json must use a valid HTTPS origin for `host` (e.g. https://api.segment.io)",
      };
    }
    if (!isValidHttpsOrigin(scratch.export_host)) {
      return {
        ok: false,
        verdict: "BLOCKED_ENV",
        detail:
          "Segment scratch entry in projects.json is missing a valid HTTPS origin `export_host` pointing to the deployed H13 receiver Worker (see harness/services/segment/receiver/README.md)",
      };
    }
    if (!credentials.HAPSU_HARNESS_SEGMENT_SCRATCH_WRITE_KEY) {
      return {
        ok: false,
        verdict: "BLOCKED_CREDENTIALS",
        detail: "Missing HAPSU_HARNESS_SEGMENT_SCRATCH_WRITE_KEY",
      };
    }
    if (!credentials.HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN) {
      return {
        ok: false,
        verdict: "BLOCKED_CREDENTIALS",
        detail:
          "Missing HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN for the H13 receiver Worker (see harness/services/segment/receiver/README.md)",
      };
    }
    return {
      ok: true,
      verdict: "PASS",
      detail: "Segment scratch source, standing receiver Worker URL, and credentials ready",
    };
  };

  return {
    comparisonTable: SEGMENT_COMPARISON_TABLE,
    canaryProbeId: "baseline-track",
    preflightSync,

    async preflight(): Promise<OraclePreflight> {
      return preflightSync();
    },

    classifyVendorAcceptance(sent: SendResult): "accepted" | "rejected" | "unknown" {
      if (sent.status < 200 || sent.status >= 300) return "rejected";
      if (isRecord(sent.body) && sent.body.success === false) return "rejected";
      return "accepted";
    },

    probes({ runId, now }): readonly Probe[] {
      const renderSync = (
        calls: Parameters<typeof render>[0],
        ctx: Parameters<typeof render>[1],
      ): RawRequest => {
        const out = render(calls, ctx);
        if (out instanceof Promise) {
          throw new Error("Expected synchronous render on segmentManifest");
        }
        return out;
      };

      const uid = (name: string) => deterministicUuid(`${runId}:${name}`);
      const baseProps = (probeId: string) => ({
        hapsu_harness_run_id: runId,
        hapsu_probe_id: probeId,
      });

      const dupReq = renderSync(
        [
          {
            kind: "track",
            name: "h13_dup_event",
            user: SEGMENT_PROBE_USER_ID,
            properties: { ...baseProps("duplicate-message-id"), seq: 1 },
          },
          {
            kind: "track",
            name: "h13_dup_event",
            user: SEGMENT_PROBE_USER_ID,
            properties: { ...baseProps("duplicate-message-id"), seq: 2 },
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

      // Build missing-distinct-id from `render` then remove both userId and anonymousId.
      const missingIdBase = renderSync(
        [
          {
            kind: "track",
            name: "h13_missing_distinct_id",
            user: SEGMENT_PROBE_USER_ID,
            properties: baseProps("missing-distinct-id"),
          },
        ],
        {
          key: PLACEHOLDER_WRITE_KEY,
          now,
          senderId: "python",
          eventIds: [uid("missing-id")],
        },
      );
      const missingIdPayload = JSON.parse(bytesToUtf8(missingIdBase.body ?? new Uint8Array(0))) as {
        batch: Record<string, unknown>[];
      };
      if (missingIdPayload.batch[0]) {
        delete missingIdPayload.batch[0].userId;
        delete missingIdPayload.batch[0].anonymousId;
      }
      const missingIdReq: RawRequest = {
        ...missingIdBase,
        body: utf8ToBytes(JSON.stringify(missingIdPayload)),
      };

      // Derive malformed-json from `render` (§6.4) so path, method, and auth headers stay manifest-owned.
      const malformedBase = renderSync(
        [
          {
            kind: "track",
            name: "h13_malformed_json",
            user: SEGMENT_PROBE_USER_ID,
            properties: baseProps("malformed-json"),
          },
        ],
        {
          key: PLACEHOLDER_WRITE_KEY,
          now,
          senderId: "python",
          eventIds: [uid("malformed")],
        },
      );
      const malformedReq: RawRequest = {
        ...malformedBase,
        body: utf8ToBytes("{broken-json"),
      };

      return [
        {
          id: "baseline-track",
          description: "Valid Segment /v1/batch track event",
          request: renderSync(
            [
              {
                kind: "track",
                name: "h13_baseline_track",
                user: SEGMENT_PROBE_USER_ID,
                properties: { ...baseProps("baseline-track"), amount: 42 },
              },
            ],
            {
              key: PLACEHOLDER_WRITE_KEY,
              now,
              senderId: "python",
              eventIds: [uid("baseline")],
            },
          ),
        },
        {
          id: "identify-with-edge",
          description: "Segment /v1/batch identify linking anonymousId -> userId",
          request: renderSync(
            [
              {
                kind: "identify",
                user: SEGMENT_PROBE_USER_ID,
                anonymousId: SEGMENT_PROBE_ANON_ID,
                traits: { plan: "probe", ...baseProps("identify-with-edge") },
              },
            ],
            {
              key: PLACEHOLDER_WRITE_KEY,
              now,
              senderId: "python",
              eventIds: [uid("identify")],
            },
          ),
        },
        {
          id: "page-with-url",
          description: "Segment /v1/batch page call with URL and UTM query params",
          request: renderSync(
            [
              {
                kind: "page",
                name: "H13 Probe Page",
                user: SEGMENT_PROBE_USER_ID,
                properties: {
                  ...baseProps("page-with-url"),
                  url: "https://synthetic.example.test/h13?utm_source=probe&extra=keep",
                },
              },
            ],
            {
              key: PLACEHOLDER_WRITE_KEY,
              now,
              senderId: "python",
              eventIds: [uid("page")],
            },
          ),
        },
        {
          id: "duplicate-message-id",
          description: "Batch containing 2 events sharing the exact same messageId",
          request: dupReq,
        },
        {
          id: "old-timestamp-10d",
          description: "Event dated 10 days ago (within Hapsu 30d window)",
          request: renderSync(
            [
              {
                kind: "track",
                name: "h13_old_10d",
                user: SEGMENT_PROBE_USER_ID,
                timestamp: oldTimeIso,
                properties: baseProps("old-timestamp-10d"),
              },
            ],
            {
              key: PLACEHOLDER_WRITE_KEY,
              now,
              senderId: "python",
              eventIds: [uid("old10d")],
            },
          ),
        },
        {
          id: "missing-distinct-id",
          description: "Batch track event omitting both userId and anonymousId",
          request: missingIdReq,
        },
        {
          id: "unknown-write-key",
          description: "POST /v1/batch with an unknown Segment write key",
          request: renderSync(
            [
              {
                kind: "track",
                name: "h13_unknown_key",
                user: SEGMENT_PROBE_USER_ID,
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
          description: "POST /v1/batch with broken JSON body",
          request: malformedReq,
        },
      ];
    },

    toLocalHapsuRequest(probe: Probe): RawRequest {
      const localKey = segmentManifest.wire.fakeKeys.python;
      if (!localKey) return probe.request;
      return replaceSegmentKey(probe.request, PLACEHOLDER_WRITE_KEY, localKey);
    },

    async send(
      requests: readonly RawRequest[],
      role: "scratch" | "seeded",
    ): Promise<readonly SendResult[]> {
      if (role !== "scratch" && role !== "seeded") {
        throw new Error(`SAFETY REFUSAL: Segment oracle send() rejected role "${String(role)}"`);
      }
      const { state, credentials } = inspectStateDir();
      const project = state.projects?.projects.find(
        (p) => p.service === "segment" && p.role === role,
      );
      if (!project) throw new Error(`No Segment project configured for role "${role}"`);
      const realKey =
        role === "scratch"
          ? credentials.HAPSU_HARNESS_SEGMENT_SCRATCH_WRITE_KEY
          : credentials.HAPSU_HARNESS_SEGMENT_SEEDED_WRITE_KEY;
      if (!realKey) throw new Error(`Missing Segment write key for role "${role}"`);

      if (!isValidHttpsOrigin(project.host)) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          `Segment ${role} host must be a valid HTTPS origin`,
        );
      }
      const realBasic = btoa(`${realKey}:`);
      const host = project.host.replace(/\/$/, "");
      const results: SendResult[] = [];

      for (const req of requests) {
        const outgoing = replaceSegmentKey(req, PLACEHOLDER_WRITE_KEY, realKey);
        const query = outgoing.query ? `?${outgoing.query}` : "";
        const bodyText = outgoing.body ? bytesToUtf8(outgoing.body) : "";
        let res: Response;
        try {
          res = await fetch(`${host}${outgoing.path}${query}`, {
            method: outgoing.method,
            headers: outgoing.headers,
            ...(bodyText.length > 0 ? { body: bodyText } : {}),
          });
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Segment Tracking API network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.status === 429) {
          throw new OracleBlockedError(
            "BLOCKED_RATE_LIMIT",
            "Segment Tracking API returned HTTP 429",
          );
        }
        const respText = await res.text();
        const safeText = respText
          .split(realKey)
          .join("<REDACTED>")
          .split(realBasic)
          .join("<REDACTED>");
        results.push({ status: res.status, body: parseJsonOrText(safeText) });
      }
      return results;
    },

    async *export(_window: TimeWindow, runId: string): AsyncIterable<StoredEvent> {
      const { state, credentials } = inspectStateDir();
      const scratch = state.projects?.projects.find(
        (p) => p.service === "segment" && p.role === "scratch",
      );
      if (!scratch || !isValidHttpsOrigin(scratch.export_host)) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          "Missing valid HTTPS origin export_host for segment/scratch in projects.json",
        );
      }
      const readToken = credentials.HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN;
      if (!readToken) {
        throw new OracleBlockedError(
          "BLOCKED_CREDENTIALS",
          "Missing HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN",
        );
      }

      const receiverBase = scratch.export_host.replace(/\/$/, "");
      const targetUrl = `${receiverBase}/events?run_id=${encodeURIComponent(runId)}`;

      let events: Record<string, unknown>[] = [];
      let succeededPolls = 0;
      let lastPollSucceeded = false;
      let lastPollErrorStatus = 0;
      let serverErrors = 0;

      // Always observe the full poll window so slower webhook deliveries or unexpected
      // duplicate deliveries are captured instead of stopping early on equal partial counts.
      for (const waitMs of pollDelaysMs) {
        if (waitMs > 0) await sleep(waitMs);
        lastPollSucceeded = false;
        let res: Response;
        try {
          res = await fetch(targetUrl, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${readToken}`,
              Accept: "application/json",
            },
          });
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Segment receiver network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.status === 401 || res.status === 403) {
          throw new OracleBlockedError(
            "BLOCKED_CREDENTIALS",
            `Segment receiver rejected read token with HTTP ${res.status}`,
          );
        }
        if (res.status === 429) {
          throw new OracleBlockedError("BLOCKED_RATE_LIMIT", "Segment receiver returned HTTP 429");
        }
        if (res.status >= 500) {
          serverErrors++;
          lastPollErrorStatus = res.status;
          if (serverErrors > 1) {
            throw new OracleBlockedError(
              "BLOCKED_ENV",
              `Segment receiver returned HTTP ${res.status} (${serverErrors} server errors)`,
            );
          }
          continue;
        }
        if (!res.ok) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Segment receiver query failed with HTTP ${res.status}`,
          );
        }
        succeededPolls++;
        lastPollSucceeded = true;
        const json = (await res.json()) as { events?: unknown[] };
        events = Array.isArray(json.events)
          ? json.events.filter((e): e is Record<string, unknown> => isRecord(e))
          : [];
      }

      if (succeededPolls === 0 || !lastPollSucceeded) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          succeededPolls === 0
            ? "Segment receiver query did not succeed on any poll attempt"
            : `Segment receiver final deadline poll failed with HTTP ${lastPollErrorStatus}; refusing stale partial snapshot`,
        );
      }

      for (const entry of events) {
        yield { raw: entry };
      }
    },

    summarizeStored(event: StoredEvent): NormalizedStoredSummary | null {
      if (!isRecord(event.raw)) return null;
      const wrapper = event.raw;
      const payload = isRecord(wrapper.payload) ? wrapper.payload : wrapper;

      const probeId =
        (typeof wrapper.probe_id === "string" && wrapper.probe_id.length > 0
          ? wrapper.probe_id
          : undefined) ?? readTagFromPayload(payload, "hapsu_probe_id");

      const eventId =
        (typeof payload.messageId === "string" && payload.messageId.length > 0
          ? payload.messageId
          : undefined) ??
        (typeof wrapper.message_id === "string" && wrapper.message_id.length > 0
          ? wrapper.message_id
          : undefined);

      const type = typeof payload.type === "string" ? payload.type.toLowerCase() : "";
      const eventName =
        type === "track"
          ? typeof payload.event === "string" && payload.event.length > 0
            ? payload.event
            : undefined
          : SEGMENT_TYPE_EVENT_NAMES[type];

      const distinctId =
        typeof payload.userId === "string" && payload.userId.length > 0
          ? payload.userId
          : typeof payload.anonymousId === "string" && payload.anonymousId.length > 0
            ? payload.anonymousId
            : undefined;

      const timestamp =
        typeof payload.timestamp === "string"
          ? payload.timestamp
          : typeof payload.originalTimestamp === "string"
            ? payload.originalTimestamp
            : typeof payload.receivedAt === "string"
              ? payload.receivedAt
              : null;

      return {
        probeId,
        eventId,
        eventName,
        distinctId,
        timestamp,
      };
    },
  };
}
