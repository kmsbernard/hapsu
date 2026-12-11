import { MAX_TIMESTAMP_US, MIN_TIMESTAMP_US, parseTimestamp } from "@hapsu/core";
import {
  base64ToBytes,
  bytesToUtf8,
  type DecodedRequest,
  type FixtureExpect,
  gunzipBytes,
  gunzipBytesSync,
  isGzipMagic,
  type ProtocolHarness,
  type RawRequest,
  type RequestClassification,
  type Sender,
  type StubResponse,
  type WireEvent,
  type WireSpec,
} from "../../core/index.ts";
import credentials from "../../credentials.json" with { type: "json" };
import { renderMixpanel } from "./render.ts";

const INGEST_PATHS = new Set(["/track", "/track/", "/engage", "/engage/", "/groups", "/groups/"]);
const IMPORT_PATHS = new Set(["/import", "/import/"]);
const FLAGS_PATHS = new Set(["/flags", "/flags/"]);
const FLAG_DEFS_PATHS = new Set(["/flags/definitions", "/flags/definitions/"]);
const RECORD_PATHS = new Set(["/record", "/record/"]);
const SETTINGS_PATHS = new Set(["/settings", "/settings/"]);

/** Verbose success body. Spec 6.2 and H5: `{"status": 1, "error": null}`. */
const VERBOSE_SUCCESS_BODY = { status: 1, error: null };
/** Non-verbose success body. Spec 6.2 and H5: the JSON number `1`. */
const QUIET_SUCCESS_BODY = 1;

function headerCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function isMixpanelFlagDefinitions(request: RawRequest): boolean {
  if (!FLAG_DEFS_PATHS.has(request.path)) return false;
  const ua = headerCI(request.headers, "user-agent")?.toLowerCase() ?? "";
  if (ua.includes("posthog")) return false;
  const params = new URLSearchParams(request.query);
  const token = params.get("token") ?? "";
  if (token.startsWith("phc_")) return false;
  const auth = headerCI(request.headers, "authorization") ?? "";
  if (/^bearer\s+phx_/i.test(auth)) return false;
  return true;
}

function classify(request: RawRequest): RequestClassification {
  const method = request.method.toUpperCase();
  if (method === "POST" && INGEST_PATHS.has(request.path)) {
    return { kind: "ingest" };
  }
  if (method === "GET" && (FLAGS_PATHS.has(request.path) || SETTINGS_PATHS.has(request.path))) {
    return { kind: "aux" };
  }
  if (method === "GET" && isMixpanelFlagDefinitions(request)) {
    return { kind: "aux" };
  }
  if (method === "POST" && (RECORD_PATHS.has(request.path) || IMPORT_PATHS.has(request.path))) {
    return { kind: "aux" };
  }
  if (method === "OPTIONS") {
    if (FLAGS_PATHS.has(request.path)) {
      // Mixpanel uses GET /flags/ (ACRM=GET); PostHog owns POST /flags/ and unmarked preflights.
      const reqMethod = headerCI(request.headers, "access-control-request-method")?.toUpperCase();
      if (reqMethod === "GET") return { kind: "aux" };
      return { kind: "unknown" };
    }
    if (
      INGEST_PATHS.has(request.path) ||
      IMPORT_PATHS.has(request.path) ||
      isMixpanelFlagDefinitions(request) ||
      RECORD_PATHS.has(request.path) ||
      SETTINGS_PATHS.has(request.path)
    ) {
      return { kind: "aux" };
    }
  }
  return { kind: "unknown" };
}

function tryParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function tryParseDataParam(rawData: string): unknown | null {
  const trimmed = rawData.trim();
  if (!trimmed) return null;
  // 1. Plain JSON array/object (Python SDK & RN JS mode)
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return tryParseJson(trimmed);
  }
  // 2. Base64-encoded JSON (Web SDK & RN Android)
  try {
    const decoded = bytesToUtf8(base64ToBytes(trimmed));
    return tryParseJson(decoded);
  } catch {
    return null;
  }
}

async function decode(request: RawRequest): Promise<DecodedRequest> {
  if (!request.body || request.body.length === 0) {
    return { text: null, json: null };
  }
  const ce = headerCI(request.headers, "content-encoding")?.toLowerCase() ?? "";
  const gzip = ce.includes("gzip") || isGzipMagic(request.body);
  let bytes = request.body;
  if (gzip) {
    try {
      bytes = await gunzipBytes(request.body);
    } catch {
      return { text: null, json: null, parseError: "invalid gzip stream" };
    }
  }
  const text = bytesToUtf8(bytes);
  const trimmed = text.trim();

  // Direct JSON body (RN iOS Swift & direct HTTP API / probes)
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = tryParseJson(trimmed);
    return {
      text,
      json: parsed,
      ...(parsed === null ? { parseError: "invalid JSON body" } : {}),
    };
  }

  // Form-encoded `data=<json or base64>` (Web XHR/sendBeacon, Python Consumer/BufferedConsumer, RN JS/Android)
  const params = new URLSearchParams(text);
  const dataField = params.get("data");
  if (dataField !== null) {
    const parsed = tryParseDataParam(dataField);
    return {
      text,
      json: parsed,
      ...(parsed === null ? { parseError: "invalid form data= payload" } : {}),
    };
  }

  return { text, json: null, parseError: "unrecognized Mixpanel body encoding" };
}

function asArray(json: unknown): Record<string, unknown>[] {
  if (Array.isArray(json)) {
    return json.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && !Array.isArray(item),
    );
  }
  if (typeof json === "object" && json !== null) {
    return [json as Record<string, unknown>];
  }
  return [];
}

function parseUncompressedPayload(text: string): unknown | null {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return tryParseJson(trimmed);
  }
  const params = new URLSearchParams(text);
  const dataField = params.get("data");
  if (dataField !== null) {
    return tryParseDataParam(dataField);
  }
  return null;
}

/**
 * Classifies a Mixpanel timestamp (`properties.time` or `$time`) per spec §6.3:
 * - `null`, `undefined`, or `""` → `"absent"` (produces `time_basis = "received"`)
 * - Finite number whose value in Unix seconds OR Unix milliseconds lies in `[2000, 2200)` → `"ok"`
 * - ISO-8601 date-time string parsed by `@hapsu/core` `parseTimestamp` in `[2000, 2200)` → `"ok"`
 * - Anything else (including `0`, negative/out-of-range numbers, `"not-a-date"`, booleans, objects) → `"invalid"`
 */
export function classifyMixpanelTime(value: unknown): "ok" | "absent" | "invalid" {
  if (value === undefined || value === null || value === "") return "absent";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "invalid";
    const asSecondsUs = Math.trunc(value * 1_000_000);
    if (asSecondsUs >= MIN_TIMESTAMP_US && asSecondsUs < MAX_TIMESTAMP_US) return "ok";
    const asMillisUs = Math.trunc(value * 1_000);
    if (asMillisUs >= MIN_TIMESTAMP_US && asMillisUs < MAX_TIMESTAMP_US) return "ok";
    return "invalid";
  }
  if (typeof value === "string") {
    return parseTimestamp(value).status;
  }
  return "invalid";
}

function decodePayloadSync(request: RawRequest): unknown | null {
  if (!request.body || request.body.length === 0) return null;
  const ce = headerCI(request.headers, "content-encoding")?.toLowerCase() ?? "";
  const gzip = ce.includes("gzip") || isGzipMagic(request.body);
  let bytes = request.body;
  if (gzip) {
    try {
      bytes = gunzipBytesSync(request.body);
    } catch {
      return null;
    }
  }
  return parseUncompressedPayload(bytesToUtf8(bytes));
}

/**
 * Per-request default expectations for Mixpanel `/engage` and `/groups` routes (§6.2, §6.3):
 * - Profile and group records carry no reliable sender marker, so `sdk_name` is NULL and Geo is off.
 * - `time_basis` is derived purely from the decoded records' `$time` values across all supported
 *   transports (plain or gzip, JSON or form `data=`):
 *   - All records absent `$time` (all 36 recorded web profile/group requests, 42 records) → `["received"]`
 *   - Mixed valid + absent `$time` (with zero invalid) → `["client", "corrected", "received"]`
 *   - All records valid `$time` (all 14 Python/RN requests) → default `["client", "corrected"]`
 *   - Invalid `$time` or undecodable/empty body → omit `time_basis` (strict default, requiring an
 *     explicit fixture `expect` block rather than guessing from sender name or hiding invalid times).
 */
function defaultExpect(request: RawRequest): Partial<FixtureExpect> | undefined {
  if (request.method.toUpperCase() !== "POST") return undefined;
  const path = request.path.replace(/\/$/, "");
  if (path !== "/engage" && path !== "/groups") return undefined;

  let timeBasis: readonly string[] | undefined;
  const records = asArray(decodePayloadSync(request));
  if (records.length > 0) {
    let okCount = 0;
    let absentCount = 0;
    let invalidCount = 0;
    for (const rec of records) {
      const status = classifyMixpanelTime(rec.$time);
      if (status === "ok") okCount++;
      else if (status === "absent") absentCount++;
      else invalidCount++;
    }
    if (invalidCount === 0 && absentCount > 0) {
      timeBasis = okCount > 0 ? ["client", "corrected", "received"] : ["received"];
    }
  }

  return {
    sdk_name_nullable: true,
    geo: false,
    ...(timeBasis !== undefined ? { time_basis: timeBasis } : {}),
  };
}

function extractMpEventId(rec: Record<string, unknown>): string | undefined {
  const meta =
    typeof rec.$mp_metadata === "object" && rec.$mp_metadata !== null
      ? (rec.$mp_metadata as Record<string, unknown>)
      : null;
  if (!meta || typeof meta.$mp_event_id !== "string") return undefined;
  return meta.$mp_event_id.trim().length > 0 ? meta.$mp_event_id : undefined;
}

function events(decoded: DecodedRequest, request: RawRequest): readonly WireEvent[] {
  const records = asArray(decoded.json);
  const path = request.path.replace(/\/$/, "");
  const out: WireEvent[] = [];

  if (path === "/engage") {
    for (const rec of records) {
      const correlationId = extractMpEventId(rec);
      out.push({
        ...(correlationId !== undefined ? { correlationId } : {}),
        kind: "set_profile",
        name: "$engage",
      });
    }
    return out;
  }

  if (path === "/groups") {
    for (const rec of records) {
      const correlationId = extractMpEventId(rec);
      out.push({
        ...(correlationId !== undefined ? { correlationId } : {}),
        kind: "group",
        name: "$groups",
      });
    }
    return out;
  }

  // `/track` events
  for (const rec of records) {
    const eventName = typeof rec.event === "string" ? rec.event : undefined;
    const props =
      typeof rec.properties === "object" && rec.properties !== null
        ? (rec.properties as Record<string, unknown>)
        : {};
    const kind =
      eventName === "$identify"
        ? "identify"
        : eventName === "$create_alias"
          ? "alias"
          : eventName === "$mp_web_page_view"
            ? "page"
            : eventName === "$mp_page_view"
              ? "screen"
              : "track";
    // Per spec 6.3, only `$insert_id` is a canonical client-issued event_id; `$mp_metadata.$mp_event_id`
    // is exposed only as a transport/recorder `correlationId` (RN rows receive `h1:` event IDs).
    const id =
      typeof props.$insert_id === "string" && props.$insert_id.trim().length > 0
        ? props.$insert_id
        : undefined;
    const correlationId = extractMpEventId(rec);
    out.push({
      ...(id !== undefined ? { id } : {}),
      ...(correlationId !== undefined ? { correlationId } : {}),
      kind,
      name: eventName,
    });
  }
  return out;
}

function findKeys(decoded: DecodedRequest, request: RawRequest): readonly string[] {
  const keys = new Set<string>();
  const params = new URLSearchParams(request.query);
  const qToken = params.get("token");
  if (qToken) keys.add(qToken);

  const auth = headerCI(request.headers, "authorization") ?? "";
  const basicMatch = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(auth.trim());
  if (basicMatch?.[1]) {
    try {
      const userPass = bytesToUtf8(base64ToBytes(basicMatch[1]));
      const colon = userPass.indexOf(":");
      const user = colon === -1 ? userPass : userPass.slice(0, colon);
      if (user) keys.add(user);
    } catch {
      // ignore malformed basic auth
    }
  }

  for (const rec of asArray(decoded.json)) {
    if (typeof rec.$token === "string" && rec.$token.length > 0) {
      keys.add(rec.$token);
    }
    if (typeof rec.properties === "object" && rec.properties !== null) {
      const tok = (rec.properties as Record<string, unknown>).token;
      if (typeof tok === "string" && tok.length > 0) keys.add(tok);
    }
  }
  return [...keys];
}

function extractUserAgents(_decoded: DecodedRequest, request: RawRequest): readonly string[] {
  const ua = headerCI(request.headers, "user-agent");
  return ua && ua.trim().length > 0 ? [ua] : [];
}

const INGEST_STUB_PATHS = [
  "/track",
  "/track/",
  "/engage",
  "/engage/",
  "/groups",
  "/groups/",
] as const;

/**
 * Each ingest path is listed three times. `verbose=1` is either a query
 * parameter (web batches) or a form field (Python). The two matched entries
 * come first, so the three-argument lookup, which ignores `match`, still
 * returns the verbose object. A request that matches neither gets the number 1.
 */
const stubResponses: readonly StubResponse[] = [
  ...INGEST_STUB_PATHS.flatMap((p) => [
    {
      method: "POST",
      path: p,
      status: 200,
      headers: { "content-type": "application/json" },
      match: { query: { verbose: "1" } },
      body: VERBOSE_SUCCESS_BODY,
    },
    {
      method: "POST",
      path: p,
      status: 200,
      headers: { "content-type": "application/json" },
      match: { form: { verbose: "1" } },
      body: VERBOSE_SUCCESS_BODY,
    },
    {
      method: "POST",
      path: p,
      status: 200,
      headers: { "content-type": "application/json" },
      body: QUIET_SUCCESS_BODY,
    },
  ]),
  ...["/flags", "/flags/"].map((p) => ({
    method: "GET",
    path: p,
    status: 200,
    headers: { "content-type": "application/json" },
    body: { code: 200, flags: {} },
  })),
  ...["/flags/definitions", "/flags/definitions/"].map((p) => ({
    method: "GET",
    path: p,
    status: 200,
    headers: { "content-type": "application/json" },
    body: { flags: [] },
  })),
  ...["/record", "/record/"].map((p) => ({
    method: "POST",
    path: p,
    status: 200,
    headers: { "content-type": "application/json" },
    body: {},
  })),
  ...["/settings", "/settings/"].map((p) => ({
    method: "GET",
    path: p,
    status: 200,
    headers: { "content-type": "application/json" },
    body: { sdk_config: { config: {} } },
  })),
  ...["/import", "/import/"].map((p) => ({
    method: "POST",
    path: p,
    status: 400,
    headers: { "content-type": "application/json" },
    body: { status: 0, error: "import_not_supported" },
  })),
  ...[
    "/track",
    "/track/",
    "/engage",
    "/engage/",
    "/groups",
    "/groups/",
    "/import",
    "/import/",
    "/flags",
    "/flags/",
    "/flags/definitions",
    "/flags/definitions/",
    "/record",
    "/record/",
    "/settings",
    "/settings/",
  ].map((p) => ({
    method: "OPTIONS",
    path: p,
    status: 204,
    body: null,
  })),
];

function findWriteKeyForProject(projectId: string): string {
  for (const [k, proj] of Object.entries(credentials.writeKeys)) {
    if (proj === projectId) return k;
  }
  throw new Error(`Missing writeKey in harness/credentials.json for project "${projectId}"`);
}

const fakeKeys: Record<string, string> = {
  python: findWriteKeyForProject("proj_mixpanel_py"),
  web: findWriteKeyForProject("proj_mixpanel_web"),
  "rn-ios": findWriteKeyForProject("proj_mixpanel_rn"),
  "rn-android": findWriteKeyForProject("proj_mixpanel_rn"),
  "rn-js": findWriteKeyForProject("proj_mixpanel_rn"),
};

const senders: readonly Sender[] = [
  {
    id: "python",
    kind: "sdk",
    class: "server",
    runtime: "python-uv",
    package: "mixpanel",
    version: "5.6.0",
    reportsAs: ["python"],
    automated: true,
    transport: "https-required",
    driverScript: "apps/ingest/contract/sdk/mixpanel_contract.py",
    steps: ["track", "identify", "alias", "set_profile", "group", "flush"],
  },
  {
    id: "web",
    kind: "sdk",
    class: "client",
    runtime: "web-playwright",
    package: "mixpanel-browser",
    version: "2.87.0",
    reportsAs: ["web"],
    automated: true,
    transport: "http",
    webDriver: {
      assets: {
        "/mixpanel.mjs": "./node_modules/mixpanel-browser/dist/mixpanel.module.js",
      },
      variants: [
        { id: "mixpanel", batching: false, automaticArrival: true },
        { id: "mixpanel-batching", batching: true },
      ],
    },
    steps: ["track", "identify", "page", "group", "set_profile", "alias", "reset", "flush"],
  },
  {
    id: "rn-ios",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "mixpanel-react-native",
    version: "4.1.0",
    reportsAs: ["react-native", "swift", "iphone"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native iOS React Native app does not emit browser page URLs or browser User-Agent",
    steps: ["track", "identify", "screen", "set_profile", "group", "alias", "reset", "flush"],
  },
  {
    id: "rn-android",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "mixpanel-react-native",
    version: "4.1.0",
    reportsAs: ["react-native", "android"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native Android React Native app does not emit browser page URLs or browser User-Agent",
    steps: ["track", "identify", "screen", "set_profile", "group", "alias", "reset", "flush"],
  },
  {
    id: "rn-js",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "mixpanel-react-native",
    version: "4.1.0",
    reportsAs: ["react-native"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "React Native JS mode does not emit browser page URLs or browser User-Agent",
    steps: ["track", "identify", "screen", "set_profile", "group", "alias", "reset", "flush"],
  },
];

const wire: WireSpec = {
  classify,
  stubResponses,
  decode,
  events,
  findKeys,
  extractUserAgents,
  fakeKeys,
  render: renderMixpanel,
  defaultExpect,
};

export const mixpanelManifest: ProtocolHarness = {
  protocol: "mixpanel",
  wire,
  senders,
  uncovered: [
    {
      kind: "journey",
      target: "python:alias",
      reason:
        "mixpanel-python 5.6.0 hardcodes api.mixpanel.com for alias() regardless of Consumer api_host (mixpanel-plan §6)",
    },
    {
      kind: "route",
      target: "GET /flags",
      reason:
        "Opt-in Mixpanel feature flags endpoint (off by default in all pinned SDKs; covered by mixpanel-auxiliary.test.ts)",
    },
    {
      kind: "route",
      target: "POST /record",
      reason:
        "Opt-in Mixpanel web session replay endpoint (off by default in pinned SDKs; covered by mixpanel-auxiliary.test.ts)",
    },
    {
      kind: "route",
      target: "GET /settings",
      reason:
        "Opt-in Mixpanel web remote_settings_mode endpoint (off by default in pinned SDKs; covered by mixpanel-auxiliary.test.ts)",
    },
    {
      kind: "route",
      target: "POST /import",
      reason:
        "Refused in v0 per spec 6.2 decision 15 (#109) with 400 import_not_supported (covered by mixpanel-auxiliary.test.ts). History comes in through `hapsu import mixpanel` (Raw Data Export, spec 6.9.mixpanel), whose Check C replays fixtures/mixpanel/export/",
    },
    {
      kind: "other",
      target: "import:export-v1",
      reason:
        "The Mixpanel import Check C fixture (fixtures/mixpanel/export/v1) is synthetic until a closed seeded day is captured",
      recordingWaiverId: "mixpanel-import-export-v1-synthetic",
    },
  ],
};
