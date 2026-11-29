import type { PipelineRecord } from "cloudflare:pipelines";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { observedEdgeCache } from "../../src/pipeline/edges.ts";
import type { RequestLogRecord } from "../../src/shell/ingest.ts";
import { type QuarantineSampleLogRecord, quarantineSampler } from "../../src/shell/quarantine.ts";
import writeKeys from "../write-keys.json";

export const WRITE_KEYS: Record<string, string> = writeKeys;
export const SEGMENT_KEY = "FAKE_WRITE_KEY_python";
export const POSTHOG_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00";
export const ORIGIN = "https://ingest.hapsu.test";
export const SEOUL_CF = { country: "KR", region: "Seoul", city: "Seoul" };

export interface FakeStreams {
  events: PipelineRecord[][];
  edges: PipelineRecord[][];
  readonly eventRows: PipelineRecord[];
  readonly edgeRows: PipelineRecord[];
}

/**
 * Replaces `send()` on the Worker's Pipelines bindings (the main Worker shares the test's
 * isolate and `env`). `failEvents` makes every events `send()` throw.
 */
export function fakeStreams(options: { failEvents?: boolean } = {}): FakeStreams {
  observedEdgeCache.clear();
  quarantineSampler.clear();
  const events: PipelineRecord[][] = [];
  const edges: PipelineRecord[][] = [];
  vi.spyOn(env.EVENTS_STREAM, "send").mockImplementation(async (records) => {
    events.push(records);
    if (options.failEvents) throw new Error("stream unavailable");
  });
  vi.spyOn(env.IDENTITY_EDGES_STREAM, "send").mockImplementation(async (records) => {
    edges.push(records);
  });
  return {
    events,
    edges,
    get eventRows() {
      return events.flat();
    },
    get edgeRows() {
      return edges.flat();
    },
  };
}

export interface CapturedLogs {
  readonly calls: unknown[][];
  /** Every logged argument, serialized. */
  text(): string;
  requestLines(): RequestLogRecord[];
  quarantineSamples(): QuarantineSampleLogRecord[];
}

/** Silences and records console output. */
export function captureLogs(): CapturedLogs {
  const calls: unknown[][] = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      calls.push(args);
    });
  }
  return {
    calls,
    text: () => calls.map((args) => args.map((a) => JSON.stringify(a)).join(" ")).join("\n"),
    requestLines: () =>
      calls
        .flat()
        .filter(
          (a): a is RequestLogRecord =>
            typeof a === "object" &&
            a !== null &&
            (a as { msg?: unknown }).msg === "ingest.request",
        ),
    quarantineSamples: () =>
      calls
        .flat()
        .filter(
          (a): a is QuarantineSampleLogRecord =>
            typeof a === "object" &&
            a !== null &&
            (a as { msg?: unknown }).msg === "ingest.quarantine_sample",
        ),
  };
}

export function basic(writeKey: string): string {
  return `Basic ${btoa(`${writeKey}:`)}`;
}

export async function gzip(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export interface PostOptions {
  headers?: Record<string, string>;
  cf?: Record<string, unknown>;
  ip?: string;
}

export function post(
  path: string,
  body: BodyInit | null,
  options: PostOptions = {},
): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": options.ip ?? "192.0.2.1",
      ...options.headers,
    },
    cf: options.cf ?? SEOUL_CF,
  } as RequestInit);
}

export function json(value: unknown): string {
  return JSON.stringify(value);
}

/** A minimal Segment batch with `n` track events. */
export function segmentBatch(n: number, extra: Record<string, unknown> = {}) {
  return {
    batch: Array.from({ length: n }, (_, i) => ({
      type: "track",
      event: "Order Completed",
      userId: `user-${i}`,
      messageId: `msg-${i}`,
      timestamp: "2026-11-29T00:00:00.000Z",
      context: { library: { name: "analytics-python", version: "2.4.0" } },
    })),
    ...extra,
  };
}

/** A minimal PostHog batch with `n` events. */
export function posthogBatch(n: number) {
  return {
    api_key: POSTHOG_KEY,
    batch: Array.from({ length: n }, (_, i) => ({
      event: "order_completed",
      distinct_id: `user-${i}`,
      uuid: `0192f0c0-0000-7000-8000-${String(i).padStart(12, "0")}`,
      timestamp: "2026-11-29T00:00:00.000Z",
      properties: { $lib: "posthog-python", $lib_version: "7.91.4" },
    })),
  };
}
