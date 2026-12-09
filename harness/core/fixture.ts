import { base64ToBytes } from "./encoding.ts";
import { matchRoutePattern } from "./registry.ts";
import type {
  FixtureExpect,
  FixtureResponse,
  Format2FixtureFile,
  LoadedFixture,
  ProtocolHarness,
  RawRequest,
  Sender,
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

/** Finds the manifest's planned stub response for a given method and path. */
export function findStubResponse(
  wire: WireSpec,
  method: string,
  path: string,
): FixtureResponse | undefined {
  const upper = method.toUpperCase();
  for (const stub of wire.stubResponses) {
    if (stub.method.toUpperCase() !== upper) continue;
    if (stub.path === "*" || stub.path === path || matchRoutePattern(stub.path, path) !== null) {
      return {
        status: stub.status,
        ...(stub.headers !== undefined ? { headers: stub.headers } : {}),
        body: stub.body,
      };
    }
  }
  return undefined;
}

/** Converts a LoadedFixture's request into a RawRequest for `WireSpec` methods. */
export function fixtureToRawRequest(fixture: LoadedFixture): RawRequest {
  const body =
    fixture.request.body_base64.length > 0 ? base64ToBytes(fixture.request.body_base64) : null;
  return {
    method: fixture.request.method,
    path: fixture.request.path,
    query: fixture.request.query,
    headers: fixture.request.headers,
    body,
  };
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
  const expect = mergeExpect(sender?.expect, raw.expect);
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
