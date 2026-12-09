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
import { createSegmentRenderer } from "./render.ts";

const INGEST_PATHS = new Set([
  "/v1/b",
  "/v1/batch",
  "/v1/import",
  "/v1/track",
  "/v1/identify",
  "/v1/page",
  "/v1/screen",
  "/v1/group",
  "/v1/alias",
  "/v1/t",
  "/v1/i",
  "/v1/p",
  "/v1/s",
  "/v1/g",
  "/v1/a",
]);

const SHORT_TO_KIND: Readonly<Record<string, string>> = {
  "/v1/t": "track",
  "/v1/i": "identify",
  "/v1/p": "page",
  "/v1/s": "screen",
  "/v1/g": "group",
  "/v1/a": "alias",
  "/v1/track": "track",
  "/v1/identify": "identify",
  "/v1/page": "page",
  "/v1/screen": "screen",
  "/v1/group": "group",
  "/v1/alias": "alias",
};

const SETTINGS_PATTERN = "/v1/projects/:writeKey/settings";

const SEGMENT_SETTINGS_BODY = {
  integrations: { "Segment.io": {} },
};

const SEGMENT_SUCCESS_BODY = { success: true };

function headerCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function classify(request: RawRequest): RequestClassification {
  const method = request.method.toUpperCase();
  if (method === "POST" && INGEST_PATHS.has(request.path)) {
    return { kind: "ingest" };
  }
  if (method === "GET" && matchRoutePattern(SETTINGS_PATTERN, request.path) !== null) {
    return { kind: "aux" };
  }
  if (
    method === "OPTIONS" &&
    (INGEST_PATHS.has(request.path) || matchRoutePattern(SETTINGS_PATTERN, request.path) !== null)
  ) {
    return { kind: "aux" };
  }
  return { kind: "unknown" };
}

async function decode(request: RawRequest): Promise<DecodedRequest> {
  if (!request.body || request.body.length === 0) {
    return { text: null, json: null };
  }
  const ce = headerCI(request.headers, "content-encoding")?.toLowerCase() ?? "";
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
  const list = Array.isArray(obj.batch) ? obj.batch : [obj];
  const uas = new Set<string>();
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const ctx = (item as { context?: unknown }).context;
    if (typeof ctx !== "object" || ctx === null) continue;
    const ua = (ctx as { userAgent?: unknown }).userAgent;
    if (typeof ua === "string" && ua.trim().length > 0) uas.add(ua);
  }
  return [...uas];
}

function events(decoded: DecodedRequest, request?: RawRequest): readonly WireEvent[] {
  if (typeof decoded.json !== "object" || decoded.json === null) return [];
  const obj = decoded.json as Record<string, unknown>;
  const list = Array.isArray(obj.batch) ? obj.batch : [obj];
  const impliedKind = request ? SHORT_TO_KIND[request.path] : undefined;
  return list
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((msg) => {
      const id = typeof msg.messageId === "string" ? msg.messageId : undefined;
      const kind = typeof msg.type === "string" ? msg.type : impliedKind;
      const name =
        typeof msg.event === "string"
          ? msg.event
          : typeof msg.name === "string"
            ? msg.name
            : undefined;
      return {
        ...(id !== undefined ? { id } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(name !== undefined ? { name } : {}),
      };
    });
}

function findKeys(decoded: DecodedRequest, request: RawRequest): readonly string[] {
  const keys = new Set<string>();
  const auth = headerCI(request.headers, "authorization");
  if (auth && /^basic\s+/i.test(auth)) {
    try {
      const decodedAuth = atob(auth.replace(/^basic\s+/i, "").trim());
      const colon = decodedAuth.indexOf(":");
      const user = colon === -1 ? decodedAuth : decodedAuth.slice(0, colon);
      if (user.length > 0) keys.add(user);
    } catch {
      // ignore malformed base64
    }
  }
  const settingsMatch = matchRoutePattern(SETTINGS_PATTERN, request.path);
  if (settingsMatch?.writeKey) {
    keys.add(settingsMatch.writeKey);
  }
  if (typeof decoded.json === "object" && decoded.json !== null) {
    const body = decoded.json as Record<string, unknown>;
    if (typeof body.writeKey === "string" && body.writeKey.length > 0) {
      keys.add(body.writeKey);
    }
  }
  return [...keys];
}

const stubResponses: readonly StubResponse[] = [
  ...[...INGEST_PATHS].map((path) => ({
    method: "POST",
    path,
    status: 200,
    body: SEGMENT_SUCCESS_BODY,
  })),
  {
    method: "GET",
    path: SETTINGS_PATTERN,
    status: 200,
    body: SEGMENT_SETTINGS_BODY,
  },
  ...[...INGEST_PATHS, SETTINGS_PATTERN].map((path) => ({
    method: "OPTIONS",
    path,
    status: 204,
    body: null,
  })),
];

const fakeKeys: Record<string, string> = {};
for (const [key, project] of Object.entries(credentials.writeKeys)) {
  if (project === "proj_segment_py") fakeKeys.python = key;
  if (project === "proj_segment_rn") {
    fakeKeys["rn-android"] = key;
    fakeKeys["rn-ios"] = key;
    fakeKeys["rn-legacy"] = key;
    fakeKeys.web = key;
  }
}

const senders: readonly Sender[] = [
  {
    id: "python",
    kind: "sdk",
    class: "server",
    runtime: "python-uv",
    package: "segment-analytics-python",
    version: "2.4.0",
    reportsAs: ["analytics-python"],
    automated: true,
    transport: "http",
    driverScript: "apps/ingest/contract/sdk/segment_contract.py",
    steps: ["track", "identify", "page", "screen", "group", "alias", "flush"],
  },
  {
    id: "web",
    kind: "sdk",
    class: "client",
    runtime: "web-playwright",
    package: "@segment/analytics-next",
    version: "1.84.4",
    reportsAs: ["analytics.js"],
    automated: true,
    transport: "http",
    webDriver: {
      assets: {
        "/segment.js": "./node_modules/@segment/analytics-next/dist/umd/index.js",
      },
      scriptTags: ["/segment.js"],
      variants: [
        { id: "segment", batching: false },
        { id: "segment-batching", batching: true },
      ],
    },
    steps: ["track", "identify", "page", "group", "alias", "reset", "flush"],
  },
  {
    id: "rn-android",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "@segment/analytics-react-native",
    version: "2.24.2",
    reportsAs: ["analytics-react-native"],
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
    id: "rn-ios",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "@segment/analytics-react-native",
    version: "2.24.2",
    reportsAs: ["analytics-react-native"],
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
    id: "rn-legacy",
    kind: "sdk",
    class: "client",
    runtime: "rn-expo",
    package: "@segment/analytics-react-native",
    version: "2.20.5",
    reportsAs: ["analytics-react-native"],
    automated: false,
    transport: "http",
    noBrowserPrivacyMarkersReason:
      "Native React Native app does not emit browser page URLs or browser User-Agent",
    pinnedLegacyReason:
      "Intentionally pinned to Segment RN 2.20.x for pre-2.24 wire and retry regression coverage",
    steps: ["track", "identify", "screen", "group", "alias", "flush"],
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
  render: createSegmentRenderer(senders),
};

export const segmentManifest: ProtocolHarness = {
  protocol: "segment",
  wire,
  senders,
  uncovered: [
    {
      kind: "route",
      target: "POST /v1/import",
      reason:
        "Alias of /v1/batch for analytics-ruby, analytics-java, Analytics.NET, and classic analytics-android; accepted without live recording in v0 (covered by routes.test.ts and decision-17-import.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/track",
      reason:
        "Single-call HTTP API route; pinned SDKs use /v1/batch, /v1/b, or /v1/t (covered by routes.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/identify",
      reason:
        "Single-call HTTP API route; pinned SDKs use /v1/batch, /v1/b, or /v1/i (covered by routes.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/page",
      reason:
        "Single-call HTTP API route; pinned SDKs use /v1/batch, /v1/b, or /v1/p (covered by routes.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/screen",
      reason:
        "Single-call HTTP API route; pinned SDKs use /v1/batch or /v1/b (covered by routes.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/group",
      reason:
        "Single-call HTTP API route; pinned SDKs use /v1/batch, /v1/b, or /v1/g (covered by routes.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/alias",
      reason:
        "Single-call HTTP API route; pinned SDKs use /v1/batch or /v1/b (covered by routes.test.ts)",
    },
    {
      kind: "route",
      target: "POST /v1/s",
      reason: "Short screen route not emitted by web SDK recordings",
    },
    {
      kind: "route",
      target: "POST /v1/a",
      reason: "Short alias route not yet included in legacy recorded-web checkpoints",
    },
    {
      kind: "journey",
      target: "web:alias",
      reason: "Legacy PoC 5 recorded-web checkpoints did not record an alias() call",
    },
    {
      kind: "other",
      target: "rn-legacy:android",
      reason:
        "Segment RN 2.20.5's Android native module does not compile on React Native 0.88.1, so batch-android stays constructed",
      recordingWaiverId: "segment-rn-legacy-2.20.5-android",
    },
  ],
};
