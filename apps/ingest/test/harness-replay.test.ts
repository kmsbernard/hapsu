// Generic Level 1 fixture replay suite (§7.1–7.3, §7.6).
// Protocol-agnostic: reads all registered manifests from @hapsu/harness/protocols, attaches
// Worker adapters by protocol name, loads every Format 2 and legacy fixture (including
// *-contract/ and recorded-web/), runs Layer 1 invariants, checks per-sender privacy marker
// presence, and produces the Level 1 coverage report.
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  allCredentialValues,
  attachAdapters,
  base64ToBytes,
  buildLevel1Report,
  checkLayer1Invariants,
  checkSenderPrivacyPresence,
  extractPrivacyMarkers,
  type FailureItem,
  type FixtureOutcome,
  type Format2Fixture,
  fixtureToRawRequest,
  type LegacyDirSidecar,
  loadFixtureFile,
  matchLegacySidecar,
  type ProtocolHarness,
  type ReplayPassOutput,
  type Sender,
} from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "@hapsu/harness/protocols";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Vite } from "vitest/node";
import { ADAPTERS } from "../src/index.ts";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF } from "./shell/helpers.ts";

declare global {
  interface ImportMeta {
    glob: Vite.ImportGlobFunction;
  }
}

const US_CF = { country: "US", region: "California", city: "San Francisco" };
const SECOND_CLIENT_IP = "198.51.100.20";
const DROPPED_HEADERS = new Set(["host", "content-length", "connection"]);

const CREDENTIAL_VALUES = allCredentialValues(credentials);
const MANIFESTS = attachAdapters(BUILTIN_PROTOCOLS, ADAPTERS);

// Load every JSON file under fixtures/ and apps/ingest/test/fixtures/ (excluding sidecar/rows/calls).
const REPO_FIXTURE_FILES = import.meta.glob<unknown>("../../../fixtures/**/*.json", {
  eager: true,
  import: "default",
});
const WEB_FIXTURE_FILES = import.meta.glob<unknown>("./fixtures/recorded-web/*.json", {
  eager: true,
  import: "default",
});

function toRepoRelative(globPath: string): string {
  if (globPath.startsWith("../../../")) return globPath.slice("../../../".length);
  if (globPath.startsWith("./")) return `apps/ingest/test/${globPath.slice(2)}`;
  return globPath;
}

function isAuxiliaryJson(path: string): boolean {
  return (
    path.endsWith(".rows.json") ||
    path.endsWith(".calls.json") ||
    path.endsWith("legacy-sidecars.json")
  );
}

interface DiscoveredFile {
  readonly relativePath: string;
  readonly raw: unknown;
  readonly manifest: ProtocolHarness;
  readonly sidecar?: LegacyDirSidecar | undefined;
}

function discoverCorpus(): readonly DiscoveredFile[] {
  const sidecarEntries: { manifest: ProtocolHarness; sidecar: LegacyDirSidecar }[] = [];
  for (const manifest of MANIFESTS) {
    for (const sidecar of manifest.legacySidecars ?? []) {
      sidecarEntries.push({ manifest, sidecar });
    }
  }
  const allSidecars = sidecarEntries.map((e) => e.sidecar);
  const manifestByProtocol = new Map(MANIFESTS.map((m) => [m.protocol, m]));

  const discovered: DiscoveredFile[] = [];
  const allGlobs: Record<string, unknown> = { ...REPO_FIXTURE_FILES, ...WEB_FIXTURE_FILES };

  for (const [globPath, raw] of Object.entries(allGlobs)) {
    const relativePath = toRepoRelative(globPath);
    if (isAuxiliaryJson(relativePath)) continue;

    // Native format 2 fixtures identify their protocol directly.
    if (
      typeof raw === "object" &&
      raw !== null &&
      (raw as { format?: unknown }).format === 2 &&
      typeof (raw as { protocol?: unknown }).protocol === "string"
    ) {
      const protocol = (raw as { protocol: string }).protocol;
      const manifest = manifestByProtocol.get(protocol);
      if (manifest) {
        discovered.push({ relativePath, raw, manifest });
      }
      continue;
    }

    // Legacy fixtures resolve via committed directory sidecars.
    const sidecar = matchLegacySidecar(relativePath, allSidecars);
    if (!sidecar) {
      throw new Error(`Unmapped fixture file (no format: 2 and no sidecar): ${relativePath}`);
    }
    const manifest = manifestByProtocol.get(sidecar.protocol);
    if (!manifest) {
      throw new Error(`Sidecar references unknown protocol "${sidecar.protocol}": ${relativePath}`);
    }
    discovered.push({ relativePath, raw, manifest, sidecar });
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

async function replayOnce(
  fixture: Format2Fixture,
  options: {
    readonly cf: { readonly country: string; readonly region: string; readonly city: string };
    readonly clientIp: string;
    readonly strictPrivacy?: boolean | undefined;
  },
): Promise<ReplayPassOutput> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(fixture.received_at));

  const strictVars = {
    PRIVACY_COLLECT_IP: "false",
    PRIVACY_COLLECT_USER_AGENT: "false",
    PRIVACY_STRIP_URL_QUERY: "true",
  } as const;
  const originalEnv: Record<string, unknown> = {};
  if (options.strictPrivacy) {
    for (const [k, v] of Object.entries(strictVars)) {
      originalEnv[k] = (env as unknown as Record<string, unknown>)[k];
      (env as unknown as Record<string, unknown>)[k] = v;
    }
  }

  try {
    const streams = fakeStreams();
    const logs = captureLogs();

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
    if (options.strictPrivacy) {
      for (const [k, v] of Object.entries(originalEnv)) {
        (env as unknown as Record<string, unknown>)[k] = v;
      }
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}

async function runFixtureLayer1(
  fixture: Format2Fixture,
  manifest: ProtocolHarness,
): Promise<{
  readonly outcome: FixtureOutcome;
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

  // Unadapted protocol (§7.3): check decode and fake-keys-only; do not fail or skip silently.
  if (!manifest.adapter) {
    const allowedFakeKeys = new Set(Object.values(manifest.wire.fakeKeys));
    const foundKeys = manifest.wire.findKeys(decoded, rawReq);
    const badKeys = foundKeys.filter((k) => !allowedFakeKeys.has(k));
    const failures: FailureItem[] = badKeys.map(() => ({
      fixtureId: fixture.id,
      protocol: manifest.protocol,
      senderId: sender.id,
      check: "fake_keys_only",
      groupKey: "fake_keys_only",
      detail: `Fixture contains a credential not listed in manifest fakeKeys`,
    }));
    return {
      outcome: {
        fixture,
        routeKind: classification.kind,
        adapted: false,
        hasCallFacts: false,
        failures,
      },
      privacyMarkers: { hasClientIp: false, hasUa: false, hasUrlQuery: false },
    };
  }

  const passA = await replayOnce(fixture, {
    cf: SEOUL_CF,
    clientIp: fixture.client_ip,
  });

  let passB: ReplayPassOutput | undefined;
  let strictPass: ReplayPassOutput | undefined;
  if (classification.kind === "ingest") {
    passB = await replayOnce(fixture, {
      cf: US_CF,
      clientIp: SECOND_CLIENT_IP,
    });
    strictPass = await replayOnce(fixture, {
      cf: SEOUL_CF,
      clientIp: fixture.client_ip,
      strictPrivacy: true,
    });
  }

  const failures = checkLayer1Invariants({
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

  const markers = extractPrivacyMarkers(decoded.json);
  return {
    outcome: {
      fixture,
      routeKind: classification.kind,
      adapted: true,
      hasCallFacts: false,
      failures,
    },
    privacyMarkers: {
      hasClientIp: fixture.client_ip.length > 0,
      hasUa: markers.userAgents.length > 0,
      hasUrlQuery: markers.urlTokens.length > 0,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("generic Level 1 fixture replay (H1a)", () => {
  const discovered = discoverCorpus();

  it("discovers every committed fixture file (including *-contract/ and recorded-web/)", () => {
    expect(discovered.length).toBeGreaterThanOrEqual(129);
  });

  it("replays every fixture through Layer 1 invariants and produces a PASS Level 1 report", async (ctx) => {
    const outcomes: FixtureOutcome[] = [];
    const privacyBySender = new Map<
      string,
      {
        protocol: string;
        sender: Sender;
        ingestCount: number;
        fixturesWithClientIp: number;
        fixturesWithUserAgent: number;
        fixturesWithUrlQuery: number;
      }
    >();

    for (const manifest of MANIFESTS) {
      for (const sender of manifest.senders) {
        privacyBySender.set(`${manifest.protocol}:${sender.id}`, {
          protocol: manifest.protocol,
          sender,
          ingestCount: 0,
          fixturesWithClientIp: 0,
          fixturesWithUserAgent: 0,
          fixturesWithUrlQuery: 0,
        });
      }
    }

    // Load every fixture first, then replay in chronological order of `received_at` so fake
    // clocks never move backwards across QuotaGate leases within a single Worker isolate.
    const loaded: { fixture: Format2Fixture; manifest: ProtocolHarness }[] = [];
    for (const item of discovered) {
      const fixtures = await loadFixtureFile(
        item.relativePath,
        item.raw,
        item.manifest,
        item.sidecar,
      );
      for (const fixture of fixtures) {
        loaded.push({ fixture, manifest: item.manifest });
      }
    }
    loaded.sort(
      (a, b) =>
        Date.parse(a.fixture.received_at) - Date.parse(b.fixture.received_at) ||
        a.fixture.id.localeCompare(b.fixture.id),
    );

    for (const { fixture, manifest } of loaded) {
      const { outcome, privacyMarkers } = await runFixtureLayer1(fixture, manifest);
      outcomes.push(outcome);
      if (outcome.routeKind === "ingest" && outcome.adapted) {
        const stat = privacyBySender.get(`${fixture.protocol}:${fixture.sender.id}`);
        if (stat) {
          stat.ingestCount++;
          if (privacyMarkers.hasClientIp) stat.fixturesWithClientIp++;
          if (privacyMarkers.hasUa) stat.fixturesWithUserAgent++;
          if (privacyMarkers.hasUrlQuery) stat.fixturesWithUrlQuery++;
        }
      }
    }

    const privacyFailures: FailureItem[] = [];
    for (const stat of privacyBySender.values()) {
      privacyFailures.push(...checkSenderPrivacyPresence(stat));
    }

    const report = buildLevel1Report({
      manifests: MANIFESTS,
      outcomes,
      extraFailures: privacyFailures,
    });
    (ctx.task.meta as { harnessReport?: unknown }).harnessReport = report;

    // Verify every fixture ran and none were silently skipped.
    const totalCovered = report.coverage.reduce((sum, c) => sum + c.total, 0);
    expect(totalCovered).toBe(outcomes.length);
    expect(totalCovered).toBeGreaterThan(300);

    // Every sender declared on our adapted manifests has fixtures covered.
    for (const cov of report.coverage) {
      expect(cov.skipped, `${cov.protocol}/${cov.senderId} skipped`).toBe(0);
      expect(cov.total, `${cov.protocol}/${cov.senderId} has fixtures`).toBeGreaterThan(0);
    }

    expect(report.failures, JSON.stringify(report.failures, null, 2)).toEqual([]);
    expect(report.verdict).toBe("PASS");
  }, 30_000);
});
