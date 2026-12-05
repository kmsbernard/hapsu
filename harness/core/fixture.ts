import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  gunzipBytes,
  gzipBytes,
  isGzipMagic,
  utf8ToBytes,
} from "./encoding.ts";
import { matchRoutePattern } from "./registry.ts";
import type {
  FixtureExpect,
  FixtureResponse,
  Format2FixtureFile,
  LegacyDirSidecar,
  LegacyFileOverride,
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

function isGzipHeader(headers: Readonly<Record<string, string>>): boolean {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "content-encoding" && v.toLowerCase().includes("gzip")) {
      return true;
    }
  }
  return false;
}

function filenameOf(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx === -1 ? relativePath : relativePath.slice(idx + 1);
}

function stripExt(name: string): string {
  return name.endsWith(".json") ? name.slice(0, -5) : name;
}

function findSender(manifest: ProtocolHarness, senderId: string): Sender | undefined {
  return manifest.senders.find((s) => s.id === senderId);
}

/** Checks whether a parsed JSON object is a native Format 2 fixture file (§7.1). */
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
 * Finds the matching legacy directory sidecar for a repo-relative file path.
 * Matches only direct children of `sidecar.dir` (optional `file_prefix` disambiguates shared dirs).
 */
export function matchLegacySidecar(
  relativePath: string,
  sidecars: readonly LegacyDirSidecar[],
): LegacyDirSidecar | undefined {
  const normalized = relativePath.replace(/^\.?\//, "");
  const fileName = filenameOf(normalized);
  const matches = sidecars.filter((s) => {
    if (!normalized.startsWith(s.dir)) return false;
    const rest = normalized.slice(s.dir.length);
    if (rest.includes("/")) return false;
    if (s.file_prefix && !fileName.startsWith(s.file_prefix)) return false;
    return true;
  });
  if (matches.length > 1) {
    throw new Error(
      `Multiple legacy sidecars match ${relativePath}: ${matches.map((m) => m.protocol).join(", ")}`,
    );
  }
  return matches[0];
}

interface LegacyObjectBodyFile {
  method: string;
  path: string;
  query?: string;
  headers: Record<string, string>;
  body: unknown;
  receivedAt?: string;
  constructed?: boolean;
  scenario?: string;
  note?: string;
  recorded?: { platform?: string };
  sdk?: { name?: string; version?: string; gzip?: boolean };
}

interface LegacyTextBodyFile {
  scenario?: string;
  constructed?: boolean;
  method: string;
  path: string;
  query?: string;
  headers: Record<string, string>;
  body: string | null;
  raw_body_base64?: string;
  receivedAt?: string;
  recorded?: { platform?: string; seq?: number };
}

interface LegacyMultiRequestEntry {
  scenario: string;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  raw_body_base64: string;
  decoded: unknown;
}

interface LegacyMultiRequestFile {
  recorded: {
    sdk: string;
    version: string;
    mode: string;
    profile: string;
    device?: string;
  };
  requests: LegacyMultiRequestEntry[];
}

function resolveExpectedResponse(
  manifest: ProtocolHarness,
  method: string,
  path: string,
  override?: LegacyFileOverride,
): FixtureResponse {
  if (override?.response) return override.response;
  const stub = findStubResponse(manifest.wire, method, path);
  if (stub) return stub;
  throw new Error(
    `No stub response in manifest "${manifest.protocol}" for ${method} ${path} (and no sidecar response override)`,
  );
}

/**
 * Loads one fixture file (native Format 2 or any legacy shape) into one or more
 * in-memory `LoadedFixture` records (§7.1, §7.6). Never modifies files on disk.
 */
export async function loadFixtureFile(
  relativePath: string,
  raw: unknown,
  manifest: ProtocolHarness,
  sidecar?: LegacyDirSidecar,
): Promise<readonly LoadedFixture[]> {
  if (isFormat2FixtureFile(raw)) {
    const sender = findSender(manifest, raw.sender.id);
    const expect = mergeExpect(sender?.expect, raw.expect);
    const protocol = raw.protocol ?? protocolFromFixturePath(relativePath) ?? manifest.protocol;
    return [
      {
        format: 2,
        id: stripExt(relativePath),
        protocol,
        scenario: raw.scenario,
        seq: raw.seq,
        origin: raw.origin,
        upstream: raw.upstream,
        wire: "original",
        legacy: false,
        sender: raw.sender,
        received_at: raw.received_at,
        client_ip: raw.client_ip,
        request: raw.request,
        response: raw.response,
        expect,
      },
    ];
  }

  if (!sidecar) {
    throw new Error(`No legacy sidecar registered for ${relativePath}`);
  }

  const fileName = filenameOf(relativePath);
  const fileOverride = sidecar.file_overrides?.[fileName];
  const senderId = fileOverride?.sender_id ?? sidecar.default_sender_id;
  const sender = findSender(manifest, senderId);

  if (sidecar.shape === "multi-request") {
    const file = raw as LegacyMultiRequestFile;
    const results: LoadedFixture[] = [];
    for (let i = 0; i < file.requests.length; i++) {
      const req = file.requests[i] as LegacyMultiRequestEntry;
      const seq = i + 1;
      const paddedSeq = String(seq).padStart(2, "0");
      const reqOverride =
        sidecar.request_overrides?.[`${fileName}#${paddedSeq}`] ??
        sidecar.request_overrides?.[`${fileName}#${seq}`];
      const reqSenderId = reqOverride?.sender_id ?? senderId;
      const reqSender = findSender(manifest, reqSenderId);
      const expect = mergeExpect(
        reqSender?.expect,
        sidecar.default_expect,
        fileOverride?.expect,
        reqOverride?.expect,
      );

      const wireBytes = req.raw_body_base64
        ? base64ToBytes(req.raw_body_base64)
        : new Uint8Array(0);
      let bodyText: string | null = null;
      if (wireBytes.length > 0) {
        const plain = isGzipMagic(wireBytes) ? await gunzipBytes(wireBytes) : wireBytes;
        bodyText = bytesToUtf8(plain);
      }

      results.push({
        format: 2,
        id: `${stripExt(relativePath)}#${paddedSeq}`,
        protocol: manifest.protocol,
        scenario: `${file.recorded.mode}/${file.recorded.profile}/${req.scenario}`,
        seq,
        origin: reqOverride?.origin ?? fileOverride?.origin ?? sidecar.origin,
        upstream: sidecar.upstream,
        wire: "original",
        legacy: true,
        sender: {
          id: reqSenderId,
          ...(reqSender?.package !== undefined ? { package: reqSender.package } : {}),
          version: file.recorded.version || sidecar.version,
          ...(file.recorded.device !== undefined ? { device: file.recorded.device } : {}),
        },
        received_at:
          reqOverride?.received_at ?? fileOverride?.received_at ?? sidecar.default_received_at,
        client_ip: reqOverride?.client_ip ?? fileOverride?.client_ip ?? sidecar.default_client_ip,
        request: {
          method: req.method,
          path: req.path,
          query: req.query ?? "",
          headers: req.headers,
          body_base64: req.raw_body_base64 ?? "",
          body_text: bodyText,
        },
        response: resolveExpectedResponse(
          manifest,
          req.method,
          req.path,
          reqOverride ?? fileOverride,
        ),
        expect,
      });
    }
    return results;
  }

  const expect = mergeExpect(sender?.expect, sidecar.default_expect, fileOverride?.expect);

  if (sidecar.shape === "object-body") {
    const file = raw as LegacyObjectBodyFile;
    const bodyText =
      file.body === null || file.body === undefined ? null : JSON.stringify(file.body);
    let wireBytes: Uint8Array;
    if (bodyText === null) {
      wireBytes = new Uint8Array(0);
    } else {
      const plain = utf8ToBytes(bodyText);
      wireBytes = isGzipHeader(file.headers) ? await gzipBytes(plain) : plain;
    }
    const receivedAt = fileOverride?.received_at ?? file.receivedAt ?? sidecar.default_received_at;
    return [
      {
        format: 2,
        id: stripExt(relativePath),
        protocol: manifest.protocol,
        scenario: file.scenario ?? stripExt(fileName),
        seq: 1,
        origin: fileOverride?.origin ?? (file.constructed ? "constructed" : sidecar.origin),
        upstream: sidecar.upstream,
        wire: bodyText === null ? "original" : "reencoded",
        legacy: true,
        sender: {
          id: senderId,
          ...(sender?.package !== undefined
            ? { package: sender.package }
            : file.sdk?.name !== undefined
              ? { package: file.sdk.name }
              : {}),
          version: file.sdk?.version ?? sidecar.version,
          ...(file.recorded?.platform !== undefined ? { device: file.recorded.platform } : {}),
        },
        received_at: receivedAt,
        client_ip: fileOverride?.client_ip ?? sidecar.default_client_ip,
        request: {
          method: file.method,
          path: file.path,
          query: file.query ?? "",
          headers: file.headers,
          body_base64: bytesToBase64(wireBytes),
          body_text: bodyText,
        },
        response: resolveExpectedResponse(manifest, file.method, file.path, fileOverride),
        expect,
      },
    ];
  }

  // "text-body" legacy shape: only requests with `raw_body_base64` (or no body) stored wire bytes (§7.6).
  const file = raw as LegacyTextBodyFile;
  let wireBase64: string;
  let wireKind: "original" | "reencoded";
  if (file.raw_body_base64 !== undefined) {
    wireBase64 = file.raw_body_base64;
    wireKind = "original";
  } else if (file.body === null || file.body === undefined) {
    wireBase64 = "";
    wireKind = "original";
  } else if (isGzipHeader(file.headers)) {
    wireBase64 = bytesToBase64(await gzipBytes(utf8ToBytes(file.body)));
    wireKind = "reencoded";
  } else {
    wireBase64 = bytesToBase64(utf8ToBytes(file.body));
    wireKind = "reencoded";
  }

  return [
    {
      format: 2,
      id: stripExt(relativePath),
      protocol: manifest.protocol,
      scenario: file.scenario ?? stripExt(fileName),
      seq: file.recorded?.seq ?? 1,
      origin: fileOverride?.origin ?? (file.constructed ? "constructed" : sidecar.origin),
      upstream: sidecar.upstream,
      wire: wireKind,
      legacy: true,
      sender: {
        id: senderId,
        ...(sender?.package !== undefined ? { package: sender.package } : {}),
        version: sidecar.version,
        ...(file.recorded?.platform !== undefined ? { device: file.recorded.platform } : {}),
      },
      received_at: fileOverride?.received_at ?? file.receivedAt ?? sidecar.default_received_at,
      client_ip: fileOverride?.client_ip ?? sidecar.default_client_ip,
      request: {
        method: file.method,
        path: file.path,
        query: file.query ?? "",
        headers: file.headers,
        body_base64: wireBase64,
        body_text: file.body ?? null,
      },
      response: resolveExpectedResponse(manifest, file.method, file.path, fileOverride),
      expect,
    },
  ];
}
