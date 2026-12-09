/**
 * Mixpanel Ingest Level 3 Oracle & Acceptance Probes (H5, design §6.2, §9, §9.1).
 *
 * Delivers the measurements Mixpanel Plan Decision 1 is waiting for:
 *   - Seconds vs float seconds vs milliseconds vs ISO-8601 timestamp handling
 *   - 6-day-old timestamp (/track 5-day window) and future timestamp
 *   - Duplicate `$insert_id` in one batch
 *   - Unknown token response (`verbose=1` vs quiet)
 *   - Malformed JSON body response
 *   - Empty `distinct_id` with `$user_id`
 *   - `$identify` storage shape
 *
 * Safety:
 *   - `send()` accepts ONLY role `"scratch"` or `"seeded"` (hard refusal on `"sample"`).
 *   - Export queries consume budget via `~/.local/state/hapsu-harness/ledger/mixpanel-scratch.json`
 *     and stop immediately on 429 or budget exhaustion (`BLOCKED_RATE_LIMIT`).
 *   - Real project tokens are substituted only inside the outgoing HTTP request body and never
 *     returned or logged.
 */
import { consumeProjectBudget, peekProjectBudget } from "../../cli/ledger.ts";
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
import { mixpanelManifest } from "../../protocols/index.ts";
import { renderMixpanel } from "../../protocols/mixpanel/render.ts";

const MIXPANEL_HOURLY_LIMIT = 55;
const PLACEHOLDER_TOKEN = "__HAPSU_MIXPANEL_PLACEHOLDER_TOKEN__";
const DELIBERATE_UNKNOWN_TOKEN = "00000000000000000000000000000000";

function basicAuth(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseJsonOrText(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function mutateSingleEvent(
  base: RawRequest,
  mutate: (events: Record<string, unknown>[]) => Record<string, unknown>[],
  overrides?: Partial<Pick<RawRequest, "query" | "path" | "headers">>,
): RawRequest {
  const parsed = JSON.parse(bytesToUtf8(base.body ?? new Uint8Array(0))) as Record<
    string,
    unknown
  >[];
  const next = mutate(parsed);
  return {
    ...base,
    ...overrides,
    body: utf8ToBytes(JSON.stringify(next)),
  };
}

/**
 * Value-pinned comparison table for Mixpanel Check A `diff` mode (brief §6.2 "Mixpanel responses",
 * issue #125 / I14). Covers the four comparable differences observed in H5 (`l3-mxamycy3`) as six
 * exact `(probeId, dimension, expectedVendor, expectedHapsu)` entries. Any other difference fails.
 */
export const MIXPANEL_COMPARISON_TABLE: readonly ComparisonTableRow[] = [
  {
    probeId: "unknown-token-verbose",
    dimension: "body_acceptance",
    expectedVendor: "accepted",
    expectedHapsu: "rejected",
    reason:
      'Mixpanel /track?verbose=1 answers unknown tokens with 200 { status: 1, error: null } and drops the event (H5 l3-mxamycy3); Hapsu answers 200 { status: 0, error: "invalid token" } so a misconfigured server SDK fails loudly',
    briefRef: "brief §6.2",
  },
  {
    probeId: "unknown-token-quiet",
    dimension: "body_acceptance",
    expectedVendor: "accepted",
    expectedHapsu: "rejected",
    reason:
      'Mixpanel /track (non-verbose) answers unknown tokens with 200 1 and drops the event (H5 l3-mxamycy3); Hapsu answers 200 { status: 0, error: "invalid token" } so a misconfigured server SDK fails loudly',
    briefRef: "brief §6.2",
  },
  {
    probeId: "time-old-6-days",
    dimension: "body_acceptance",
    expectedVendor: "rejected",
    expectedHapsu: "accepted",
    reason:
      "Mixpanel /track refuses timestamps more than 5 days old with 200 { status: 0 } (H5 l3-mxamycy3); Hapsu accepts events within its 30-day window",
    briefRef: "brief §6.2",
  },
  {
    probeId: "time-old-6-days",
    dimension: "kept_count",
    expectedVendor: 0,
    expectedHapsu: 1,
    reason:
      "Mixpanel /track drops events more than 5 days old (kept 0 in H5 l3-mxamycy3); Hapsu stores events within its 30-day window (emits 1)",
    briefRef: "brief §6.2",
  },
  {
    probeId: "duplicate-insert-id",
    dimension: "kept_count",
    expectedVendor: 1,
    expectedHapsu: 2,
    reason:
      "Mixpanel export held one row for two events sharing $insert_id (kept 1 in H5 l3-mxamycy3); Hapsu streams both rows under one event_id for query-time dedup (emits 2)",
    briefRef: "brief §6.2",
  },
  {
    probeId: "identify-event",
    dimension: "kept_count",
    expectedVendor: 0,
    expectedHapsu: 1,
    reason:
      "Mixpanel does not emit $identify as a raw event in /api/2.0/export (kept 0 in H5 l3-mxamycy3); Hapsu stores the $identify row alongside its identity edge (emits 1)",
    briefRef: "brief §6.2",
  },
];

export function createMixpanelOracle(options?: {
  readonly pollDelaysMs?: readonly number[] | undefined;
}): CheckAOracleExtension {
  const pollDelaysMs = options?.pollDelaysMs ?? [20_000, 30_000, 30_000, 30_000];
  return {
    comparisonTable: MIXPANEL_COMPARISON_TABLE,
    canaryProbeId: "baseline-seconds",

    classifyVendorAcceptance(sent: SendResult): "accepted" | "rejected" | "unknown" {
      if (sent.status < 200 || sent.status >= 300) return "rejected";
      if (sent.body === 1 || sent.body === "1") return "accepted";
      if (sent.body === 0 || sent.body === "0") return "rejected";
      if (typeof sent.body === "object" && sent.body !== null && "status" in sent.body) {
        const s = (sent.body as { status?: unknown }).status;
        if (s === 1) return "accepted";
        if (s === 0) return "rejected";
      }
      return "unknown";
    },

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
        (p) => p.service === "mixpanel" && p.role === "scratch",
      );
      if (!scratch) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `No mixpanel project with role "scratch" in ${state.projectsPath}`,
        };
      }
      const missing: string[] = [];
      if (!credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN) {
        missing.push("HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN");
      }
      if (!credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER) {
        missing.push("HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER");
      }
      if (!credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET) {
        missing.push("HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET");
      }
      if (missing.length > 0) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail: `Missing Mixpanel scratch credentials: ${missing.join(", ")}`,
        };
      }
      const budget = peekProjectBudget({
        stateDir: state.stateDir,
        service: "mixpanel",
        role: "scratch",
        limitPerHour: MIXPANEL_HOURLY_LIMIT,
        needed: pollDelaysMs.length,
      });
      if (!budget.ok) {
        return {
          ok: false,
          verdict: "BLOCKED_RATE_LIMIT",
          detail: `Mixpanel scratch export budget insufficient (${budget.remaining}/${budget.limitPerHour} remaining, need ${pollDelaysMs.length})`,
        };
      }
      return { ok: true, verdict: "PASS", detail: "Mixpanel scratch project & credentials ready" };
    },

    probes({ runId, now }): readonly Probe[] {
      const nowSec = Math.floor(now.getTime() / 1000);
      const makeBase = (probeId: string, eventName: string, extraProps?: Record<string, unknown>) =>
        renderMixpanel(
          [
            {
              kind: "track",
              name: eventName,
              user: `h5-user-${runId}`,
              properties: {
                hapsu_harness_run_id: runId,
                hapsu_probe_id: probeId,
                ...(extraProps ?? {}),
              },
            },
          ],
          { key: PLACEHOLDER_TOKEN, now, eventIds: [`${runId}-${probeId}`] },
        );

      const probes: Probe[] = [
        {
          id: "baseline-seconds",
          description: "Valid event with integer Unix seconds timestamp",
          request: mutateSingleEvent(makeBase("baseline-seconds", "h5_baseline_sec"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.time = nowSec - 10;
            return evs;
          }),
        },
        {
          id: "time-float-seconds",
          description: "Event with float Unix seconds timestamp (Web/Python SDK shape)",
          request: mutateSingleEvent(makeBase("time-float-seconds", "h5_float_sec"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.time = Number((now.getTime() / 1000 - 9.456).toFixed(3));
            return evs;
          }),
        },
        {
          id: "time-milliseconds",
          description: "Event with integer Unix milliseconds timestamp (RN SDK shape)",
          request: mutateSingleEvent(makeBase("time-milliseconds", "h5_time_ms"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.time = now.getTime() - 8_000;
            return evs;
          }),
        },
        {
          id: "time-iso-string",
          description: "Event with ISO-8601 string timestamp",
          request: mutateSingleEvent(makeBase("time-iso-string", "h5_time_iso"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.time = new Date(now.getTime() - 7_000).toISOString();
            return evs;
          }),
        },
        {
          id: "time-old-6-days",
          description: "Event dated 6 days ago (outside /track documented 5-day window)",
          request: mutateSingleEvent(makeBase("time-old-6-days", "h5_old_6d"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.time = nowSec - 6 * 86_400;
            return evs;
          }),
        },
        {
          id: "time-future-1-hour",
          description: "Event dated 1 hour in the future",
          request: mutateSingleEvent(makeBase("time-future-1-hour", "h5_future_1h"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.time = nowSec + 3_600;
            return evs;
          }),
        },
        {
          id: "duplicate-insert-id",
          description: "Batch of 2 events carrying the exact same $insert_id",
          request: mutateSingleEvent(
            makeBase("duplicate-insert-id", "h5_dup_event", { seq: 1 }),
            (evs) => {
              const first = evs[0] as Record<string, unknown>;
              const second = {
                ...first,
                properties: { ...(first.properties as Record<string, unknown>), seq: 2 },
              };
              return [first, second];
            },
          ),
        },
        {
          id: "unknown-token-verbose",
          description: "POST /track?verbose=1 with an unknown 32-hex project token (Decision 1)",
          request: renderMixpanel(
            [
              {
                kind: "track",
                name: "h5_unknown_token_verbose",
                user: `h5-user-${runId}`,
                properties: {
                  hapsu_harness_run_id: runId,
                  hapsu_probe_id: "unknown-token-verbose",
                },
              },
            ],
            { key: DELIBERATE_UNKNOWN_TOKEN, now, eventIds: [`${runId}-unknown-verbose`] },
          ),
        },
        {
          id: "unknown-token-quiet",
          description:
            "POST /track (no verbose=1) with an unknown 32-hex project token (Decision 1)",
          request: {
            ...renderMixpanel(
              [
                {
                  kind: "track",
                  name: "h5_unknown_token_quiet",
                  user: `h5-user-${runId}`,
                  properties: {
                    hapsu_harness_run_id: runId,
                    hapsu_probe_id: "unknown-token-quiet",
                  },
                },
              ],
              { key: DELIBERATE_UNKNOWN_TOKEN, now, eventIds: [`${runId}-unknown-quiet`] },
            ),
            query: "",
          },
        },
        {
          id: "malformed-json-verbose",
          description: "POST /track?verbose=1 with malformed JSON body (Decision 1)",
          request: {
            method: "POST",
            path: "/track",
            query: "verbose=1",
            headers: { "content-type": "application/json", accept: "text/plain" },
            body: utf8ToBytes("{not-valid-json"),
          },
        },
        {
          id: "empty-distinct-id",
          description: "Server event with empty distinct_id and $user_id set (mixpanel-plan §2.3)",
          request: mutateSingleEvent(makeBase("empty-distinct-id", "h5_empty_did"), (evs) => {
            const props = evs[0]?.properties as Record<string, unknown>;
            props.distinct_id = "";
            props.$user_id = `h5-uid-${runId}`;
            return evs;
          }),
        },
        {
          id: "identify-event",
          description: "$identify event linking $anon_distinct_id -> distinct_id",
          request: renderMixpanel(
            [
              {
                kind: "identify",
                user: `h5-user-${runId}`,
                anonymousId: `$device:h5-anon-${runId}`,
                properties: {
                  hapsu_harness_run_id: runId,
                  hapsu_probe_id: "identify-event",
                },
              },
            ],
            { key: PLACEHOLDER_TOKEN, now, eventIds: [`${runId}-identify`] },
          ),
        },
      ];

      return probes;
    },

    toLocalHapsuRequest(probe: Probe): RawRequest {
      const localKey = mixpanelManifest.wire.fakeKeys.python;
      if (!localKey || !probe.request.body) return probe.request;
      const text = bytesToUtf8(probe.request.body);
      const replaced = text.split(PLACEHOLDER_TOKEN).join(localKey);
      return { ...probe.request, body: utf8ToBytes(replaced) };
    },

    async send(
      requests: readonly RawRequest[],
      role: "scratch" | "seeded",
    ): Promise<readonly SendResult[]> {
      if (role !== "scratch" && role !== "seeded") {
        throw new Error(`SAFETY REFUSAL: Mixpanel oracle send() rejected role "${String(role)}"`);
      }
      const { state, credentials } = inspectStateDir();
      const project = state.projects?.projects.find(
        (p) => p.service === "mixpanel" && p.role === role,
      );
      if (!project) {
        throw new Error(`No Mixpanel project configured for role "${role}"`);
      }
      const realToken =
        role === "scratch"
          ? credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN
          : credentials.HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN;
      if (!realToken) {
        throw new Error(`Missing Mixpanel ingest token for role "${role}"`);
      }

      const host = project.host.replace(/\/$/, "");
      const results: SendResult[] = [];

      for (const req of requests) {
        const rawText = req.body ? bytesToUtf8(req.body) : "";
        // Substitute ONLY our placeholder token (leave DELIBERATE_UNKNOWN_TOKEN untouched!).
        const outgoingText = rawText.split(PLACEHOLDER_TOKEN).join(realToken);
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
            `Mixpanel ingest request failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.status === 429) {
          throw new OracleBlockedError("BLOCKED_RATE_LIMIT", "Mixpanel ingest returned HTTP 429");
        }
        const respText = await res.text();
        const safeText = respText.split(realToken).join("<REDACTED>");
        results.push({
          status: res.status,
          body: parseJsonOrText(safeText),
        });
      }
      return results;
    },

    async *export(window: TimeWindow, runId: string): AsyncIterable<StoredEvent> {
      const { state, credentials } = inspectStateDir();
      const scratch = state.projects?.projects.find(
        (p) => p.service === "mixpanel" && p.role === "scratch",
      );
      if (!scratch) throw new Error("Missing mixpanel/scratch project in projects.json");
      const user = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER;
      const secret = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET;
      if (!user || !secret) throw new Error("Missing Mixpanel scratch service account credentials");

      const exportHost = (scratch.export_host ?? "https://data.mixpanel.com").replace(/\/$/, "");
      const fromDate = utcDay(new Date(window.from.getTime() - 7 * 86_400_000));
      const today = utcDay(new Date());
      const requestedTo = utcDay(window.to);
      const toDate = requestedTo.localeCompare(today) > 0 ? today : requestedTo;

      let matched: Record<string, unknown>[] = [];
      let prevCount = -1;
      let succeededPolls = 0;
      let serverErrors = 0;
      // Bounded poll schedule (stops immediately on 401/403/429/budget or >1 transient 5xx).
      for (const waitMs of pollDelaysMs) {
        if (waitMs > 0) await sleep(waitMs);
        const budget = consumeProjectBudget({
          stateDir: state.stateDir,
          service: "mixpanel",
          role: "scratch",
          limitPerHour: MIXPANEL_HOURLY_LIMIT,
          op: `h5-export:${runId}`,
        });
        if (!budget.ok) {
          throw new OracleBlockedError(
            "BLOCKED_RATE_LIMIT",
            "Mixpanel scratch hourly export budget exhausted",
          );
        }
        const params = new URLSearchParams({
          project_id: scratch.project_id,
          from_date: fromDate,
          to_date: toDate,
        });
        let res: Response;
        try {
          res = await fetch(`${exportHost}/api/2.0/export?${params.toString()}`, {
            method: "GET",
            headers: { Authorization: basicAuth(user, secret), Accept: "text/plain" },
          });
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Mixpanel export network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.status === 401 || res.status === 403) {
          throw new OracleBlockedError(
            "BLOCKED_CREDENTIALS",
            `Mixpanel export rejected credentials with HTTP ${res.status}`,
          );
        }
        if (res.status === 429) {
          throw new OracleBlockedError(
            "BLOCKED_RATE_LIMIT",
            "Mixpanel returned HTTP 429 during H5 export",
          );
        }
        if (res.status >= 500) {
          serverErrors++;
          if (serverErrors > 1) {
            throw new OracleBlockedError(
              "BLOCKED_ENV",
              `Mixpanel export returned HTTP ${res.status} (${serverErrors} server errors)`,
            );
          }
          continue; // tolerate at most one transient LB 5xx
        }
        if (!res.ok) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Mixpanel export failed with HTTP ${res.status}`,
          );
        }
        succeededPolls++;
        const text = await res.text();
        const current: Record<string, unknown>[] = [];
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as {
              event?: string;
              properties?: Record<string, unknown>;
            };
            if (parsed.properties?.hapsu_harness_run_id === runId) {
              current.push(parsed as Record<string, unknown>);
            }
          } catch {
            // skip malformed line
          }
        }
        matched = current;
        // Stop early once events arrived and stabilized across two consecutive polls.
        if (matched.length > 0 && matched.length === prevCount) break;
        prevCount = matched.length;
      }

      if (succeededPolls === 0) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          "Mixpanel export did not succeed on any poll attempt",
        );
      }

      for (const raw of matched) {
        yield { raw };
      }
    },

    summarizeStored(event: StoredEvent): NormalizedStoredSummary | null {
      const rec = event.raw as { event?: string; properties?: Record<string, unknown> };
      const props = rec.properties ?? {};
      return {
        probeId: typeof props.hapsu_probe_id === "string" ? props.hapsu_probe_id : undefined,
        eventId: typeof props.$insert_id === "string" ? props.$insert_id : undefined,
        eventName: typeof rec.event === "string" ? rec.event : undefined,
        distinctId: typeof props.distinct_id === "string" ? props.distinct_id : undefined,
        timestamp:
          typeof props.time === "number" || typeof props.time === "string" ? props.time : null,
        extra: {
          seq: props.seq,
          $user_id: props.$user_id,
          $device_id: props.$device_id,
          $anon_distinct_id: props.$anon_distinct_id,
          mp_processing_time_ms: props.mp_processing_time_ms,
        },
      };
    },
  };
}
