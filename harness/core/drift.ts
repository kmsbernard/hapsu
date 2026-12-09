// Pure Web-Standard normalized SDK drift comparison engine (H7, design §11, Decision 5).
// ZERO `node:*` imports and ZERO hardcoded protocol/vendor/SDK names.

export type DriftVerdict =
  | "NO_NEW_VERSION"
  | "COMPATIBLE"
  | "COMPATIBLE_WITH_ADDITIONS"
  | "NEEDS_REVIEW"
  | "BROKEN"
  | "NATIVE_UPDATE_DUE"
  | "UPDATE_AVAILABLE"
  | "CHECK_ERROR"
  | "NOT_MONITORED";

export type JsonValueType = "string" | "number" | "boolean" | "object" | "array" | "null";

export interface NormalizedEventPayload {
  readonly callType: string;
  readonly json: unknown;
}

export interface NormalizedWireRequest {
  readonly method: string;
  readonly path: string;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly scenario?: string | undefined;
  readonly callType?: string | undefined;
  readonly json?: unknown;
  /** Optional parsed HTTP response body (from recorded fixture or offline Worker replay). */
  readonly responseBody?: unknown;
  /** Optional per-event payload projections for batched requests (kept separate from HTTP request counts). */
  readonly eventPayloads?: readonly NormalizedEventPayload[] | undefined;
}

export interface NormalizedCanonicalRow {
  readonly callType: string;
  readonly event_kind: string;
  readonly platform: string;
  readonly time_basis: string;
  readonly distinct_id_kind: string;
  readonly context?: Readonly<Record<string, unknown>> | undefined;
}

export type RetryAttemptClass = "single" | "retried" | "exhausted";

export interface NormalizedFaultOutcome {
  readonly faultId: string;
  readonly attemptClass: RetryAttemptClass;
  readonly delivered: boolean;
  /** Whether a server-supplied Retry-After header was honored (null if not applicable). */
  readonly retryAfterHonored: boolean | null;
}

export interface NormalizedRecordingSnapshot {
  readonly requests: readonly NormalizedWireRequest[];
  readonly rows: readonly NormalizedCanonicalRow[];
  readonly rejectedCount: number;
  readonly faults?: readonly NormalizedFaultOutcome[] | undefined;
  /** Optional explicit list of recorded scenario names for scenario-coverage alignment checks. */
  readonly scenarios?: readonly string[] | undefined;
}

export interface ScenarioCoverageAlignment {
  readonly aligned: boolean;
  readonly baselineScenarios: readonly string[];
  readonly candidateScenarios: readonly string[];
  readonly sharedScenarios: readonly string[];
  readonly missingInCandidate: readonly string[];
  readonly extraInCandidate: readonly string[];
  readonly baselineCoverageRatio: number;
}

export interface WorkerReplaySummary {
  readonly replayedFixtures: number;
  readonly adaptedFixtures: number;
  readonly unadaptedFixtures: number;
  readonly rowsProduced: number;
  readonly rejectedCount: number;
}

export interface DriftDiffItem {
  readonly category:
    | "route"
    | "unknown_request"
    | "header"
    | "json_key"
    | "json_type"
    | "response"
    | "canonical_row"
    | "context_key"
    | "fault"
    | "scenario_coverage"
    | "rejected_or_lost";
  readonly severity: "addition" | "review" | "breaking";
  readonly detail: string;
}

export interface NormalizedDriftComparison {
  readonly verdict: "COMPATIBLE" | "COMPATIBLE_WITH_ADDITIONS" | "NEEDS_REVIEW" | "BROKEN";
  readonly diffs: readonly DriftDiffItem[];
  readonly scenarioAlignment: ScenarioCoverageAlignment;
}

export interface SenderDriftResult {
  readonly protocol: string;
  readonly sender: string;
  readonly runtime: string;
  readonly package?: string | undefined;
  readonly pinnedVersion: string;
  readonly latestVersion: string | null;
  readonly verdict: DriftVerdict;
  readonly detail: string;
  readonly diffs: readonly DriftDiffItem[];
  readonly baselineSource?: "committed" | "same-pin-fresh" | "custom-dir" | undefined;
  readonly scenarioAlignment?: ScenarioCoverageAlignment | undefined;
  readonly committedSamePinAlignment?: ScenarioCoverageAlignment | undefined;
  readonly workerReplay?: WorkerReplaySummary | undefined;
}

export interface DriftReport {
  readonly schema_version: 1;
  readonly checked_at: string;
  readonly needsIssue: boolean;
  readonly results: readonly SenderDriftResult[];
}

/** Headers that naturally vary between runs and must never trigger drift. */
const IGNORED_HEADERS = new Set([
  "date",
  "content-length",
  "etag",
  "host",
  "connection",
  "keep-alive",
  "x-request-id",
  "x-correlation-id",
  "x-amzn-trace-id",
  "cf-ray",
]);

function jsonTypeOf(value: unknown): JsonValueType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return t;
  return "object";
}

/**
 * Collects JSON key paths and their observed value types, ignoring all leaf values so
 * UUIDs, timestamps, version strings, session IDs, and anonymous IDs never cause noise (§11).
 */
export function collectJsonKeyTypes(
  value: unknown,
  prefix = "",
  out: Map<string, Set<JsonValueType>> = new Map(),
): Map<string, Set<JsonValueType>> {
  if (value === null || typeof value !== "object") {
    if (prefix) {
      let set = out.get(prefix);
      if (!set) {
        set = new Set();
        out.set(prefix, set);
      }
      set.add(jsonTypeOf(value));
    }
    return out;
  }

  if (Array.isArray(value)) {
    if (prefix) {
      let set = out.get(prefix);
      if (!set) {
        set = new Set();
        out.set(prefix, set);
      }
      set.add("array");
    }
    const itemPrefix = prefix ? `${prefix}[]` : "[]";
    for (const item of value) {
      collectJsonKeyTypes(item, itemPrefix, out);
    }
    return out;
  }

  if (prefix) {
    let set = out.get(prefix);
    if (!set) {
      set = new Set();
      out.set(prefix, set);
    }
    set.add("object");
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    collectJsonKeyTypes(v, next, out);
  }
  return out;
}

export function classifyRetryAttempts(attempts: number, delivered: boolean): RetryAttemptClass {
  if (attempts <= 1) return "single";
  return delivered ? "retried" : "exhausted";
}

/**
 * Extracts sorted unique scenario names from a snapshot (using `snapshot.scenarios` when
 * supplied, otherwise collecting non-empty `req.scenario` fields).
 */
export function extractSnapshotScenarios(snapshot: NormalizedRecordingSnapshot): readonly string[] {
  const out = new Set<string>();
  if (snapshot.scenarios && snapshot.scenarios.length > 0) {
    for (const s of snapshot.scenarios) {
      const trimmed = s.trim();
      if (trimmed.length > 0) out.add(trimmed);
    }
  } else {
    for (const req of snapshot.requests) {
      const trimmed = req.scenario?.trim();
      if (trimmed && trimmed.length > 0) out.add(trimmed);
    }
  }
  return [...out].sort();
}

/**
 * Checks scenario-coverage alignment between a baseline snapshot and a candidate snapshot.
 * Used both on same-pin fresh recordings (to verify recorder coverage against baseline)
 * and on pinned-vs-candidate comparisons (to catch dropped or unaligned scenarios).
 */
export function checkScenarioCoverageAlignment(
  baseline: NormalizedRecordingSnapshot,
  candidate: NormalizedRecordingSnapshot,
): ScenarioCoverageAlignment {
  const baselineScenarios = extractSnapshotScenarios(baseline);
  const candidateScenarios = extractSnapshotScenarios(candidate);
  const baseSet = new Set(baselineScenarios);
  const candSet = new Set(candidateScenarios);

  const sharedScenarios = baselineScenarios.filter((s) => candSet.has(s));
  const missingInCandidate = baselineScenarios.filter((s) => !candSet.has(s));
  const extraInCandidate = candidateScenarios.filter((s) => !baseSet.has(s));
  const baselineCoverageRatio =
    baselineScenarios.length === 0 ? 1 : sharedScenarios.length / baselineScenarios.length;
  const aligned = missingInCandidate.length === 0 && extraInCandidate.length === 0;

  return {
    aligned,
    baselineScenarios,
    candidateScenarios,
    sharedScenarios,
    missingInCandidate,
    extraInCandidate,
    baselineCoverageRatio,
  };
}

function parseRetryAfterSeconds(raw: unknown, faultId: string): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const idMatch = /retry-after-(\d+(?:\.\d+)?)s\b/i.exec(faultId);
  if (idMatch?.[1]) {
    const parsed = Number(idMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Canonicalizes a response body for drift comparison: sorts object keys recursively and
 * normalizes volatile UUID/ISO-timestamp string values while preserving booleans, numbers,
 * null, keys, and semantic status/error strings.
 */
export function normalizeResponseBody(value: unknown): string {
  const canonicalize = (v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    if (typeof v === "string") {
      if (UUID_RE.test(v)) return "<uuid>";
      if (ISO_TS_RE.test(v)) return "<timestamp>";
      return v;
    }
    if (typeof v === "number" || typeof v === "boolean") return v;
    if (Array.isArray(v)) return v.map(canonicalize);
    if (typeof v === "object") {
      const obj = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(obj).sort()) {
        sorted[k] = canonicalize(obj[k]);
      }
      return sorted;
    }
    return String(v);
  };
  return JSON.stringify(canonicalize(value));
}

function isErrorLikeResponseBody(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.success === false) return true;
  if (obj.status === 0) return true;
  if (typeof obj.error === "string" && obj.error.length > 0) return true;
  return false;
}

/**
 * Determines whether a fault scenario honored every applicable `Retry-After` interval within
 * the tolerance band (>= 80%). Distinguishes first-only / transient plans (only the first
 * response carried `Retry-After`) from persistent plans (every fault response carried it).
 */
function evaluateRetryAfterHonored(
  faultId: string,
  raw: Record<string, unknown>,
  attempts: number,
  statuses: readonly number[],
  retryAfterSec: number,
): boolean {
  if (attempts <= 1) return false;
  const minDelay = retryAfterSec * 0.8;

  const mode = typeof raw.mode === "string" ? raw.mode.toLowerCase() : "";
  const plannedAttempts =
    typeof raw.planned_attempts === "number" && Number.isFinite(raw.planned_attempts)
      ? raw.planned_attempts
      : null;
  const isFirstOnly =
    mode === "transient" ||
    plannedAttempts === 1 ||
    /(?:^|[-_])(first-only|transient)(?:$|[-_])/i.test(faultId);
  const maxPlannedFaults = isFirstOnly
    ? 1
    : plannedAttempts !== null && plannedAttempts > 0
      ? plannedAttempts
      : Infinity;

  const expectedFaultStatus =
    typeof raw.status === "number" && Number.isFinite(raw.status) ? raw.status : null;
  const retryCount = attempts - 1;
  const applicableIndices: number[] = [];

  for (let i = 0; i < retryCount; i++) {
    if (applicableIndices.length >= maxPlannedFaults) break;
    if (statuses.length > i) {
      const st = statuses[i] as number;
      const matchesFault =
        expectedFaultStatus !== null ? st === expectedFaultStatus : st === 429 || st === 503;
      if (matchesFault) applicableIndices.push(i);
    } else {
      applicableIndices.push(i);
    }
  }

  if (applicableIndices.length === 0) return false;

  if (Array.isArray(raw.delays_s)) {
    const numericDelays = raw.delays_s.filter(
      (d): d is number => typeof d === "number" && Number.isFinite(d),
    );
    if (numericDelays.length < retryCount) return false;
    return applicableIndices.every((idx) => {
      const delay = numericDelays[idx];
      return delay !== undefined && delay >= minDelay;
    });
  }

  if (typeof raw.elapsed_ms === "number" && Number.isFinite(raw.elapsed_ms)) {
    return raw.elapsed_ms >= retryAfterSec * 800 * applicableIndices.length;
  }

  return false;
}

/**
 * Normalizes fault/retry scenario entries from a recorder or contract JSON report
 * (`fault_scenarios` array or flat `retry_table` map) into protocol-agnostic
 * `NormalizedFaultOutcome` items (§11). Every applicable `Retry-After` interval is checked
 * inside a tolerance band (>= 80%).
 */
export function normalizeFaultScenarios(report: unknown): readonly NormalizedFaultOutcome[] {
  if (typeof report !== "object" || report === null || Array.isArray(report)) return [];
  const obj = report as Record<string, unknown>;
  const byId = new Map<string, NormalizedFaultOutcome>();

  const ingestScenario = (faultId: string, raw: Record<string, unknown>) => {
    const attempts =
      typeof raw.attempts === "number" && Number.isFinite(raw.attempts) ? raw.attempts : 0;
    const statuses = Array.isArray(raw.statuses)
      ? raw.statuses.filter((s): s is number => typeof s === "number")
      : [];
    const delivered =
      typeof raw.delivered === "boolean"
        ? raw.delivered
        : typeof raw.outcome === "string"
          ? raw.outcome === "delivered"
          : statuses.some((s) => s >= 200 && s < 300);

    const retryAfterSec = parseRetryAfterSeconds(raw.retry_after, faultId);
    const retryAfterHonored =
      retryAfterSec === null
        ? null
        : evaluateRetryAfterHonored(faultId, raw, attempts, statuses, retryAfterSec);

    byId.set(faultId, {
      faultId,
      attemptClass: classifyRetryAttempts(attempts, delivered),
      delivered,
      retryAfterHonored,
    });
  };

  if (Array.isArray(obj.fault_scenarios) && obj.fault_scenarios.length > 0) {
    for (const item of obj.fault_scenarios) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!id) continue;
      ingestScenario(id, rec);
    }
  } else if (
    typeof obj.retry_table === "object" &&
    obj.retry_table !== null &&
    !Array.isArray(obj.retry_table)
  ) {
    for (const [key, val] of Object.entries(obj.retry_table as Record<string, unknown>)) {
      if (typeof val !== "object" || val === null || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (typeof rec.attempts === "number") {
        ingestScenario(key, rec);
      }
    }
  }

  return [...byId.values()].sort((a, b) => a.faultId.localeCompare(b.faultId));
}

/**
 * Compares a committed fixture snapshot against a candidate SDK version snapshot after
 * normalization (§11). Ignores UUIDs, timestamps, version strings, session/anonymous IDs,
 * and timing jitter.
 */
export function compareRecordingsNormalized(
  committed: NormalizedRecordingSnapshot,
  candidate: NormalizedRecordingSnapshot,
): NormalizedDriftComparison {
  const diffs: DriftDiffItem[] = [];

  // 0. Scenario-coverage alignment (baseline vs candidate scenarios).
  const scenarioAlignment = checkScenarioCoverageAlignment(committed, candidate);
  if (
    scenarioAlignment.baselineScenarios.length > 0 ||
    scenarioAlignment.candidateScenarios.length > 0
  ) {
    for (const missing of scenarioAlignment.missingInCandidate) {
      diffs.push({
        category: "scenario_coverage",
        severity: "breaking",
        detail: `Baseline scenario missing in candidate: ${missing}`,
      });
    }
    for (const extra of scenarioAlignment.extraInCandidate) {
      diffs.push({
        category: "scenario_coverage",
        severity: "review",
        detail: `Extra scenario in candidate not in baseline: ${extra}`,
      });
    }
  }

  // 1. New/increased rejected ingest requests or lost/inflated rows (comparing a faults
  //    snapshot with itself must remain COMPATIBLE, B1 & N20).
  const committedRejectedReqs = committed.requests.filter(
    (r) => r.routeKind === "ingest" && r.status >= 400,
  );
  const candidateRejectedReqs = candidate.requests.filter(
    (r) => r.routeKind === "ingest" && r.status >= 400,
  );
  if (candidateRejectedReqs.length > committedRejectedReqs.length) {
    diffs.push({
      category: "rejected_or_lost",
      severity: "breaking",
      detail: `Candidate ingest rejections increased (${committedRejectedReqs.length} -> ${candidateRejectedReqs.length})`,
    });
  }
  if (candidate.rejectedCount > committed.rejectedCount) {
    diffs.push({
      category: "rejected_or_lost",
      severity: "breaking",
      detail: `Rejected row count increased (${committed.rejectedCount} -> ${candidate.rejectedCount})`,
    });
  }
  if (candidate.rows.length < committed.rows.length) {
    diffs.push({
      category: "rejected_or_lost",
      severity: "breaking",
      detail: `Normalized row count dropped (${committed.rows.length} -> ${candidate.rows.length})`,
    });
  } else if (candidate.rows.length > committed.rows.length) {
    diffs.push({
      category: "canonical_row",
      severity: "review",
      detail: `Normalized row count increased (${committed.rows.length} -> ${candidate.rows.length})`,
    });
  }

  // 2. Unknown requests -> NEEDS_REVIEW (or BROKEN if ingest also failed above).
  const committedUnknown = committed.requests.filter((r) => r.routeKind === "unknown");
  const candidateUnknown = candidate.requests.filter((r) => r.routeKind === "unknown");
  if (candidateUnknown.length > committedUnknown.length) {
    const paths = [...new Set(candidateUnknown.map((r) => `${r.method.toUpperCase()} ${r.path}`))];
    diffs.push({
      category: "unknown_request",
      severity: "review",
      detail: `New unknown request(s): ${paths.sort().join(", ")}`,
    });
  }

  // 3. Routes (method + path).
  const routeKey = (r: NormalizedWireRequest) => `${r.method.toUpperCase()} ${r.path}`;
  const committedRoutes = new Set(committed.requests.map(routeKey));
  const candidateRoutes = new Set(candidate.requests.map(routeKey));
  for (const r of committedRoutes) {
    if (!candidateRoutes.has(r)) {
      diffs.push({
        category: "route",
        severity: "breaking",
        detail: `Route disappeared: ${r}`,
      });
    }
  }
  for (const r of candidateRoutes) {
    if (!committedRoutes.has(r)) {
      diffs.push({
        category: "route",
        severity: "review",
        detail: `New route observed: ${r}`,
      });
    }
  }

  // 3b. Exact HTTP response status & normalized response body parity scoped by
  //     (scenario, method, path) so rebatching within a scenario stays equivalent while
  //     cross-scenario status or error-body swaps on the same endpoint are caught.
  const scenarioOfReq = (r: NormalizedWireRequest): string => {
    const explicit = r.scenario?.trim();
    if (explicit) return explicit;
    if (r.callType) {
      const colon = r.callType.indexOf(":");
      return colon === -1 ? r.callType : r.callType.slice(0, colon);
    }
    return "";
  };
  const responseScopeKey = (r: NormalizedWireRequest): string => {
    const scenario = scenarioOfReq(r);
    return scenario ? `${scenario}\0${routeKey(r)}` : routeKey(r);
  };
  const formatScopeLabel = (scopeKey: string): string => {
    const sep = scopeKey.indexOf("\0");
    if (sep === -1) return scopeKey;
    return `[${scopeKey.slice(0, sep)}] ${scopeKey.slice(sep + 1)}`;
  };
  const collectStatusesByScope = (reqs: readonly NormalizedWireRequest[]) => {
    const map = new Map<string, Set<number>>();
    for (const r of reqs) {
      const key = responseScopeKey(r);
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(r.status);
    }
    return map;
  };
  const baseStatuses = collectStatusesByScope(committed.requests);
  const candStatuses = collectStatusesByScope(candidate.requests);
  for (const [scopeKey, baseSet] of baseStatuses) {
    const candSet = candStatuses.get(scopeKey);
    if (!candSet) continue;
    const baseSorted = [...baseSet].sort((a, b) => a - b);
    const candSorted = [...candSet].sort((a, b) => a - b);
    if (baseSorted.join(",") !== candSorted.join(",")) {
      const addedError = candSorted.some((s) => s >= 400 && !baseSet.has(s));
      const lostAllSuccess =
        baseSorted.some((s) => s >= 200 && s < 300) && !candSorted.some((s) => s >= 200 && s < 300);
      diffs.push({
        category: "response",
        severity: addedError || lostAllSuccess ? "breaking" : "review",
        detail: `Response status changed on ${formatScopeLabel(scopeKey)}: [${baseSorted.join(", ")}] -> [${candSorted.join(", ")}]`,
      });
    }
  }

  const collectBodiesByScopeStatus = (reqs: readonly NormalizedWireRequest[]) => {
    const map = new Map<
      string,
      {
        readonly scopeKey: string;
        readonly status: number;
        readonly bodies: Set<string>;
        hasErrorBody: boolean;
      }
    >();
    for (const r of reqs) {
      if (r.responseBody === undefined) continue;
      const scopeKey = responseScopeKey(r);
      const key = `${scopeKey}\0${r.status}`;
      let entry = map.get(key);
      if (!entry) {
        entry = { scopeKey, status: r.status, bodies: new Set(), hasErrorBody: false };
        map.set(key, entry);
      }
      entry.bodies.add(normalizeResponseBody(r.responseBody));
      if (isErrorLikeResponseBody(r.responseBody)) entry.hasErrorBody = true;
    }
    return map;
  };
  const baseBodies = collectBodiesByScopeStatus(committed.requests);
  const candBodies = collectBodiesByScopeStatus(candidate.requests);
  for (const [key, baseEntry] of baseBodies) {
    const candEntry = candBodies.get(key);
    if (!candEntry) continue;
    const baseSorted = [...baseEntry.bodies].sort();
    const candSorted = [...candEntry.bodies].sort();
    if (baseSorted.join(" | ") !== candSorted.join(" | ")) {
      const introducedError = candEntry.hasErrorBody && !baseEntry.hasErrorBody;
      diffs.push({
        category: "response",
        severity: introducedError ? "breaking" : "review",
        detail: `Response body changed on ${formatScopeLabel(baseEntry.scopeKey)} (HTTP ${baseEntry.status}): ${baseSorted.join(" | ")} -> ${candSorted.join(" | ")}`,
      });
    }
  }

  // 4. Headers (normalized lowercase key sets + semantic values for content-type/encoding, N20).
  const SEMANTIC_VALUE_HEADERS = new Set(["content-type", "content-encoding"]);
  const headerKeys = (reqs: readonly NormalizedWireRequest[]) => {
    const out = new Set<string>();
    for (const r of reqs) {
      for (const k of Object.keys(r.headers)) {
        const lower = k.toLowerCase();
        if (!IGNORED_HEADERS.has(lower)) out.add(lower);
      }
    }
    return out;
  };
  const headerValues = (reqs: readonly NormalizedWireRequest[], headerName: string) => {
    const vals = new Set<string>();
    for (const r of reqs) {
      if (r.routeKind !== "ingest") continue;
      for (const [k, v] of Object.entries(r.headers)) {
        if (k.toLowerCase() === headerName) {
          vals.add(v.split(";")[0]?.trim().toLowerCase() ?? "");
        }
      }
    }
    return [...vals].sort().join("|");
  };
  const committedHeaders = headerKeys(committed.requests);
  const candidateHeaders = headerKeys(candidate.requests);
  for (const h of committedHeaders) {
    if (!candidateHeaders.has(h)) {
      diffs.push({
        category: "header",
        severity: "review",
        detail: `Header removed: ${h}`,
      });
    }
  }
  for (const h of candidateHeaders) {
    if (!committedHeaders.has(h)) {
      diffs.push({
        category: "header",
        severity: SEMANTIC_VALUE_HEADERS.has(h) ? "review" : "addition",
        detail: `New header observed: ${h}`,
      });
    }
  }
  for (const sh of SEMANTIC_VALUE_HEADERS) {
    const baseVal = headerValues(committed.requests, sh);
    const candVal = headerValues(candidate.requests, sh);
    if (baseVal && candVal && baseVal !== candVal) {
      diffs.push({
        category: "header",
        severity: "review",
        detail: `Header value changed for ${sh}: "${baseVal}" -> "${candVal}"`,
      });
    }
  }

  // 5. JSON key paths and value types per call type.
  const collectByCallType = (reqs: readonly NormalizedWireRequest[]) => {
    const byType = new Map<string, Map<string, Set<JsonValueType>>>();
    const record = (callType: string, json: unknown) => {
      if (json === undefined || json === null) return;
      let map = byType.get(callType);
      if (!map) {
        map = new Map();
        byType.set(callType, map);
      }
      collectJsonKeyTypes(json, "", map);
    };
    for (const r of reqs) {
      record(r.callType ?? `${r.method.toUpperCase()} ${r.path}`, r.json);
      for (const ep of r.eventPayloads ?? []) {
        record(ep.callType, ep.json);
      }
    }
    return byType;
  };
  const committedJson = collectByCallType(committed.requests);
  const candidateJson = collectByCallType(candidate.requests);

  for (const [callType, baseKeys] of committedJson) {
    const candKeys = candidateJson.get(callType) ?? new Map<string, Set<JsonValueType>>();
    for (const [keyPath, baseTypes] of baseKeys) {
      const candTypes = candKeys.get(keyPath);
      if (!candTypes) {
        diffs.push({
          category: "json_key",
          severity: "breaking",
          detail: `[${callType}] JSON key path removed: ${keyPath}`,
        });
        continue;
      }
      const baseSorted = [...baseTypes].sort().join("|");
      const candSorted = [...candTypes].sort().join("|");
      if (baseSorted !== candSorted) {
        diffs.push({
          category: "json_type",
          severity: "breaking",
          detail: `[${callType}] JSON value type changed at ${keyPath}: ${baseSorted} -> ${candSorted}`,
        });
      }
    }
  }
  for (const [callType, candKeys] of candidateJson) {
    const baseKeys = committedJson.get(callType) ?? new Map<string, Set<JsonValueType>>();
    for (const keyPath of candKeys.keys()) {
      if (!baseKeys.has(keyPath)) {
        diffs.push({
          category: "json_key",
          severity: "addition",
          detail: `[${callType}] New JSON key path: ${keyPath}`,
        });
      }
    }
  }

  // 6. Canonical row columns (`event_kind`, `platform`, `time_basis`, `distinct_id_kind`)
  //    and `context` key paths (§11).
  const rowSignature = (row: NormalizedCanonicalRow) =>
    `${row.callType}|${row.event_kind}|${row.platform}|${row.time_basis}|${row.distinct_id_kind}`;
  const committedRowSigs = new Set(committed.rows.map(rowSignature));
  const candidateRowSigs = new Set(candidate.rows.map(rowSignature));
  for (const sig of committedRowSigs) {
    if (!candidateRowSigs.has(sig)) {
      diffs.push({
        category: "canonical_row",
        severity: "review",
        detail: `Canonical row signature disappeared: ${sig}`,
      });
    }
  }
  for (const sig of candidateRowSigs) {
    if (!committedRowSigs.has(sig)) {
      diffs.push({
        category: "canonical_row",
        severity: "review",
        detail: `New canonical row signature: ${sig}`,
      });
    }
  }

  const contextKeySet = (rows: readonly NormalizedCanonicalRow[]) => {
    const keys = new Set<string>();
    for (const row of rows) {
      if (!row.context) continue;
      for (const pathKey of collectJsonKeyTypes(row.context).keys()) {
        keys.add(`${row.callType}:${pathKey}`);
      }
    }
    return keys;
  };
  const committedCtxKeys = contextKeySet(committed.rows);
  const candidateCtxKeys = contextKeySet(candidate.rows);
  for (const ck of committedCtxKeys) {
    if (!candidateCtxKeys.has(ck)) {
      diffs.push({
        category: "context_key",
        severity: "review",
        detail: `Context key path disappeared: ${ck}`,
      });
    }
  }
  for (const ck of candidateCtxKeys) {
    if (!committedCtxKeys.has(ck)) {
      diffs.push({
        category: "context_key",
        severity: "review",
        detail: `New context key path: ${ck}`,
      });
    }
  }

  // 7. Retry outcomes per fault (attempt-count class, delivered/dropped, Retry-After honored).
  const baseFaults = new Map((committed.faults ?? []).map((f) => [f.faultId, f]));
  const candFaults = new Map((candidate.faults ?? []).map((f) => [f.faultId, f]));
  for (const [faultId, base] of baseFaults) {
    const cand = candFaults.get(faultId);
    if (!cand) {
      diffs.push({
        category: "fault",
        severity: "review",
        detail: `Fault case missing in candidate: ${faultId}`,
      });
      continue;
    }
    if (base.delivered && !cand.delivered) {
      diffs.push({
        category: "fault",
        severity: "breaking",
        detail: `Fault "${faultId}" regressed from delivered to dropped`,
      });
    } else if (base.delivered !== cand.delivered) {
      diffs.push({
        category: "fault",
        severity: "review",
        detail: `Fault "${faultId}" delivery changed (${base.delivered} -> ${cand.delivered})`,
      });
    }
    if (base.attemptClass !== cand.attemptClass) {
      diffs.push({
        category: "fault",
        severity: "review",
        detail: `Fault "${faultId}" attempt class changed (${base.attemptClass} -> ${cand.attemptClass})`,
      });
    }
    if (base.retryAfterHonored !== cand.retryAfterHonored) {
      diffs.push({
        category: "fault",
        severity: "review",
        detail: `Fault "${faultId}" Retry-After behavior changed (${String(base.retryAfterHonored)} -> ${String(cand.retryAfterHonored)})`,
      });
    }
  }
  if (baseFaults.size > 0) {
    for (const faultId of candFaults.keys()) {
      if (!baseFaults.has(faultId)) {
        diffs.push({
          category: "fault",
          severity: "review",
          detail: `New fault case in candidate: ${faultId}`,
        });
      }
    }
  }

  const hasBreaking = diffs.some((d) => d.severity === "breaking");
  const hasReview = diffs.some((d) => d.severity === "review");
  const hasAddition = diffs.some((d) => d.severity === "addition");

  const verdict = hasBreaking
    ? "BROKEN"
    : hasReview
      ? "NEEDS_REVIEW"
      : hasAddition
        ? "COMPATIBLE_WITH_ADDITIONS"
        : "COMPATIBLE";

  return { verdict, diffs, scenarioAlignment };
}

/**
 * Brief amendments 14 & 15: open a GitHub issue on `UPDATE_AVAILABLE`, `NATIVE_UPDATE_DUE`,
 * `NEEDS_REVIEW`, or `BROKEN` (never open a pull request). The weekly schedule stays
 * version-only, so a newer automated SDK is `UPDATE_AVAILABLE` and a newer non-automated
 * native/RN SDK without a candidate comparison is `NATIVE_UPDATE_DUE`, both of which open
 * the `sdk-drift` issue. `CHECK_ERROR` stays quiet.
 */
export const DRIFT_ISSUE_VERDICTS = [
  "UPDATE_AVAILABLE",
  "NATIVE_UPDATE_DUE",
  "NEEDS_REVIEW",
  "BROKEN",
] as const;

export function driftNeedsIssue(results: readonly SenderDriftResult[]): boolean {
  return results.some((r) => (DRIFT_ISSUE_VERDICTS as readonly string[]).includes(r.verdict));
}

export function formatDriftMarkdown(report: DriftReport): string {
  const lines: string[] = [
    `## Weekly SDK Drift Report (${report.checked_at.slice(0, 10)})`,
    "",
    `- **Issue Required:** ${report.needsIssue ? "YES (`UPDATE_AVAILABLE`, `NATIVE_UPDATE_DUE`, `NEEDS_REVIEW`, or `BROKEN`)" : "No"}`,
    "",
    "| Protocol | Sender | Package | Pinned | Latest | Verdict | Detail |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const r of report.results) {
    lines.push(
      `| \`${r.protocol}\` | \`${r.sender}\` | ${r.package ? `\`${r.package}\`` : "_none_"} | \`${r.pinnedVersion}\` | ${r.latestVersion ? `\`${r.latestVersion}\`` : "_n/a_"} | **${r.verdict}** | ${r.detail.replaceAll("|", "\\|")} |`,
    );
  }
  const notable = report.results.filter(
    (r) =>
      r.diffs.length > 0 ||
      r.workerReplay !== undefined ||
      (r.committedSamePinAlignment !== undefined && !r.committedSamePinAlignment.aligned),
  );
  if (notable.length > 0) {
    lines.push("", "### Normalized Diff Details", "");
    for (const r of notable) {
      lines.push(
        `#### \`${r.protocol}:${r.sender}\` (${r.pinnedVersion} -> ${r.latestVersion ?? "?"}) — ${r.verdict}`,
      );
      if (r.baselineSource) {
        lines.push(`- Baseline source: \`${r.baselineSource}\``);
      }
      if (r.scenarioAlignment && r.scenarioAlignment.baselineScenarios.length > 0) {
        const pct = Math.round(r.scenarioAlignment.baselineCoverageRatio * 100);
        lines.push(
          `- Scenario coverage: ${r.scenarioAlignment.sharedScenarios.length}/${r.scenarioAlignment.baselineScenarios.length} baseline scenarios (${pct}%, aligned=${String(r.scenarioAlignment.aligned)})`,
        );
      }
      if (r.committedSamePinAlignment && !r.committedSamePinAlignment.aligned) {
        const pct = Math.round(r.committedSamePinAlignment.baselineCoverageRatio * 100);
        lines.push(
          `- Same-pin fresh vs committed coverage: ${r.committedSamePinAlignment.sharedScenarios.length}/${r.committedSamePinAlignment.baselineScenarios.length} (${pct}%; missing=[${r.committedSamePinAlignment.missingInCandidate.join(", ")}], extra=[${r.committedSamePinAlignment.extraInCandidate.join(", ")}])`,
        );
      }
      if (r.workerReplay) {
        lines.push(
          `- Worker replay: ${r.workerReplay.adaptedFixtures}/${r.workerReplay.replayedFixtures} adapted fixture(s), ${r.workerReplay.rowsProduced} row(s), ${r.workerReplay.rejectedCount} rejected`,
        );
      }
      for (const d of r.diffs.slice(0, 25)) {
        lines.push(`- [${d.severity}/${d.category}] ${d.detail}`);
      }
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}
