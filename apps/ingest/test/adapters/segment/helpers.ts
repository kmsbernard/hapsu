import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { expect } from "vitest";
import { DEFAULT_PRIVACY } from "../../../src/adapters/hygiene.ts";
import {
  normalizeSegmentPayload,
  type SegmentPayload,
} from "../../../src/adapters/segment/index.ts";
import type {
  Geo,
  NormalizeContext,
  NormalizeResult,
  PrivacySettings,
  RequestInfo,
} from "../../../src/adapters/types.ts";
import { DEFAULT_LIMITS } from "../../../src/pipeline/limits.ts";
import { checkRow } from "../../../src/pipeline/validate.ts";

export const PROJECT = "proj_test";
export const RECEIVED = new Date("2026-11-29T00:00:10.000Z");
export const SEOUL: Geo = { country: "KR", region: "Seoul", city: "Seoul" };

export const PYTHON_LIBRARY = { name: "analytics-python", version: "2.4.0" };
export const RN_LIBRARY = { name: "analytics-react-native", version: "2.20.5" };

export function context(overrides: Partial<NormalizeContext> = {}): NormalizeContext {
  return { projectId: PROJECT, receivedAt: RECEIVED, geo: null, ...overrides };
}

export function request(
  path: string,
  headers: Record<string, string> = {},
  method = "POST",
): RequestInfo {
  return { method, path, query: new URLSearchParams(), headers: new Headers(headers) };
}

export function bytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
}

export function basic(writeKey: string): string {
  return `Basic ${btoa(`${writeKey}:`)}`;
}

/** Asserts every row and edge passes the stream validators and the send layer's checkRow. */
export function expectSendable(result: NormalizeResult): void {
  for (const row of result.events) {
    expect(eventsRowSchema.safeParse(row).success, JSON.stringify(row)).toBe(true);
    expect(checkRow("events", row, DEFAULT_LIMITS)).toMatchObject({ ok: true });
  }
  for (const edge of result.identityEdges) {
    expect(identityEdgesRowSchema.safeParse(edge).success, JSON.stringify(edge)).toBe(true);
    expect(checkRow("identity_edges", edge, DEFAULT_LIMITS)).toMatchObject({ ok: true });
  }
}

/**
 * Asserts columns of a row. `undefined` in `expected` means the column is absent, which
 * Pipelines stores as NULL (the adapter omits null optional columns to save bytes).
 */
export function expectColumns(row: object, expected: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(expected)) {
    if (value === undefined) expect(row, key).not.toHaveProperty(key);
    else expect(row, key).toHaveProperty(key, value);
  }
}

/** Normalizes messages as one batch and checks that every output is sendable. */
export async function normalize(
  messages: unknown[],
  options: {
    geo?: Geo | null;
    batchSentAt?: unknown;
    batchContext?: Record<string, unknown>;
    clientIp?: string | null;
    privacy?: Partial<PrivacySettings>;
  } = {},
): Promise<NormalizeResult> {
  const payload: SegmentPayload = {
    messages,
    batchSentAt: options.batchSentAt,
    batchContext: options.batchContext,
  };
  const result = await normalizeSegmentPayload(
    payload,
    context({
      geo: options.geo ?? null,
      clientIp: options.clientIp ?? null,
      privacy: { ...DEFAULT_PRIVACY, ...options.privacy },
    }),
  );
  expectSendable(result);
  return result;
}

/** Normalizes one message that must produce a row, and returns that row and its edges. */
export async function one(
  message: Record<string, unknown>,
  options: Parameters<typeof normalize>[1] = {},
) {
  const result = await normalize([message], options);
  expect(result.rejected).toEqual([]);
  expect(result.events).toHaveLength(1);
  return {
    row: result.events[0] as NonNullable<(typeof result.events)[0]>,
    edges: result.identityEdges,
  };
}
