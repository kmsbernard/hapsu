// spec: 6.7.requirements
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS } from "../src/pipeline/limits.ts";
import { checkRow } from "../src/pipeline/validate.ts";
import {
  DEFAULT_QUARANTINE_SAMPLE_RATE,
  emitQuarantineSamples,
  QuarantineSampler,
} from "../src/shell/quarantine.ts";
import { edgeRow, eventRow } from "./helpers.ts";
import {
  basic,
  captureLogs,
  fakeStreams,
  json,
  POSTHOG_KEY,
  post,
  posthogBatch,
  SEGMENT_KEY,
  segmentBatch,
} from "./shell/helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("QuarantineSampler", () => {
  it("never emits at rate 0 and always emits at rate 1", () => {
    const sampler = new QuarantineSampler();
    for (let i = 0; i < 20; i++) expect(sampler.sample("a", 0)).toBe(false);
    for (let i = 0; i < 20; i++) expect(sampler.sample("a", 1)).toBe(true);
  });

  it("emits on first hit then at the configured steady-state rate without drift", () => {
    const sampler = new QuarantineSampler();
    const hits10 = Array.from({ length: 25 }, (_, i) =>
      sampler.sample("adapter:events:segment.missing_distinct_id", 0.1) ? i + 1 : null,
    ).filter((n) => n !== null);
    expect(hits10).toEqual([1, 11, 21]);

    const hits50 = Array.from({ length: 6 }, (_, i) =>
      sampler.sample("validate:events:schema_invalid", 0.5) ? i + 1 : null,
    ).filter((n) => n !== null);
    expect(hits50).toEqual([1, 3, 5]);
  });

  it("tracks distinct keys independently and bounds map size", () => {
    const sampler = new QuarantineSampler(2);
    expect(sampler.sample("k1", 0.1)).toBe(true);
    expect(sampler.sample("k1", 0.1)).toBe(false);
    expect(sampler.sample("k2", 0.1)).toBe(true);
    expect(sampler.size).toBe(2);
    // Adding k3 evicts k1 so the map never grows past maxKeys.
    expect(sampler.sample("k3", 0.1)).toBe(true);
    expect(sampler.size).toBe(2);
  });
});

describe("emitQuarantineSamples", () => {
  it("emits at most one sample per (stage, stream, reason), with truncated validate detail", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sampler = new QuarantineSampler();
    const longDetail = "x".repeat(250);
    const emitted = emitQuarantineSamples({
      rejected: [
        { index: 1, reason: "segment.missing_distinct_id" },
        { index: 4, reason: "segment.missing_distinct_id" },
      ],
      quarantined: [
        { stream: "events", index: 0, reason: "schema_invalid", detail: longDetail },
        {
          stream: "events",
          index: 2,
          reason: "schema_invalid",
          detail: "event_kind: invalid_value",
        },
        {
          stream: "identity_edges",
          index: 1,
          reason: "schema_invalid",
          detail: "edge_type: invalid_value",
        },
      ],
      eventsIn: 5,
      validatedCounts: { events: 3, identity_edges: 2 },
      context: {
        protocol: "segment",
        route: "/v1/batch",
        project_id: "proj_1",
        key_id: "0123456789abcdef0123456789abcdef",
      },
      sampleRate: 1,
      sampler,
    });

    expect(emitted).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(emitted[0]).toEqual({
      msg: "ingest.quarantine_sample",
      v: 1,
      stage: "adapter",
      stream: "events",
      reason: "segment.missing_distinct_id",
      index: 1,
      reason_count: 2,
      batch_size: 5,
      protocol: "segment",
      route: "/v1/batch",
      project_id: "proj_1",
      key_id: "0123456789abcdef0123456789abcdef",
      sample_rate: 1,
    });
    expect(emitted[1]).toMatchObject({
      stage: "validate",
      stream: "events",
      reason: "schema_invalid",
      index: 0,
      reason_count: 2,
      batch_size: 3,
    });
    expect(emitted[1]?.detail?.length).toBe(201);
    expect(emitted[1]?.detail?.endsWith("…")).toBe(true);
    expect(emitted[2]).toEqual({
      msg: "ingest.quarantine_sample",
      v: 1,
      stage: "validate",
      stream: "identity_edges",
      reason: "schema_invalid",
      detail: "edge_type: invalid_value",
      index: 1,
      reason_count: 1,
      batch_size: 2,
      protocol: "segment",
      route: "/v1/batch",
      project_id: "proj_1",
      key_id: "0123456789abcdef0123456789abcdef",
      sample_rate: 1,
    });
  });

  it("emits nothing when nothing was quarantined", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const emitted = emitQuarantineSamples({
      rejected: [],
      quarantined: [],
      eventsIn: 3,
      validatedCounts: { events: 3, identity_edges: 0 },
      context: {
        protocol: "posthog",
        route: "/batch/",
        project_id: "proj_1",
        key_id: "0123456789abcdef0123456789abcdef",
      },
      sampleRate: 1,
    });
    expect(emitted).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("worker quarantine sample logs", () => {
  it("emits one warning sample per adapter rejection reason in a batch", async () => {
    fakeStreams();
    const logs = captureLogs();
    const warn = vi.spyOn(console, "warn");
    const body = segmentBatch(4);
    delete (body.batch[1] as Record<string, unknown>).userId;
    delete (body.batch[3] as Record<string, unknown>).userId;
    (body.batch[2] as Record<string, unknown>).type = "bogus_kind";

    const res = await post("/v1/batch", json(body), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(res.status).toBe(200);
    expect(logs.requestLines()[0]?.rejected).toEqual({
      "segment.missing_distinct_id": 2,
      "segment.unsupported_type": 1,
    });

    const samples = logs.quarantineSamples();
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({
      msg: "ingest.quarantine_sample",
      v: 1,
      stage: "adapter",
      stream: "events",
      reason: "segment.missing_distinct_id",
      index: 1,
      reason_count: 2,
      batch_size: 4,
      protocol: "segment",
      route: "/v1/batch",
      project_id: "proj_segment_py",
      sample_rate: DEFAULT_QUARANTINE_SAMPLE_RATE,
    });
    expect(samples[0]).not.toHaveProperty("detail");
    expect(samples[1]).toMatchObject({
      stage: "adapter",
      stream: "events",
      reason: "segment.unsupported_type",
      index: 2,
      reason_count: 1,
      batch_size: 4,
    });
    for (const s of samples) expect(warn.mock.calls.flat()).toContain(s);
  });

  it("emits a validate-stage sample when send-layer pre-validation quarantines a row", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const body = segmentBatch(2);
    // Passes adapter normalization, exceeds maxRowBytes (1 MB) in send-layer checkRow().
    (body.batch[1] as Record<string, unknown>).event = "E".repeat(DEFAULT_LIMITS.maxRowBytes + 10);

    const res = await post("/v1/batch", json(body), {
      headers: { authorization: basic(SEGMENT_KEY) },
    });
    expect(res.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);

    const samples = logs.quarantineSamples();
    expect(samples).toEqual([
      expect.objectContaining({
        msg: "ingest.quarantine_sample",
        v: 1,
        stage: "validate",
        stream: "events",
        reason: "row_too_large",
        detail: "(row)",
        index: 1,
        reason_count: 1,
        batch_size: 2,
        protocol: "segment",
        route: "/v1/batch",
        project_id: "proj_segment_py",
      }),
    ]);
  });

  it("respects QUARANTINE_SAMPLE_RATE (0 disables, 0.5 samples 1st and 3rd, invalid -> 503)", async () => {
    const original = env.QUARANTINE_SAMPLE_RATE;
    const makeBad = () => {
      const b = posthogBatch(2);
      (b.batch[0] as Record<string, unknown>).distinct_id = "user-a";
      ((b.batch[0] as Record<string, unknown>).properties as Record<string, unknown>).distinct_id =
        "user-b";
      return json(b);
    };
    try {
      fakeStreams();
      env.QUARANTINE_SAMPLE_RATE = "0";
      let logs = captureLogs();
      expect((await post("/batch/", makeBad())).status).toBe(200);
      expect(logs.requestLines()[0]?.rejected).toEqual({ "posthog.distinct_id_conflict": 1 });
      expect(logs.quarantineSamples()).toEqual([]);

      fakeStreams();
      env.QUARANTINE_SAMPLE_RATE = "0.5";
      logs = captureLogs();
      for (let i = 0; i < 4; i++) expect((await post("/batch/", makeBad())).status).toBe(200);
      // 1st and 3rd emit; 2nd and 4th are skipped.
      expect(logs.quarantineSamples()).toHaveLength(2);
      expect(logs.quarantineSamples()[0]?.sample_rate).toBe(0.5);

      for (const bad of ["-0.1", "1.5", "half"]) {
        env.QUARANTINE_SAMPLE_RATE = bad;
        const res = await post("/batch/", makeBad());
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: "config_error" });
      }
    } finally {
      env.QUARANTINE_SAMPLE_RATE = original;
    }
  });

  it("never logs body content, identifiers, write keys or IPs in counters or sample logs", async () => {
    const original = env.QUARANTINE_SAMPLE_RATE;
    env.QUARANTINE_SAMPLE_RATE = "1";
    try {
      fakeStreams();
      const logs = captureLogs();
      const ip = "203.0.113.42";
      const auth = basic(SEGMENT_KEY);

      // 1. Segment: adapter rejections (missing distinct_id, too_long user_id, unsupported type)
      //    + validate quarantine (row_too_large with secret event name).
      const segBody = {
        writeKey: SEGMENT_KEY,
        batch: [
          {
            type: "track",
            event: "SECRET_EVENT_ALPHA",
            messageId: "SECRET_MSG_ID_1",
            properties: { SECRET_PROP_KEY: "SECRET_PROP_VAL", email: "alice@secret.example" },
            context: { traits: { ssn: "SECRET_TRAIT_VAL" } },
          },
          {
            type: "track",
            event: "SECRET_EVENT_BETA",
            userId: `SECRET_LONG_UID_${"u".repeat(250)}`,
            anonymousId: "SECRET_ANON_ID_2",
            messageId: "SECRET_MSG_ID_2",
          },
          {
            type: "SECRET_BOGUS_TYPE_VALUE",
            userId: "SECRET_USER_ID_3",
            groupId: "SECRET_GROUP_ID_3",
          },
          {
            type: "track",
            event: `SECRET_HUGE_EVENT_${"h".repeat(DEFAULT_LIMITS.maxRowBytes)}`,
            userId: "SECRET_USER_ID_4",
            messageId: "SECRET_MSG_ID_4",
            properties: { SECRET_HUGE_KEY: "SECRET_HUGE_VAL" },
          },
        ],
      };
      const segRes = await post("/v1/batch", json(segBody), {
        ip,
        headers: { authorization: auth },
      });
      expect(segRes.status).toBe(200);

      // 2. PostHog: adapter rejections (distinct_id_conflict, properties_too_deep) with body api_key.
      let deep: Record<string, unknown> = { leaf: "SECRET_DEEP_VAL" };
      for (let i = 0; i < DEFAULT_LIMITS.maxJsonDepth + 2; i++) deep = { nested: deep };
      const phBody = {
        api_key: POSTHOG_KEY,
        batch: [
          {
            event: "SECRET_PH_EVENT_1",
            distinct_id: "SECRET_PH_DISTINCT_A",
            uuid: "SECRET_PH_UUID_1",
            properties: {
              distinct_id: "SECRET_PH_DISTINCT_B",
              $session_id: "SECRET_SESSION_ID_1",
              card: "SECRET_CARD_NUM",
            },
          },
          {
            event: "SECRET_PH_EVENT_2",
            distinct_id: "SECRET_PH_DISTINCT_C",
            uuid: "SECRET_PH_UUID_2",
            properties: { SECRET_DEEP_KEY: deep },
          },
        ],
      };
      const phRes = await post("/batch/", json(phBody), { ip });
      expect(phRes.status).toBe(200);

      // 3. Also exercise validate-stage schema_invalid detail with secret values on both tables.
      const badEventCheck = checkRow(
        "events",
        eventRow({
          distinct_id: 999999 as never,
          properties: { SECRET_CHECK_KEY: "SECRET_CHECK_VAL" },
        }),
        DEFAULT_LIMITS,
      );
      const badEdgeCheck = checkRow(
        "identity_edges",
        edgeRow({ from_id: "SECRET_EDGE_FROM", to_id: 888888 as never }),
        DEFAULT_LIMITS,
      );
      expect(badEventCheck.ok).toBe(false);
      expect(badEdgeCheck.ok).toBe(false);
      if (!badEventCheck.ok && !badEdgeCheck.ok) {
        emitQuarantineSamples({
          rejected: [],
          quarantined: [
            {
              stream: "events",
              index: 0,
              reason: badEventCheck.reason,
              detail: badEventCheck.detail,
            },
            {
              stream: "identity_edges",
              index: 0,
              reason: badEdgeCheck.reason,
              detail: badEdgeCheck.detail,
            },
          ],
          eventsIn: 1,
          validatedCounts: { events: 1, identity_edges: 1 },
          context: {
            protocol: "segment",
            route: "/v1/batch",
            project_id: "proj_segment_py",
            key_id: "0123456789abcdef0123456789abcdef",
          },
          sampleRate: 1,
        });
      }

      // Sanity: samples actually fired for both stages and both protocols.
      const samples = logs.quarantineSamples();
      expect(samples.length).toBeGreaterThanOrEqual(8);
      expect(samples.some((s) => s.stage === "adapter" && s.protocol === "segment")).toBe(true);
      expect(samples.some((s) => s.stage === "adapter" && s.protocol === "posthog")).toBe(true);
      expect(samples.some((s) => s.stage === "validate" && s.stream === "events")).toBe(true);
      expect(samples.some((s) => s.stage === "validate" && s.stream === "identity_edges")).toBe(
        true,
      );

      // None of the logs (request, send, or sample) may contain any body, ID, key or IP.
      const allText = logs.text();
      const forbidden = [
        "SECRET_",
        "alice@secret.example",
        "999999",
        "888888",
        SEGMENT_KEY,
        POSTHOG_KEY,
        auth,
        auth.slice(6),
        ip,
      ];
      for (const secret of forbidden) {
        expect(allText).not.toContain(secret);
      }
    } finally {
      env.QUARANTINE_SAMPLE_RATE = original;
    }
  });
});
