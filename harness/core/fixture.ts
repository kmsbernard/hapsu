import { base64ToBytes, bytesToUtf8 } from "./encoding.ts";
import { matchRoutePattern } from "./registry.ts";
import type {
  FixtureExpect,
  FixtureRequest,
  FixtureResponse,
  Format2FixtureFile,
  LoadedFixture,
  ProtocolHarness,
  RawRequest,
  Sender,
  StubMatch,
  StubResponse,
  WireSpec,
} from "./types.ts";

export const DEFAULT_EXPECT: FixtureExpect = {
  rejected: [],
  discarded: {},
  time_basis: ["client", "corrected"],
};

export function mergeExpect(
  ...layers: readonly (Partial<FixtureExpect> | undefined)[]
): FixtureExpect {
  let rejected: readonly string[] = DEFAULT_EXPECT.rejected;
  let discarded: Readonly<Record<string, number>> = DEFAULT_EXPECT.discarded;
  let timeBasis: readonly string[] = DEFAULT_EXPECT.time_basis;
  let geo: boolean | undefined;
  let sdkNameNullable: boolean | undefined;

  for (const layer of layers) {
    if (!layer) continue;
    if (layer.rejected !== undefined) rejected = layer.rejected;
    if (layer.discarded !== undefined) discarded = layer.discarded;
    if (layer.time_basis !== undefined) timeBasis = layer.time_basis;
    if (layer.geo !== undefined) geo = layer.geo;
    if (layer.sdk_name_nullable !== undefined) sdkNameNullable = layer.sdk_name_nullable;
  }

  return {
    rejected,
    discarded,
    time_basis: timeBasis,
    ...(geo !== undefined ? { geo } : {}),
    ...(sdkNameNullable !== undefined ? { sdk_name_nullable: sdkNameNullable } : {}),
  };
}

function stubToResponse(stub: StubResponse): FixtureResponse {
  return {
    status: stub.status,
    ...(stub.headers !== undefined ? { headers: stub.headers } : {}),
    body: stub.body,
  };
}

function methodPathMatches(stub: StubResponse, method: string, path: string): boolean {
  if (stub.method.toUpperCase() !== method.toUpperCase()) return false;
  return stub.path === "*" || stub.path === path || matchRoutePattern(stub.path, path) !== null;
}

function searchParams(raw: string): URLSearchParams {
  return new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
}

function fieldsHold(
  expected: Readonly<Record<string, string>> | undefined,
  actual: URLSearchParams,
): boolean {
  if (!expected) return true;
  for (const [key, value] of Object.entries(expected)) {
    if (actual.get(key) !== value) return false;
  }
  return true;
}

function headersHold(
  expected: Readonly<Record<string, string>> | undefined,
  headers: Readonly<Record<string, string>>,
): boolean {
  if (!expected) return true;
  const lower = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) lower.set(key.toLowerCase(), value);
  for (const [key, value] of Object.entries(expected)) {
    if (lower.get(key.toLowerCase()) !== value) return false;
  }
  return true;
}

/** True when every present field of `match` holds. An omitted match always holds. */
function stubMatchHolds(match: StubMatch | undefined, request: RawRequest): boolean {
  if (!match) return true;
  if (!fieldsHold(match.query, searchParams(request.query))) return false;
  if (match.form) {
    const form =
      request.body && request.body.length > 0
        ? searchParams(bytesToUtf8(request.body))
        : new URLSearchParams();
    if (!fieldsHold(match.form, form)) return false;
  }
  return headersHold(match.headers, request.headers);
}

function selectStub(
  wire: WireSpec,
  request: RawRequest,
  applyMatch: boolean,
): FixtureResponse | undefined {
  for (const stub of wire.stubResponses) {
    if (!methodPathMatches(stub, request.method, request.path)) continue;
    if (applyMatch && !stubMatchHolds(stub.match, request)) continue;
    return stubToResponse(stub);
  }
  return undefined;
}

/**
 * First stub whose method and path match. `match` is ignored, so a caller that
 * only has method and path still gets the first route entry.
 */
export function findStubResponse(
  wire: WireSpec,
  method: string,
  path: string,
): FixtureResponse | undefined {
  return selectStub(wire, { method, path, query: "", headers: {}, body: null }, false);
}

/**
 * First stub whose method, path, and data-only `match` all hold.
 * A more specific entry listed earlier overrides a later plain entry.
 */
export function findStubResponseFor(
  wire: WireSpec,
  request: RawRequest,
): FixtureResponse | undefined {
  return selectStub(wire, request, true);
}

function fixtureRequestToRawRequest(request: FixtureRequest): RawRequest {
  const body = request.body_base64.length > 0 ? base64ToBytes(request.body_base64) : null;
  return {
    method: request.method,
    path: request.path,
    query: request.query,
    headers: request.headers,
    body,
  };
}

/** Converts a LoadedFixture's request into a RawRequest for `WireSpec` methods. */
export function fixtureToRawRequest(fixture: LoadedFixture): RawRequest {
  return fixtureRequestToRawRequest(fixture.request);
}

/**
 * Infers the protocol name from a standard fixture path `fixtures/<protocol>/...` (§7.1).
 * Returns undefined if the path does not start with `fixtures/<protocol>/`.
 */
export function protocolFromFixturePath(relativePath: string): string | undefined {
  const normalized = relativePath.replace(/^\.?\//, "");
  const parts = normalized.split("/");
  if (parts[0] === "fixtures" && parts.length >= 3 && parts[1]) {
    return parts[1];
  }
  return undefined;
}

function stripExt(name: string): string {
  return name.endsWith(".json") ? name.slice(0, -5) : name;
}

function findSender(manifest: ProtocolHarness, senderId: string): Sender | undefined {
  return manifest.senders.find((s) => s.id === senderId);
}

/** Checks whether a parsed JSON object is a Format 2 fixture file (§7.1). */
export function isFormat2FixtureFile(raw: unknown): raw is Format2FixtureFile {
  return (
    typeof raw === "object" &&
    raw !== null &&
    (raw as { format?: unknown }).format === 2 &&
    typeof (raw as { request?: unknown }).request === "object" &&
    (raw as { request?: unknown }).request !== null
  );
}

/**
 * Loads one Format 2 fixture file into an in-memory `LoadedFixture` record (§7.1).
 * Rejects any non-Format-2 payload.
 */
export function loadFixtureFile(
  relativePath: string,
  raw: unknown,
  manifest: ProtocolHarness,
): LoadedFixture {
  if (!isFormat2FixtureFile(raw)) {
    throw new Error(`Expected Format 2 fixture (format: 2) for ${relativePath}`);
  }
  const sender = findSender(manifest, raw.sender.id);
  const requestExpect = manifest.wire.defaultExpect?.(
    fixtureRequestToRawRequest(raw.request),
    sender,
  );
  const expect = mergeExpect(sender?.expect, requestExpect, raw.expect);
  const protocol = raw.protocol ?? protocolFromFixturePath(relativePath) ?? manifest.protocol;
  return {
    format: 2,
    id: stripExt(relativePath),
    protocol,
    scenario: raw.scenario,
    seq: raw.seq,
    origin: raw.origin,
    upstream: raw.upstream,
    wire: raw.wire ?? "original",
    sender: raw.sender,
    received_at: raw.received_at,
    client_ip: raw.client_ip,
    request: raw.request,
    response: raw.response,
    expect,
  };
}
