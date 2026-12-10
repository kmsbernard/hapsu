import {
  bytesToUtf8,
  type DecodedRequest,
  gunzipBytes,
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
import { renderRevenueCatWebhook } from "./render.ts";

const WEBHOOK_PATH = "/webhooks/revenuecat";
const SUCCESS_BODY = { ok: true };

function headerCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function classify(request: RawRequest): RequestClassification {
  const method = request.method.toUpperCase();
  if (method === "POST" && request.path === WEBHOOK_PATH) {
    return { kind: "ingest", sender: "webhook" };
  }
  if (method === "OPTIONS" && request.path === WEBHOOK_PATH) {
    return { kind: "aux", sender: "webhook" };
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

function events(decoded: DecodedRequest): readonly WireEvent[] {
  if (typeof decoded.json !== "object" || decoded.json === null) return [];
  const ev = (decoded.json as { event?: unknown }).event;
  if (typeof ev !== "object" || ev === null) return [];
  const rec = ev as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id : undefined;
  const name = typeof rec.type === "string" ? rec.type : undefined;
  return [
    {
      ...(id !== undefined ? { id } : {}),
      kind: "track",
      ...(name !== undefined ? { name } : {}),
    },
  ];
}

function findKeys(_decoded: DecodedRequest, request: RawRequest): readonly string[] {
  const auth = headerCI(request.headers, "authorization");
  if (!auth) return [];
  const stripped = auth
    .trim()
    .replace(/^bearer(?:\s+|$)/i, "")
    .trim();
  return stripped.length > 0 ? [stripped] : [];
}

const stubResponses: readonly StubResponse[] = [
  { method: "POST", path: WEBHOOK_PATH, status: 200, body: SUCCESS_BODY },
  { method: "OPTIONS", path: WEBHOOK_PATH, status: 204, body: null },
];

const fakeKeys: Record<string, string> = {};
const rcEntry = credentials.webhooks.revenuecat[0];
if (rcEntry) {
  fakeKeys.webhook = rcEntry.token;
}

const senders: readonly Sender[] = [
  {
    id: "webhook",
    kind: "vendor",
    class: "server",
    runtime: "vendor-webhook",
    version: "1.0",
    reportsAs: ["revenuecat-webhook"],
    automated: false,
    transport: "http",
    steps: ["track"],
  },
];

const wire: WireSpec = {
  classify,
  stubResponses,
  decode,
  events,
  findKeys,
  fakeKeys,
  recordedHeaders: ["x-revenuecat-webhook-signature"],
  render: renderRevenueCatWebhook,
};

export const revenuecatManifest: ProtocolHarness = {
  protocol: "revenuecat",
  wire,
  senders,
  uncovered: [
    {
      kind: "other",
      target: "recorded-deliveries",
      reason:
        "Partly recorded, pending #129. An unsigned live INITIAL_PURCHASE was recorded on 2026-12-10. The dashboard TEST event and an HMAC-signed live delivery are not recorded, so signature verification rests on the constructed fixtures and the independent Python HMAC vector.",
    },
    {
      kind: "other",
      target: "webhook:constructed-scenarios",
      reason:
        "Ten scenarios stay constructed from RevenueCat published samples: TEST, RENEWAL, trial start, trial conversion, trial cancellation, refund CANCELLATION, TRANSFER, PURCHASE_REDEEMED, INVOICE_ISSUANCE, and an unknown type. Live capture is tracked in #129.",
      recordingWaiverId: "revenuecat-webhook-deliveries",
    },
  ],
};
