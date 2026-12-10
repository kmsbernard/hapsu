// Shared replay runner imported by both `harness-replay.test.ts` and `harness-selftest.test.ts`
// so the §12 wiring assertions test the exact same replay function the suite runs (B1).
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  allCredentialValues,
  attachAdapters,
  base64ToBytes,
  checkLayer1Invariants,
  compareGoldenRows,
  extractPrivacyMarkers,
  type FailureItem,
  type FixtureOutcome,
  fixtureToRawRequest,
  installDeterministicRandomUuid,
  isFormat2FixtureFile,
  type LoadedFixture,
  matchRoutePattern,
  type ProtocolHarness,
  protocolFromFixturePath,
  type ReplayPassOutput,
  type RowsFile,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "@hapsu/harness/protocols";
import { vi } from "vitest";
import { REVENUECAT_SIGNATURE_HEADER } from "../src/adapters/revenuecat/index.ts";
import { ADAPTERS } from "../src/index.ts";
import { observedEdgeCache } from "../src/pipeline/edges.ts";
import { quarantineSampler } from "../src/shell/quarantine.ts";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF } from "./shell/helpers.ts";

export const US_CF = { country: "US", region: "California", city: "San Francisco" };
export const SECOND_CLIENT_IP = "198.51.100.20";
const DROPPED_HEADERS = new Set(["host", "content-length", "connection"]);

export const CREDENTIAL_VALUES = allCredentialValues(credentials);
export const MANIFESTS = attachAdapters(BUILTIN_PROTOCOLS, ADAPTERS);

export interface DiscoveredFile {
  readonly relativePath: string;
  readonly raw: unknown;
  readonly manifest: ProtocolHarness;
}

function toRepoRelative(globPath: string): string {
  if (globPath.startsWith("../../../")) return globPath.slice("../../../".length);
  if (globPath.startsWith("./")) return `apps/ingest/test/${globPath.slice(2)}`;
  return globPath;
}

function isAuxiliaryJson(path: string): boolean {
  return (
    path.endsWith(".rows.json") ||
    path.endsWith(".calls.json") ||
    path.endsWith(".meta.json") ||
    path.includes("/export/") ||
    path === "fixtures/rows-changelog.json"
  );
}

/**
 * Discovers every Format 2 fixture file from Vite `import.meta.glob` maps, mapping files
 * via `raw.protocol ?? protocolFromFixturePath(path)`. Fails loudly on any non-Format-2
 * file or unregistered protocol (B3).
 */
export function discoverCorpus(
  globMaps: readonly Record<string, unknown>[],
  manifests: readonly ProtocolHarness[] = MANIFESTS,
): readonly DiscoveredFile[] {
  const manifestByProtocol = new Map(manifests.map((m) => [m.protocol, m]));
  const discovered: DiscoveredFile[] = [];

  for (const map of globMaps) {
    for (const [globPath, raw] of Object.entries(map)) {
      const relativePath = toRepoRelative(globPath);
      if (isAuxiliaryJson(relativePath)) continue;

      if (!isFormat2FixtureFile(raw)) {
        throw new Error(`Non-Format-2 fixture file discovered: ${relativePath}`);
      }
      const protocol = raw.protocol ?? protocolFromFixturePath(relativePath);
      if (!protocol) {
        throw new Error(
          `Format 2 fixture has no protocol field and is not under fixtures/<protocol>/: ${relativePath}`,
        );
      }
      const manifest = manifestByProtocol.get(protocol);
      if (!manifest) {
        throw new Error(
          `Format 2 fixture references unregistered protocol "${protocol}": ${relativePath}`,
        );
      }
      discovered.push({ relativePath, raw, manifest });
    }
  }

  return discovered.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export interface ReplayOnceOptions {
  readonly cf: { readonly country: string; readonly region: string; readonly city: string };
  readonly clientIp: string;
  readonly privacyOverrides?:
    | Readonly<{
        PRIVACY_COLLECT_IP?: string;
        PRIVACY_COLLECT_USER_AGENT?: string;
        PRIVACY_STRIP_URL_QUERY?: string;
      }>
    | undefined;
  readonly strictPrivacy?: boolean | undefined;
  readonly expectRequestLog?: boolean | undefined;
}

/**
 * A webhook created through the RevenueCat API has HMAC signing off, so its recorded deliveries
 * carry no signature (#129). They replay against the same token without a `signing_secret`, the
 * configuration spec 6.2 allows for that case. Only `origin: "recorded"` qualifies: a constructed
 * fixture that loses its signature still fails with 401.
 */
export function unsignedWebhookBindings(fixture: LoadedFixture): Record<string, string> {
  if (fixture.origin !== "recorded" || fixture.request.path !== "/webhooks/revenuecat") return {};
  const signed = Object.keys(fixture.request.headers).some(
    (name) => name.toLowerCase() === REVENUECAT_SIGNATURE_HEADER,
  );
  if (signed) return {};
  return {
    INGEST_WEBHOOK_REVENUECAT: JSON.stringify(
      credentials.webhooks.revenuecat.map(({ project, token }) => ({ project, token })),
    ),
  };
}

/**
 * Replays one fixture once through the real `hapsu-ingest` Worker (`SELF.fetch`), fixing
 * `Date` at `fixture.received_at`, clearing per-isolate caches directly (§7.2), stubbing
 * rate-limiter counters so large corpora do not self-throttle, and applying privacy overrides.
 */
export async function replayOnce(
  fixture: LoadedFixture,
  options: ReplayOnceOptions,
): Promise<ReplayPassOutput> {
  const parsedTime = Date.parse(fixture.received_at);
  if (Number.isNaN(parsedTime)) {
    throw new Error(`Fixture ${fixture.id} has invalid received_at: "${fixture.received_at}"`);
  }

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(parsedTime));
  const restoreRandomUuid = installDeterministicRandomUuid(fixture.id);

  const envPatch: Record<string, string> = options.strictPrivacy
    ? {
        PRIVACY_COLLECT_IP: "false",
        PRIVACY_COLLECT_USER_AGENT: "false",
        PRIVACY_STRIP_URL_QUERY: "true",
        ...options.privacyOverrides,
      }
    : { ...options.privacyOverrides };
  Object.assign(envPatch, unsignedWebhookBindings(fixture));

  const originalEnv: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(envPatch)) {
    originalEnv[k] = (env as unknown as Record<string, unknown>)[k];
    (env as unknown as Record<string, unknown>)[k] = v;
  }

  try {
    // Explicitly clear per-isolate caches as required by §7.2 (do not rely solely on fakeStreams).
    observedEdgeCache.clear();
    quarantineSampler.clear();

    const streams = fakeStreams();
    const logs = captureLogs();

    // Stub Workers Rate Limiting bindings so replaying hundreds of fixtures in <1 s
    // never trips the 500 req / 10 s IP limiter window (N5).
    vi.spyOn(env.IP_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
    vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValue({ success: true });

    const filteredHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(fixture.request.headers)) {
      if (!DROPPED_HEADERS.has(k.toLowerCase())) {
        filteredHeaders[k] = v;
      }
    }
    filteredHeaders["cf-connecting-ip"] = options.clientIp;

    const wireBytes =
      fixture.request.body_base64.length > 0 ? base64ToBytes(fixture.request.body_base64) : null;
    const query = fixture.request.query ? `?${fixture.request.query}` : "";
    const method = fixture.request.method.toUpperCase();

    const res = await SELF.fetch(`${ORIGIN}${fixture.request.path}${query}`, {
      method,
      headers: filteredHeaders,
      ...(wireBytes !== null && method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
        ? { body: wireBytes }
        : {}),
      cf: options.cf,
    } as RequestInit);

    const text = await res.text();
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }

    const reqLine = logs.requestLines()[0];
    if (options.expectRequestLog && !reqLine) {
      throw new Error(`Ingest replay for ${fixture.id} emitted no ingest.request log line`);
    }

    return {
      status: res.status,
      headers: headersToRecord(res.headers),
      body,
      events: streams.eventRows as Record<string, unknown>[],
      identityEdges: streams.edgeRows as Record<string, unknown>[],
      rejected: reqLine?.rejected ?? {},
      discarded: reqLine?.discarded ?? {},
      logsText: logs.text(),
      geoCountry: options.cf.country,
    };
  } finally {
    restoreRandomUuid();
    for (const [k, v] of Object.entries(originalEnv)) {
      (env as unknown as Record<string, unknown>)[k] = v;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}

export interface HarnessTestConfig {
  readonly skipGolden?: boolean;
  readonly dumpActual?: boolean;
  readonly filterProtocol?: string;
  readonly filterSender?: string;
  readonly filterFixture?: string;
  readonly importService?: string;
}

export function readHarnessTestConfig(): HarnessTestConfig {
  const raw = (env as unknown as Record<string, unknown>).HARNESS_TEST_CONFIG;
  if (typeof raw !== "string" || raw.length === 0) return {};
  try {
    return JSON.parse(raw) as HarnessTestConfig;
  } catch {
    return {};
  }
}

/**
 * Explicitly declared routes pending adapter implementation while their protocol already has an
 * attached adapter for other routes. Once the adapter registers a route below, this exception
 * stops applying automatically. Any other route missing from an attached adapter fails loudly
 * during Worker replay rather than downgrading to wire-only checks.
 */
const PENDING_UNADAPTED_ROUTES: readonly {
  readonly protocol: string;
  readonly method: string;
  readonly path: string;
  readonly senderIds: readonly string[];
}[] = [];

export function isExplicitlyPendingUnadaptedFixture(
  manifest: ProtocolHarness,
  senderId: string,
  method: string,
  routePath: string,
): boolean {
  if (!manifest.adapter) return true;
  const upper = method.toUpperCase();
  const routes = [...manifest.adapter.ingestRoutes, ...manifest.adapter.auxRoutes];
  const alreadyAdapted = routes.some(
    (r) => r.method.toUpperCase() === upper && matchRoutePattern(r.path, routePath) !== null,
  );
  if (alreadyAdapted) return false;
  return PENDING_UNADAPTED_ROUTES.some(
    (p) =>
      p.protocol === manifest.protocol &&
      p.method === upper &&
      p.path === routePath &&
      p.senderIds.includes(senderId),
  );
}

export async function runFixtureLayer1(
  fixture: LoadedFixture,
  manifest: ProtocolHarness,
  options: {
    readonly goldenRows?: RowsFile | undefined;
    readonly checkGolden?: boolean | undefined;
  } = {},
): Promise<{
  readonly outcome: FixtureOutcome;
  readonly passA?: ReplayPassOutput | undefined;
  readonly decodedText?: string | null | undefined;
  readonly privacyMarkers: {
    readonly hasClientIp: boolean;
    readonly hasUa: boolean;
    readonly hasUrlQuery: boolean;
  };
}> {
  const sender: Sender | undefined = manifest.senders.find((s) => s.id === fixture.sender.id);
  if (!sender) {
    throw new Error(`Fixture ${fixture.id} references unknown sender "${fixture.sender.id}"`);
  }

  const rawReq = fixtureToRawRequest(fixture);
  const classification = manifest.wire.classify(rawReq);
  const decoded = await manifest.wire.decode(rawReq);
  const wireEvents = classification.kind === "ingest" ? manifest.wire.events(decoded, rawReq) : [];

  // Unadapted protocol or explicitly declared pending Capture v1 route (§7.3, pending #64):
  // check decode, body_text integrity, and fake-keys-only. Any other route missing from an
  // attached adapter falls through to Worker replay and fails loudly as a regression.
  if (isExplicitlyPendingUnadaptedFixture(manifest, sender.id, rawReq.method, rawReq.path)) {
    const failures: FailureItem[] = [];
    if (decoded.parseError) {
      failures.push({
        fixtureId: fixture.id,
        protocol: manifest.protocol,
        senderId: sender.id,
        check: "fixture_decode",
        groupKey: "fixture_decode:parse_error",
        detail: decoded.parseError,
      });
    }
    if (
      fixture.request.body_text !== null &&
      decoded.text !== null &&
      decoded.text !== fixture.request.body_text
    ) {
      failures.push({
        fixtureId: fixture.id,
        protocol: manifest.protocol,
        senderId: sender.id,
        check: "fixture_body_integrity",
        groupKey: "fixture_body_integrity:mismatch",
        detail: "Decoded body_base64 does not match body_text",
      });
    }
    const allowedFakeKeys = new Set(Object.values(manifest.wire.fakeKeys));
    const foundKeys = manifest.wire.findKeys(decoded, rawReq);
    for (const key of foundKeys) {
      if (!allowedFakeKeys.has(key)) {
        failures.push({
          fixtureId: fixture.id,
          protocol: manifest.protocol,
          senderId: sender.id,
          check: "fake_keys_only",
          groupKey: "fake_keys_only",
          detail: "Fixture contains a credential not listed in manifest fakeKeys",
        });
        break;
      }
    }
    return {
      outcome: {
        fixture,
        routeKind: classification.kind,
        adapted: false,
        hasCallFacts: false,
        failures,
      },
      decodedText: decoded.text,
      privacyMarkers: { hasClientIp: false, hasUa: false, hasUrlQuery: false },
    };
  }

  const isIngest = classification.kind === "ingest";
  const passA = await replayOnce(fixture, {
    cf: SEOUL_CF,
    clientIp: fixture.client_ip,
    expectRequestLog: isIngest,
  });

  let passB: ReplayPassOutput | undefined;
  let strictPass: ReplayPassOutput | undefined;
  if (isIngest) {
    passB = await replayOnce(fixture, {
      cf: US_CF,
      clientIp: SECOND_CLIENT_IP,
      expectRequestLog: true,
    });
    strictPass = await replayOnce(fixture, {
      cf: SEOUL_CF,
      clientIp: fixture.client_ip,
      strictPrivacy: true,
      expectRequestLog: true,
    });
  }

  const layer1Failures = checkLayer1Invariants({
    fixture,
    manifest,
    sender,
    routeKind: classification.kind,
    decoded,
    wireEvents,
    credentialValues: CREDENTIAL_VALUES,
    passA,
    passB,
    strictPass,
  });

  // Layer 3 — golden rows (§7.2, H1b): run on ingest fixtures when enabled.
  const goldenFailures: FailureItem[] = [];
  if (isIngest && options.checkGolden) {
    if (!options.goldenRows) {
      goldenFailures.push({
        fixtureId: fixture.id,
        protocol: manifest.protocol,
        senderId: sender.id,
        check: "golden_rows",
        groupKey: "golden_rows:missing",
        detail: `No golden rows file found for ${fixture.id}`,
      });
    } else {
      const cmp = compareGoldenRows(
        fixture,
        { events: passA.events, identityEdges: passA.identityEdges },
        options.goldenRows,
      );
      goldenFailures.push(...cmp.failures);
    }
  }

  const markers = extractPrivacyMarkers(decoded, rawReq, manifest);
  return {
    outcome: {
      fixture,
      routeKind: classification.kind,
      adapted: true,
      hasCallFacts: false,
      failures: [...layer1Failures, ...goldenFailures],
    },
    passA,
    decodedText: decoded.text,
    privacyMarkers: {
      hasClientIp: fixture.client_ip.length > 0,
      hasUa: markers.userAgents.length > 0,
      hasUrlQuery: markers.urlTokens.length > 0,
    },
  };
}
