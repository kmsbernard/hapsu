import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { fixtureToRawRequest } from "./fixture.ts";
import type {
  DecodedRequest,
  FailureItem,
  Format2Fixture,
  ProtocolHarness,
  Sender,
  WireEvent,
} from "./types.ts";

/** Result captured from a single replay pass through the Worker (or altered in self-tests). */
export interface ReplayPassOutput {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly events: readonly Record<string, unknown>[];
  readonly identityEdges: readonly Record<string, unknown>[];
  readonly rejected: Readonly<Record<string, number>>;
  readonly discarded: Readonly<Record<string, number>>;
  readonly logsText: string;
  readonly geoCountry?: string | undefined;
}

export interface Layer1Input {
  readonly fixture: Format2Fixture;
  readonly manifest: ProtocolHarness;
  readonly sender: Sender;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly decoded: DecodedRequest;
  readonly wireEvents: readonly WireEvent[];
  readonly credentialValues: readonly string[];
  readonly passA: ReplayPassOutput;
  /** Second pass under a different `request.cf` location & client IP (ingest routes). */
  readonly passB?: ReplayPassOutput | undefined;
  /** Third pass under strict privacy settings (ingest routes). */
  readonly strictPass?: ReplayPassOutput | undefined;
}

export interface PrivacyMarkers {
  readonly userAgents: readonly string[];
  readonly urlTokens: readonly string[];
}

function getHeaderCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as Record<string, unknown>).sort();
    const kb = Object.keys(b as Record<string, unknown>).sort();
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const key = ka[i] as string;
      if (key !== kb[i]) return false;
      if (!deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function countReasons(reasons: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of reasons) {
    out[r] = (out[r] ?? 0) + 1;
  }
  return out;
}

function sumCounts(counts: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const n of Object.values(counts)) total += n;
  return total;
}

const URL_KEYS = new Set([
  "url",
  "referrer",
  "$current_url",
  "$referrer",
  "$initial_current_url",
  "$initial_referrer",
  "$session_entry_url",
  "$session_entry_referrer",
]);

const UA_KEYS = new Set(["userAgent", "$raw_user_agent"]);

/**
 * Extracts User-Agent strings and URL query/fragment tokens from a decoded JSON payload so the
 * strict privacy pass can assert they were stripped (and corpus presence checks can prove they
 * existed in the input). Protocol-neutral: inspects standard object keys recursively.
 */
export function extractPrivacyMarkers(decodedJson: unknown): PrivacyMarkers {
  const userAgents = new Set<string>();
  const urlTokens = new Set<string>();

  const visit = (value: unknown, depth: number): void => {
    if (depth > 12 || value === null || value === undefined || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string") {
        if (UA_KEYS.has(k) && v.trim().length > 0) {
          userAgents.add(v);
        }
        if (URL_KEYS.has(k) && /^https?:\/\//i.test(v)) {
          try {
            const parsed = new URL(v);
            if (parsed.search.length > 1) {
              for (const [pk, pv] of parsed.searchParams.entries()) {
                urlTokens.add(pv.length > 0 ? `${pk}=${pv}` : `${pk}=`);
              }
            }
            if (parsed.hash.length > 1) {
              urlTokens.add(parsed.hash);
            }
          } catch {
            // ignore unparseable URL
          }
        }
      } else if (typeof v === "object" && v !== null) {
        visit(v, depth + 1);
      }
    }
  };

  visit(decodedJson, 0);
  return { userAgents: [...userAgents], urlTokens: [...urlTokens] };
}

/**
 * Evaluates all Layer 1 invariants (§7.2) for a single fixture replay.
 * Pure, deterministic, and completely protocol-agnostic.
 */
export function checkLayer1Invariants(input: Layer1Input): readonly FailureItem[] {
  const { fixture, manifest, sender, routeKind, decoded, wireEvents, passA, passB, strictPass } =
    input;
  const failures: FailureItem[] = [];

  const fail = (check: string, groupKey: string, detail: string): void => {
    failures.push({
      fixtureId: fixture.id,
      protocol: manifest.protocol,
      senderId: sender.id,
      check,
      groupKey,
      detail,
    });
  };

  // 0. Fixture integrity: body_text matches decoded wire bytes (when both present, §7.1)
  if (fixture.request.body_text !== null && decoded.text !== null) {
    if (decoded.text !== fixture.request.body_text) {
      fail(
        "fixture_body_integrity",
        "fixture_body_integrity:mismatch",
        `Decoded body_base64 does not match body_text`,
      );
    }
  }

  // 1. Response status, body, and CORS conformance
  if (passA.status !== fixture.response.status) {
    fail(
      "response_status",
      `response_status:${fixture.response.status}->${passA.status}`,
      `Expected status ${fixture.response.status}, got ${passA.status}`,
    );
  }
  if (fixture.response.status !== 204 && !deepEqual(passA.body, fixture.response.body)) {
    fail(
      "response_body",
      `response_body:${fixture.request.method}:${fixture.request.path}`,
      `Expected body ${JSON.stringify(fixture.response.body)}, got ${JSON.stringify(passA.body)}`,
    );
  }

  const reqOrigin = getHeaderCI(fixture.request.headers, "origin");
  if (reqOrigin) {
    const allowOrigin = getHeaderCI(passA.headers, "access-control-allow-origin");
    const allowCreds = getHeaderCI(passA.headers, "access-control-allow-credentials");
    if (allowOrigin !== reqOrigin && allowOrigin !== "*") {
      fail(
        "response_cors",
        "response_cors:allow_origin",
        `Expected Access-Control-Allow-Origin to echo "${reqOrigin}" (or "*"), got "${allowOrigin ?? ""}"`,
      );
    }
    if (allowOrigin === reqOrigin && allowCreds?.toLowerCase() !== "true") {
      fail(
        "response_cors",
        "response_cors:allow_credentials",
        `Expected Access-Control-Allow-Credentials "true" for echoed origin, got "${allowCreds ?? ""}"`,
      );
    }
    if (fixture.request.method.toUpperCase() === "OPTIONS") {
      const reqMethod = getHeaderCI(fixture.request.headers, "access-control-request-method");
      const allowMethods = getHeaderCI(passA.headers, "access-control-allow-methods") ?? "";
      if (
        reqMethod &&
        !allowMethods
          .split(",")
          .map((m) => m.trim().toUpperCase())
          .includes(reqMethod.toUpperCase())
      ) {
        fail(
          "response_cors",
          "response_cors:allow_methods",
          `Preflight Access-Control-Allow-Methods "${allowMethods}" does not include "${reqMethod}"`,
        );
      }
      const reqHeaders = getHeaderCI(fixture.request.headers, "access-control-request-headers");
      const allowHeaders = (getHeaderCI(passA.headers, "access-control-allow-headers") ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
      if (reqHeaders) {
        const missing = reqHeaders
          .split(",")
          .map((h) => h.trim().toLowerCase())
          .filter((h) => h.length > 0 && !allowHeaders.includes("*") && !allowHeaders.includes(h));
        if (missing.length > 0) {
          fail(
            "response_cors",
            "response_cors:allow_headers",
            `Preflight Access-Control-Allow-Headers missing: ${missing.join(", ")}`,
          );
        }
      }
    }
  }

  // Credential leak check (applies to every pass, ingest and aux alike)
  const rawReq = fixtureToRawRequest(fixture);
  const requestKeys = manifest.wire.findKeys(decoded, rawReq);
  const keysToCheck = [...new Set([...input.credentialValues, ...requestKeys])].filter(
    (k) => k.length > 0,
  );
  const passesForLeaks: readonly [string, ReplayPassOutput | undefined][] = [
    ["passA", passA],
    ["passB", passB],
    ["strict", strictPass],
  ];
  for (const [passName, pass] of passesForLeaks) {
    if (!pass) continue;
    const serialized = JSON.stringify([pass.events, pass.identityEdges, pass.logsText]);
    for (const key of keysToCheck) {
      if (serialized.includes(key)) {
        fail(
          "key_leak",
          `key_leak:${passName}`,
          `Credential value leaked into ${passName} rows or logs`,
        );
        break;
      }
    }
  }

  // Aux routes must emit zero rows and zero edges.
  if (routeKind === "aux") {
    if (passA.events.length !== 0 || passA.identityEdges.length !== 0) {
      fail(
        "aux_zero_rows",
        "aux_zero_rows",
        `Aux route emitted ${passA.events.length} events and ${passA.identityEdges.length} edges`,
      );
    }
    return failures;
  }

  if (routeKind === "unknown") {
    fail(
      "unknown_route",
      `unknown_route:${fixture.request.method}:${fixture.request.path}`,
      `Manifest classified ${fixture.request.method} ${fixture.request.path} as unknown`,
    );
    return failures;
  }

  // 2. Stream schema validity (events + identity_edges)
  for (let i = 0; i < passA.events.length; i++) {
    const parsed = eventsRowSchema.safeParse(passA.events[i]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      fail(
        "schema_events",
        `schema_events:${issue?.path.join(".") ?? "root"}`,
        `Event row ${i} failed eventsRowSchema: ${issue?.message ?? "invalid"}`,
      );
    }
  }
  for (let i = 0; i < passA.identityEdges.length; i++) {
    const parsed = identityEdgesRowSchema.safeParse(passA.identityEdges[i]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      fail(
        "schema_edges",
        `schema_edges:${issue?.path.join(".") ?? "root"}`,
        `Edge row ${i} failed identityEdgesRowSchema: ${issue?.message ?? "invalid"}`,
      );
    }
  }

  // 3. Declared rejections & discards
  const expectedRejected = countReasons(fixture.expect.rejected);
  if (!deepEqual(passA.rejected, expectedRejected)) {
    fail(
      "declared_rejections",
      `declared_rejections:${JSON.stringify(passA.rejected)}`,
      `Expected rejected=${JSON.stringify(expectedRejected)}, got ${JSON.stringify(passA.rejected)}`,
    );
  }
  if (!deepEqual(passA.discarded, fixture.expect.discarded)) {
    fail(
      "declared_discards",
      `declared_discards:${JSON.stringify(passA.discarded)}`,
      `Expected discarded=${JSON.stringify(fixture.expect.discarded)}, got ${JSON.stringify(passA.discarded)}`,
    );
  }

  // 4. Row count & event_id preservation
  const rejectedTotal = sumCounts(expectedRejected);
  const discardedTotal = sumCounts(fixture.expect.discarded);
  const expectedRowCount = wireEvents.length - rejectedTotal - discardedTotal;
  if (passA.events.length !== expectedRowCount) {
    fail(
      "row_count",
      `row_count:expected_${expectedRowCount}_got_${passA.events.length}`,
      `Expected ${expectedRowCount} rows (${wireEvents.length} input - ${rejectedTotal} rejected - ${discardedTotal} discarded), got ${passA.events.length}`,
    );
  }

  const wireIds = wireEvents
    .map((e) => e.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const allWireIdsPreservable =
    wireIds.length === wireEvents.length && wireIds.every((id) => id.length <= 128);
  if (wireEvents.length > 0 && allWireIdsPreservable) {
    const rowIds = passA.events.map((r) => String(r.event_id ?? ""));
    if (rejectedTotal === 0 && discardedTotal === 0) {
      const sortedWire = [...wireIds].sort();
      const sortedRow = [...rowIds].sort();
      if (!deepEqual(sortedRow, sortedWire)) {
        fail(
          "event_ids",
          "event_ids:mismatch",
          `Emitted event_ids do not match input wire event IDs`,
        );
      }
    } else {
      const wireIdSet = new Set(wireIds);
      const unexpected = rowIds.filter((id) => !wireIdSet.has(id));
      if (unexpected.length > 0) {
        fail(
          "event_ids",
          "event_ids:unexpected",
          `Emitted event_ids not present in wire events: ${unexpected.slice(0, 5).join(", ")}`,
        );
      }
    }
  }

  // 5. Time basis
  const allowedBases = new Set(fixture.expect.time_basis);
  for (let i = 0; i < passA.events.length; i++) {
    const basis = String(passA.events[i]?.time_basis ?? "");
    if (!allowedBases.has(basis)) {
      fail(
        "time_basis",
        `time_basis:${basis}`,
        `Row ${i} has time_basis="${basis}", allowed: [${fixture.expect.time_basis.join(", ")}]`,
      );
    }
  }

  // 6. Attribution: source_protocol & sdk_name
  const allowedSdkNames = new Set(sender.reportsAs);
  for (let i = 0; i < passA.events.length; i++) {
    const row = passA.events[i] as Record<string, unknown>;
    if (row.source_protocol !== manifest.protocol) {
      fail(
        "source_protocol",
        `source_protocol:${String(row.source_protocol)}`,
        `Row ${i} has source_protocol="${String(row.source_protocol)}", expected "${manifest.protocol}"`,
      );
    }
    const sdkName = row.sdk_name;
    if (sdkName === null || sdkName === undefined) {
      if (!fixture.expect.sdk_name_nullable) {
        fail(
          "sdk_name",
          "sdk_name:null",
          `Row ${i} has NULL sdk_name (not declared nullable in expect)`,
        );
      }
    } else if (typeof sdkName !== "string" || !allowedSdkNames.has(sdkName)) {
      fail(
        "sdk_name",
        `sdk_name:${String(sdkName)}`,
        `Row ${i} has sdk_name="${String(sdkName)}", expected one of [${sender.reportsAs.join(", ")}]`,
      );
    }
  }

  // 7. Geo independence / application (two-location replay)
  if (passB) {
    const expectGeo = sender.class === "client" && fixture.expect.geo !== false;
    if (!expectGeo) {
      if (
        !deepEqual(passA.events, passB.events) ||
        !deepEqual(passA.identityEdges, passB.identityEdges)
      ) {
        fail(
          "geo",
          `geo:unexpected_dependence:${sender.class}`,
          `Rows differed between two request.cf locations / client IPs despite geo disabled or server sender`,
        );
      }
    } else {
      for (let i = 0; i < passA.events.length; i++) {
        const cA = passA.events[i]?.country_code;
        if (passA.geoCountry && cA !== passA.geoCountry) {
          fail(
            "geo",
            `geo:expected_${passA.geoCountry}_got_${String(cA)}`,
            `Pass A row ${i} expected country_code="${passA.geoCountry}", got "${String(cA)}"`,
          );
        }
      }
      for (let i = 0; i < passB.events.length; i++) {
        const cB = passB.events[i]?.country_code;
        if (passB.geoCountry && cB !== passB.geoCountry) {
          fail(
            "geo",
            `geo:expected_${passB.geoCountry}_got_${String(cB)}`,
            `Pass B row ${i} expected country_code="${passB.geoCountry}", got "${String(cB)}"`,
          );
        }
      }
    }
  }

  // 9. Strict privacy pass
  if (strictPass) {
    const baseIds = passA.events.map((r) => r.event_id);
    const strictIds = strictPass.events.map((r) => r.event_id);
    if (!deepEqual(baseIds, strictIds)) {
      fail(
        "privacy",
        "privacy:event_ids_changed",
        `Strict privacy pass altered event_ids (base=${baseIds.length}, strict=${strictIds.length})`,
      );
    }
    if (strictPass.identityEdges.length !== passA.identityEdges.length) {
      fail(
        "privacy",
        "privacy:edge_count_changed",
        `Strict privacy pass altered edge count (base=${passA.identityEdges.length}, strict=${strictPass.identityEdges.length})`,
      );
    }

    const strictSerialized = JSON.stringify([
      strictPass.events,
      strictPass.identityEdges,
      strictPass.logsText,
    ]);

    if (fixture.client_ip && strictSerialized.includes(fixture.client_ip)) {
      fail(
        "privacy",
        "privacy:client_ip_leaked",
        `Strict privacy pass retained client_ip "${fixture.client_ip}"`,
      );
    }

    const markers = extractPrivacyMarkers(decoded.json);
    for (const ua of markers.userAgents) {
      if (strictSerialized.includes(ua)) {
        fail(
          "privacy",
          "privacy:user_agent_leaked",
          `Strict privacy pass retained User-Agent "${ua.slice(0, 60)}"`,
        );
        break;
      }
    }
    for (const token of markers.urlTokens) {
      if (strictSerialized.includes(token)) {
        fail(
          "privacy",
          `privacy:url_query_leaked:${token}`,
          `Strict privacy pass retained URL query/fragment token "${token}"`,
        );
        break;
      }
    }
  }

  return failures;
}

export interface SenderPrivacyCorpusStats {
  readonly protocol: string;
  readonly sender: Sender;
  readonly ingestCount: number;
  readonly fixturesWithClientIp: number;
  readonly fixturesWithUserAgent: number;
  readonly fixturesWithUrlQuery: number;
}

/**
 * Per-sender presence check for the strict privacy pass (§7.2 row 9).
 * Prevents vacuously passing privacy checks when a sender's corpus lacks markers.
 */
export function checkSenderPrivacyPresence(
  stats: SenderPrivacyCorpusStats,
): readonly FailureItem[] {
  const failures: FailureItem[] = [];
  if (stats.ingestCount === 0) return failures;

  if (stats.sender.class === "client" && stats.fixturesWithClientIp === 0) {
    failures.push({
      fixtureId: `${stats.protocol}/${stats.sender.id}`,
      protocol: stats.protocol,
      senderId: stats.sender.id,
      check: "privacy_presence",
      groupKey: "privacy_presence:client_ip",
      detail: `Client sender "${stats.sender.id}" corpus has no fixture with client_ip`,
    });
  }

  if (stats.sender.expectsBrowserPrivacyMarkers) {
    if (stats.fixturesWithUserAgent === 0) {
      failures.push({
        fixtureId: `${stats.protocol}/${stats.sender.id}`,
        protocol: stats.protocol,
        senderId: stats.sender.id,
        check: "privacy_presence",
        groupKey: "privacy_presence:user_agent",
        detail: `Sender "${stats.sender.id}" corpus has no fixture carrying a User-Agent marker`,
      });
    }
    if (stats.fixturesWithUrlQuery === 0) {
      failures.push({
        fixtureId: `${stats.protocol}/${stats.sender.id}`,
        protocol: stats.protocol,
        senderId: stats.sender.id,
        check: "privacy_presence",
        groupKey: "privacy_presence:url_query",
        detail: `Sender "${stats.sender.id}" corpus has no fixture carrying a URL query marker`,
      });
    }
  }

  return failures;
}
