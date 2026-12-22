import {
  bytesToUtf8,
  type DecodedRequest,
  gunzipBytes,
  isGzipMagic,
  matchRoutePattern,
  type ProtocolHarness,
  type RawRequest,
  type RequestClassification,
  type Sender,
  type StubResponse,
  type WireEvent,
  type WireSpec,
} from "../../core/index.ts";
import credentials from "../../credentials.json" with { type: "json" };
import { createPostHogRenderer } from "./render.ts";

const LEGACY_INGEST_PATHS = new Set([
  "/batch/",
  "/batch",
  "/i/v0/ai/batch/",
  "/i/v0/ai/batch",
  "/capture/",
  "/capture",
  "/e/",
  "/e",
  "/i/v0/e/",
  "/i/v0/e",
]);

const CAPTURE_V1_INGEST_PATHS = new Set([
  "/i/v1/analytics/events",
  "/i/v1/analytics/events/",
  "/i/v1/ai/events",
  "/i/v1/ai/events/",
]);

const INGEST_PATHS = new Set([...LEGACY_INGEST_PATHS, ...CAPTURE_V1_INGEST_PATHS]);

const RECORDED_HEADERS = [
  "posthog-sdk-info",
  "posthog-attempt",
  "posthog-request-id",
  "posthog-request-timestamp",
] as const;

const REMOTE_CONFIG_PATTERN = "/array/:token/config";
const FLAG_REMOTE_CONFIG_PATTERN = "/api/projects/:projectId/feature_flags/:key/remote_config";

const FLAGS_PATHS = new Set(["/flags/", "/flags"]);
const DECIDE_PATHS = new Set(["/decide/", "/decide"]);
const FLAG_DEFS_PATHS = new Set([
  "/flags/definitions",
  "/flags/definitions/",
  "/api/feature_flag/local_evaluation",
  "/api/feature_flag/local_evaluation/",
]);
const SURVEYS_PATHS = new Set(["/api/surveys/", "/api/surveys"]);

const SUPPORTED_COMPRESSION = ["gzip", "gzip-js"];
const REMOTE_CONFIG_RESPONSE = {
  supportedCompression: SUPPORTED_COMPRESSION,
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
};
const FLAGS_RESPONSE = {
  flags: {},
  errorsWhileComputingFlags: false,
  quotaLimited: [],
  ...REMOTE_CONFIG_RESPONSE,
};
const DECIDE_RESPONSE = {
  ...FLAGS_RESPONSE,
  featureFlags: {},
  featureFlagPayloads: {},
};
const FLAG_DEFINITIONS_RESPONSE = {
  flags: [],
  group_type_mapping: {},
  cohorts: {},
};
const SURVEYS_RESPONSE = { surveys: [] };
const SUCCESS_BODY = { status: 1 };
const CAPTURE_V1_SUCCESS_BODY = { results: {} };

function headerCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Distinguishes PostHog's `GET /flags/definitions` from other protocols sharing that path
 * (e.g. Mixpanel, §6.1) by checking User-Agent, `token=phc_*` query param, or `Bearer phx_*`.
 */
function isPostHogFlagDefinitions(request: RawRequest): boolean {
  if (!FLAG_DEFS_PATHS.has(request.path)) return false;
  if (request.path.startsWith("/api/feature_flag/local_evaluation")) return true;
  const ua = headerCI(request.headers, "user-agent")?.toLowerCase() ?? "";
  if (ua.includes("posthog")) return true;
  const params = new URLSearchParams(request.query);
  const token = params.get("token") ?? "";
  if (token.startsWith("phc_")) return true;
  const auth = headerCI(request.headers, "authorization") ?? "";
  if (/^bearer\s+phx_/i.test(auth)) return true;
  return false;
}

function isKnownPostHogPath(request: RawRequest): boolean {
  return (
    INGEST_PATHS.has(request.path) ||
    FLAGS_PATHS.has(request.path) ||
    DECIDE_PATHS.has(request.path) ||
    SURVEYS_PATHS.has(request.path) ||
    isPostHogFlagDefinitions(request) ||
    matchRoutePattern(REMOTE_CONFIG_PATTERN, request.path) !== null ||
    matchRoutePattern(FLAG_REMOTE_CONFIG_PATTERN, request.path) !== null
  );
}

function classify(request: RawRequest): RequestClassification {
  const method = request.method.toUpperCase();
  if (method === "POST" && INGEST_PATHS.has(request.path)) {
    return { kind: "ingest" };
  }
  if (method === "GET" && matchRoutePattern(REMOTE_CONFIG_PATTERN, request.path) !== null) {
    return { kind: "aux" };
  }
  if (method === "POST" && (FLAGS_PATHS.has(request.path) || DECIDE_PATHS.has(request.path))) {
    return { kind: "aux" };
  }
  if (
    method === "GET" &&
    (isPostHogFlagDefinitions(request) ||
      SURVEYS_PATHS.has(request.path) ||
      matchRoutePattern(FLAG_REMOTE_CONFIG_PATTERN, request.path) !== null)
  ) {
    return { kind: "aux" };
  }
  if (method === "OPTIONS" && isKnownPostHogPath(request)) {
    // Mixpanel uses GET /flags/ (ACRM=GET); PostHog uses POST /flags/.
    if (
      FLAGS_PATHS.has(request.path) &&
      headerCI(request.headers, "access-control-request-method")?.toUpperCase() === "GET"
    ) {
      return { kind: "unknown" };
    }
    return { kind: "aux" };
  }
  return { kind: "unknown" };
}

async function decode(request: RawRequest): Promise<DecodedRequest> {
  if (!request.body || request.body.length === 0) {
    return { text: null, json: null };
  }
  const ce = headerCI(request.headers, "content-encoding")?.toLowerCase() ?? "";
  // posthog-js sends raw gzip bytes without Content-Encoding, so always check gzip magic.
  const gzip = ce.includes("gzip") || isGzipMagic(request.body);
  const plain = gzip ? await gunzipBytes(request.body) : request.body;
  const text = bytesToUtf8(plain);
  let json: unknown = null;
  let parseError: string | undefined;
  try {
    json = JSON.parse(text);
  } catch (err) {
    json = null;
    parseError = `Failed to parse JSON body: ${err instanceof Error ? err.message : String(err)}`;
  }
  return { text, json, ...(parseError !== undefined ? { parseError } : {}) };
}

function extractUserAgents(decoded: DecodedRequest): readonly string[] {
  if (typeof decoded.json !== "object" || decoded.json === null) return [];
  const obj = decoded.json as Record<string, unknown>;
  const list = Array.isArray(obj.batch) ? obj.batch : typeof obj.event === "string" ? [obj] : [];
  const uas = new Set<string>();
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const props = (item as { properties?: unknown }).properties;
    if (typeof props !== "object" || props === null) continue;
    const ua = (props as { $raw_user_agent?: unknown }).$raw_user_agent;
    if (typeof ua === "string" && ua.trim().length > 0) uas.add(ua);
  }
  return [...uas];
}

const POSTHOG_EVENT_TO_KIND: Readonly<Record<string, string>> = {
  $identify: "identify",
  $set: "identify",
  $set_once: "identify",
  $pageview: "page",
  $screen: "screen",
  $groupidentify: "group",
  $create_alias: "alias",
};

function events(decoded: DecodedRequest): readonly WireEvent[] {
  if (typeof decoded.json !== "object" || decoded.json === null) return [];
  const obj = decoded.json as Record<string, unknown>;
  const list = Array.isArray(obj.batch) ? obj.batch : typeof obj.event === "string" ? [obj] : [];
  return list
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((ev) => {
      const id = typeof ev.uuid === "string" ? ev.uuid : undefined;
      const name = typeof ev.event === "string" ? ev.event : undefined;
      const kind = name ? (POSTHOG_EVENT_TO_KIND[name] ?? "track") : undefined;
      return {
        ...(id !== undefined ? { id } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(name !== undefined ? { name } : {}),
      };
    });
}

function findKeys(decoded: DecodedRequest, request: RawRequest): readonly string[] {
  const keys = new Set<string>();
  const configMatch = matchRoutePattern(REMOTE_CONFIG_PATTERN, request.path);
  if (configMatch?.token) keys.add(configMatch.token);

  if (request.query) {
    const params = new URLSearchParams(request.query);
    const token = params.get("token");
    if (token) keys.add(token);
  }

  const auth = headerCI(request.headers, "authorization");
  if (auth && /^bearer\s+/i.test(auth)) {
    const tok = auth.replace(/^bearer\s+/i, "").trim();
    if (tok.length > 0) keys.add(tok);
  }

  if (typeof decoded.json === "object" && decoded.json !== null) {
    const body = decoded.json as Record<string, unknown>;
    if (typeof body.api_key === "string" && body.api_key.length > 0) keys.add(body.api_key);
    if (typeof body.token === "string" && body.token.length > 0) keys.add(body.token);
  }
  return [...keys];
}

const stubResponses: readonly StubResponse[] = [
  ...[...LEGACY_INGEST_PATHS].map((path) => ({
    method: "POST",
    path,
    status: 200,
    body: SUCCESS_BODY,
  })),
  ...[...CAPTURE_V1_INGEST_PATHS].map((path) => ({
    method: "POST",
    path,
    status: 200,
    body: CAPTURE_V1_SUCCESS_BODY,
  })),
  {
    method: "GET",
    path: REMOTE_CONFIG_PATTERN,
    status: 200,
    body: REMOTE_CONFIG_RESPONSE,
  },
  ...[...FLAGS_PATHS].map((path) => ({
    method: "POST",
    path,
    status: 200,
    body: FLAGS_RESPONSE,
  })),
  ...[...DECIDE_PATHS].map((path) => ({
    method: "POST",
    path,
    status: 200,
    body: DECIDE_RESPONSE,
  })),
  ...[...FLAG_DEFS_PATHS].map((path) => ({
    method: "GET",
    path,
    status: 200,
    body: FLAG_DEFINITIONS_RESPONSE,
  })),
  ...[...SURVEYS_PATHS].map((path) => ({
    method: "GET",
    path,
    status: 200,
    body: SURVEYS_RESPONSE,
  })),
  {
    method: "GET",
    path: FLAG_REMOTE_CONFIG_PATTERN,
    status: 200,
    body: null,
  },
  ...[
    ...INGEST_PATHS,
    ...FLAGS_PATHS,
    ...DECIDE_PATHS,
    ...FLAG_DEFS_PATHS,
    ...SURVEYS_PATHS,
    REMOTE_CONFIG_PATTERN,
    FLAG_REMOTE_CONFIG_PATTERN,
  ].map((path) => ({
    method: "OPTIONS",
    path,
    status: 204,
    body: null,
  })),
];

const fakeKeys: Record<string, string> = {};
for (const [key, project] of Object.entries(credentials.writeKeys)) {
  if (project === "proj_posthog") {
    fakeKeys.python = key;
    fakeKeys["python-v1"] = key;
    fakeKeys["node-v1"] = key;
    fakeKeys.web = key;
    fakeKeys["rn-android"] = key;
    fakeKeys["rn-ios"] = key;
    fakeKeys["rn-android-v1"] = key;
    fakeKeys["rn-ios-v1"] = key;
  }
}
const personalKeys = credentials.personalKeys?.posthog ?? [];
if (personalKeys[0]) {
  fakeKeys["python-personal"] = personalKeys[0];
}

const senders: readonly Sender[] = [
  {
    id: "python",
    kind: "sdk",
    class: "server",
    runtime: "python-uv",
    package: "posthog",
    version: "7.91.4",
    reportsAs: ["posthog-python"],
    automated: true,
    transport: "http",
    driverScript: "apps/ingest/contract/sdk/posthog_contract.py",
    pinnedLegacyReason:
      "Intentionally pinned to posthog 7.x for V0 /batch/ coverage: posthog 8.x removed the V0 path and sends Capture v1 only, which the python-v1 sender covers",
    steps: ["track", "identify", "screen", "group", "alias", "flush"],
  },
  {
    id: "web",
    kind: "sdk",
    class: "client",
    runtime: "web-playwright",
    package: "posthog-js",
    version: "1.467.3",
    reportsAs: ["web"],
    automated: true,
    transport: "http",
    webDriver: {
      assets: {
        "/posthog.mjs": "./node_modules/posthog-js/dist/module.mjs",
      },
      variants: [
        { id: "posthog", batching: false, automaticArrival: true },
        { id: "posthog-batching", batching: true },
      ],
    },
    steps: ["track", "identify", "page", "group", "alias", "reset", "flush"],
  },
  {
    id: "rn-android",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "posthog-react-native",
    version: "4.90.1",
    reportsAs: ["posthog-react-native"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native React Native app does not emit browser page URLs or browser User-Agent",
    pinnedLegacyReason:
      "Intentionally pinned to posthog-react-native 4.x for V0 /batch/ coverage: 5.x removed the V0 path and sends Capture v1 only, which the rn-ios-v1 and rn-android-v1 senders cover",
    steps: [
      "track",
      "identify",
      "screen",
      "group",
      "alias",
      "reset",
      "flush",
      "background",
      "foreground",
      "restart",
    ],
  },
  {
    id: "rn-ios",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "posthog-react-native",
    version: "4.90.1",
    reportsAs: ["posthog-react-native"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native React Native app does not emit browser page URLs or browser User-Agent",
    pinnedLegacyReason:
      "Intentionally pinned to posthog-react-native 4.x for V0 /batch/ coverage: 5.x removed the V0 path and sends Capture v1 only, which the rn-ios-v1 and rn-android-v1 senders cover",
    steps: [
      "track",
      "identify",
      "screen",
      "group",
      "alias",
      "reset",
      "flush",
      "background",
      "foreground",
      "restart",
    ],
  },
  {
    id: "python-v1",
    kind: "sdk",
    class: "server",
    runtime: "python-uv",
    package: "posthog",
    version: "8.20.1",
    reportsAs: ["posthog-python"],
    automated: true,
    transport: "http",
    driverScript: "apps/ingest/contract/sdk/posthog_v1_contract.py",
    steps: ["track", "identify", "screen", "group", "alias", "flush"],
  },
  {
    id: "node-v1",
    kind: "sdk",
    class: "server",
    runtime: "node",
    package: "posthog-node",
    version: "6.13.3",
    reportsAs: ["posthog-node"],
    automated: true,
    transport: "http",
    driverScript: "apps/ingest/contract/node/posthog_node_v1_contract.mjs",
    steps: ["track", "identify", "screen", "group", "alias", "flush"],
  },
  {
    id: "rn-android-v1",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "posthog-react-native",
    version: "5.5.1",
    reportsAs: ["posthog-react-native"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native React Native app does not emit browser page URLs or browser User-Agent",
    steps: [
      "track",
      "identify",
      "screen",
      "group",
      "alias",
      "reset",
      "flush",
      "background",
      "foreground",
      "restart",
    ],
  },
  {
    id: "rn-ios-v1",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "posthog-react-native",
    version: "5.5.1",
    reportsAs: ["posthog-react-native"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native React Native app does not emit browser page URLs or browser User-Agent",
    steps: [
      "track",
      "identify",
      "screen",
      "group",
      "alias",
      "reset",
      "flush",
      "background",
      "foreground",
      "restart",
    ],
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
  recordedHeaders: RECORDED_HEADERS,
  render: createPostHogRenderer(senders),
};

export const posthogManifest: ProtocolHarness = {
  protocol: "posthog",
  wire,
  senders,
  uncovered: [
    {
      kind: "route",
      target: "POST /capture",
      reason:
        "Single-event HTTP capture route; pinned SDKs send /batch/ or /e/ (covered by parse.test.ts)",
    },
    {
      kind: "route",
      target: "POST /i/v0/e",
      reason:
        "Alias of /e/ for direct HTTP capture; the pinned posthog-js sends /e/ (covered by parse.test.ts and worker.test.ts)",
    },
    {
      kind: "route",
      target: "POST /decide",
      reason: "Legacy pre-4.x flags route; pinned SDKs call /flags/ (covered by aux.test.ts)",
    },
    {
      kind: "route",
      target: "GET /api/feature_flag/local_evaluation",
      reason:
        "Legacy local evaluation route; pinned posthog-python 7.91.4 calls /flags/definitions (covered by aux.test.ts)",
    },
    {
      kind: "route",
      target: "GET /api/surveys",
      reason:
        "Surveys disabled by remote config (surveys: false), so pinned SDKs do not call it (covered by aux.test.ts)",
    },
    {
      kind: "journey",
      target: "web:alias",
      reason: "Legacy PoC 5 recorded-web checkpoints did not record an alias() call",
    },
  ],
};
