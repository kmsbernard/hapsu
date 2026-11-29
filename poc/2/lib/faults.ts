/**
 * Fault injection: request plans, bodies and expected outcomes.
 *
 * Every fault request is sent once (no retry) and its answer is compared with `expect`. Events in
 * fault requests use lane `x` (must never be stored) or `f` (byte flood: stored only when the
 * answer was 2xx). The schema-violation and send-failure faults ride on normal traffic instead
 * (see generator.ts): their good events are lane `e` and must be present once acknowledged.
 */

import { gzipSync } from "node:zlib";
import type { Lane } from "./ids.ts";
import {
  type BuiltRequest,
  encodeBody,
  envelope,
  laneEvents,
  type PayloadContext,
  PROFILE_PATHS,
  profileHeaders,
} from "./payloads.ts";
import type { ReqState } from "./state.ts";
import type { Expectation, FaultKind, Profile, ReqRecord } from "./types.ts";

export type PlannedRequest = Omit<ReqRecord, "t" | "id" | "at">;

export interface FaultKeys {
  readonly writeKey: string;
  /** Second key for the byte flood, so the main key is never byte-limited. */
  readonly floodWriteKey: string | null;
}

export const EXPECTATIONS: Readonly<Partial<Record<FaultKind, Expectation>>> = {
  gzip_bomb: { statuses: [413], codes: ["body_too_large"] },
  // Content-Length over the limit is refused before the body is read.
  oversize_plain: { statuses: [413], codes: ["wire_too_large", "body_too_large"] },
  oversize_gzip: { statuses: [413], codes: ["body_too_large"] },
  too_many_events: { statuses: [413], codes: ["too_many_events"] },
  malformed_json: { statuses: [400], codes: ["malformed_body"] },
  bad_gzip: { statuses: [400], codes: ["bad_gzip"] },
  unknown_key: { statuses: [401], codes: ["unknown_write_key"] },
  ip_rate_limit: { statuses: [401, 429], codes: ["unknown_write_key", "rate_limited"] },
  byte_rate_limit: { statuses: [200, 429], codes: ["byte_limited"] },
};

/** Decompressed size of a gzip bomb: twelve times the 5 MB limit. */
export const BOMB_BYTES = 60_000_000;
/** Body size of the oversize faults: 5.4 MB, over the 5,000,000-byte limit. */
const OVERSIZE_EVENTS = 30;
const OVERSIZE_PADDING = 180_000;
const FLOOD_EVENTS = 30;
const FLOOD_PADDING = 33_000;

type Alloc = (lane: Lane, n: number) => number;

function plan(
  kind: FaultKind,
  profile: Profile,
  gzip: boolean,
  lanes: Partial<Record<"x" | "f", readonly [number, number]>>,
): PlannedRequest {
  const expect = EXPECTATIONS[kind];
  return {
    kind,
    profile,
    target: "main",
    gzip,
    retry: false,
    ...lanes,
    ...(expect && { expect }),
  };
}

/** Requests for one injection of a standalone fault (not schema_violation or send_failure). */
export function planFault(
  kind: FaultKind,
  alloc: Alloc,
  options: { maxBatchEvents: number; ipFloodRequests: number; byteFloodRequests: number },
): PlannedRequest[] {
  switch (kind) {
    case "gzip_bomb":
      return [plan(kind, "segment-py", true, { x: [alloc("x", 3), 3] })];
    case "oversize_plain":
      return [
        plan(kind, "segment-py", false, { x: [alloc("x", OVERSIZE_EVENTS), OVERSIZE_EVENTS] }),
      ];
    case "oversize_gzip":
      return [
        plan(kind, "posthog-py", true, { x: [alloc("x", OVERSIZE_EVENTS), OVERSIZE_EVENTS] }),
      ];
    case "too_many_events": {
      const n = options.maxBatchEvents + 1;
      return [plan(kind, "segment-rn", false, { x: [alloc("x", n), n] })];
    }
    case "malformed_json":
      return [plan(kind, "posthog-rn", false, { x: [alloc("x", 2), 2] })];
    case "bad_gzip":
      return [plan(kind, "posthog-py", true, { x: [alloc("x", 2), 2] })];
    case "unknown_key":
      return [plan(kind, "segment-rn", false, { x: [alloc("x", 3), 3] })];
    case "ip_rate_limit":
      return Array.from({ length: options.ipFloodRequests }, () =>
        plan(kind, "segment-rn", false, {}),
      );
    case "byte_rate_limit":
      return Array.from({ length: options.byteFloodRequests }, () =>
        plan(kind, "segment-py", true, { f: [alloc("f", FLOOD_EVENTS), FLOOD_EVENTS] }),
      );
    case "schema_violation":
    case "send_failure":
      return [];
  }
}

function padded(ctx: PayloadContext, rec: ReqRecord, bytes: number): unknown[] {
  // Highly compressible padding: the limits count decompressed bytes.
  const pad = "p".repeat(bytes);
  const events = rec.x
    ? laneEvents(ctx, rec, "x", rec.x)
    : laneEvents(ctx, rec, "f", rec.f ?? [0, 0]);
  return events.map((e) => ({
    ...e,
    properties: { ...((e.properties as Record<string, unknown>) ?? {}), padding: pad },
  }));
}

function xEvents(ctx: PayloadContext, rec: ReqRecord): unknown[] {
  // Well-formed events in lane x: they must be absent because the whole request is refused.
  return laneEvents(ctx, rec, "x", rec.x ?? [0, 0]);
}

function request(
  profile: Profile,
  headers: Record<string, string>,
  body: Uint8Array,
  rawBytes: number,
): BuiltRequest {
  return { method: "POST", path: PROFILE_PATHS[profile], headers, body, rawBytes };
}

let bombCache: { prefix: string; body: Uint8Array } | null = null;

/** The HTTP request for a fault record. */
export function buildFaultRequest(
  ctx: PayloadContext,
  rec: ReqRecord,
  sentAt: Date,
  keys: FaultKeys,
): BuiltRequest {
  const kind = rec.kind as FaultKind;
  const h = (key: string, gzip: boolean) =>
    profileHeaders(rec.profile, key, gzip) as Record<string, string>;
  switch (kind) {
    case "gzip_bomb": {
      // `{"batch":[...],"sentAt":...,"writeKey":...` + 60 MB of JSON whitespace + `}`: valid
      // JSON if fully read, so only the decompressed-size limit can stop it.
      const head = JSON.stringify(envelope(rec.profile, xEvents(ctx, rec), keys.writeKey, sentAt));
      const prefix = head.slice(0, -1);
      if (bombCache?.prefix !== prefix) {
        const raw = Buffer.concat([
          Buffer.from(prefix),
          Buffer.alloc(BOMB_BYTES, 0x20),
          Buffer.from("}"),
        ]);
        bombCache = { prefix, body: gzipSync(raw, { level: 9 }) };
      }
      return request(rec.profile, h(keys.writeKey, true), bombCache.body, BOMB_BYTES);
    }
    case "oversize_plain":
    case "oversize_gzip": {
      const events = padded(ctx, rec, OVERSIZE_PADDING);
      const json = envelope(rec.profile, events, keys.writeKey, sentAt);
      const { body, rawBytes } = encodeBody(json, rec.gzip);
      return request(rec.profile, h(keys.writeKey, rec.gzip), body, rawBytes);
    }
    case "too_many_events":
    case "unknown_key": {
      const key = kind === "unknown_key" ? `${ctx.runId}-not-a-key` : keys.writeKey;
      const json = envelope(rec.profile, xEvents(ctx, rec), key, sentAt);
      const { body, rawBytes } = encodeBody(json, false);
      return request(rec.profile, h(key, false), body, rawBytes);
    }
    case "malformed_json": {
      const text = JSON.stringify(envelope(rec.profile, xEvents(ctx, rec), keys.writeKey, sentAt));
      const body = Buffer.from(text.slice(0, Math.floor(text.length * 0.7)));
      return request(rec.profile, h(keys.writeKey, false), body, body.byteLength);
    }
    case "bad_gzip": {
      const json = envelope(rec.profile, xEvents(ctx, rec), keys.writeKey, sentAt);
      const { body, rawBytes } = encodeBody(json, false);
      return request(rec.profile, h(keys.writeKey, true), body, rawBytes);
    }
    case "ip_rate_limit": {
      // Cheapest request the IP limiter counts: unknown key, empty batch.
      const key = `${ctx.runId}-flood-ip`;
      const { body, rawBytes } = encodeBody({ batch: [], writeKey: key }, false);
      return request(rec.profile, h(key, false), body, rawBytes);
    }
    case "byte_rate_limit": {
      const key = keys.floodWriteKey ?? keys.writeKey;
      const json = envelope(rec.profile, padded(ctx, rec, FLOOD_PADDING), key, sentAt);
      const { body, rawBytes } = encodeBody(json, true);
      return request(rec.profile, h(key, true), body, rawBytes);
    }
    case "schema_violation":
    case "send_failure":
      throw new Error(`${kind} is sent as traffic`);
  }
}

export interface FaultCheck {
  readonly kind: FaultKind;
  readonly injections: number;
  readonly requests: number;
  /** Requests whose answer was not one of the expected statuses/codes. */
  readonly unexpected: number;
  readonly statuses: Record<string, number>;
  readonly ok: boolean;
  readonly detail: string;
}

function statusKey(rs: ReqState): string {
  const i = rs.statuses.length - 1;
  if (i < 0) return "none";
  return `${rs.statuses[i]}${rs.codes[i] ? ` ${rs.codes[i]}` : ""}`;
}

function matches(rs: ReqState, expect: Expectation | undefined): boolean {
  if (!expect) return true;
  const i = rs.statuses.length - 1;
  if (i < 0) return false;
  const status = rs.statuses[i] as number;
  if (!expect.statuses.includes(status)) return false;
  if (status >= 400 && expect.codes && !expect.codes.includes(rs.codes[i] ?? "")) return false;
  return true;
}

/** Harness-side assertion of one fault kind over the run, from the answers alone. */
export function checkFault(
  kind: FaultKind,
  injections: number,
  requests: readonly ReqState[],
): FaultCheck {
  const statuses: Record<string, number> = {};
  for (const rs of requests) statuses[statusKey(rs)] = (statuses[statusKey(rs)] ?? 0) + 1;
  const base = { kind, injections, requests: requests.length, statuses };
  if (injections === 0) {
    return { ...base, unexpected: 0, ok: false, detail: "not injected" };
  }
  if (kind === "schema_violation" || kind === "send_failure") {
    const notAcked = requests.filter((rs) => rs.final !== "acked").length;
    if (kind === "send_failure") {
      const failed = requests.filter((rs) =>
        rs.statuses.some((s, i) => s === 503 && rs.codes[i] === "send_failed"),
      ).length;
      const ok = failed > 0 && notAcked === 0;
      return {
        ...base,
        unexpected: notAcked,
        ok,
        detail: `${failed} requests saw 503 send_failed; ${notAcked} never acknowledged`,
      };
    }
    return {
      ...base,
      unexpected: notAcked,
      ok: notAcked === 0 && requests.length > 0,
      detail: `${requests.length} requests with broken events; ${notAcked} not acknowledged`,
    };
  }
  const expect = EXPECTATIONS[kind];
  const unexpected = requests.filter((rs) => !matches(rs, expect)).length;
  let ok = unexpected === 0 && requests.length > 0;
  let detail = `${requests.length - unexpected}/${requests.length} answered as expected`;
  if (kind === "ip_rate_limit" || kind === "byte_rate_limit") {
    const code = kind === "ip_rate_limit" ? "rate_limited" : "byte_limited";
    const limited = requests.filter((rs) => rs.codes.includes(code)).length;
    ok = ok && limited > 0;
    detail += `; ${limited} limited (${code})`;
  }
  return { ...base, unexpected, ok, detail };
}
