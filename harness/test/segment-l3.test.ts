import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPreflight } from "../cli/preflight.ts";
import { bytesToUtf8, runCheckA, utf8ToBytes } from "../core/index.ts";
import { segmentManifest } from "../protocols/index.ts";
import { segmentService } from "../services/index.ts";
import {
  createSegmentOracle,
  replaceSegmentKey,
  SEGMENT_PROBE_ANON_ID,
  SEGMENT_PROBE_USER_ID,
} from "../services/segment/probes.ts";
import {
  computeSegmentSignatureHex,
  extractTaggedSegmentEvents,
  MAX_RECEIVER_BODY_BYTES,
  RECEIVER_EVENT_TTL_MS,
  RECEIVER_MAX_STORED_ROWS,
  readBodyBounded,
  verifyBearerToken,
  verifySegmentSignature,
} from "../services/segment/receiver/core.ts";
import receiverWorker, {
  type ReceiverEnv,
  SegmentReceiverInbox,
} from "../services/segment/receiver/worker.ts";

/**
 * Minimal in-memory SQL + alarm mock tailored to `SegmentReceiverInbox`'s exact statements,
 * exercising real `SegmentReceiverInbox.fetch()`, `alarm()`, and post-insert pruning in Node tests.
 */
function createFakeInboxNamespace(): {
  readonly namespace: ReceiverEnv["SEGMENT_INBOX"];
  readonly inbox: SegmentReceiverInbox;
  readonly getRowCount: () => number;
  readonly getScheduledAlarm: () => number | null;
  readonly seedLegacyRow: (row: {
    run_id: string;
    probe_id: string | null;
    message_id: string | null;
    received_at: number;
    payload: string;
  }) => void;
} {
  interface Row {
    id: number;
    run_id: string;
    probe_id: string | null;
    message_id: string | null;
    received_at: number;
    payload: string;
  }
  const rows: Row[] = [];
  let seq = 0;
  let scheduledAlarm: number | null = null;

  const fakeSql = {
    exec(query: string, ...bindings: unknown[]) {
      const q = query.trim().replace(/\s+/g, " ");
      if (q.startsWith("CREATE TABLE") || q.startsWith("CREATE INDEX")) {
        return { toArray: () => [] };
      }
      if (q.startsWith("DELETE FROM webhook_events WHERE received_at <= ?")) {
        const cutoff = Number(bindings[0]);
        for (let i = rows.length - 1; i >= 0; i--) {
          if ((rows[i] as Row).received_at <= cutoff) rows.splice(i, 1);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith("DELETE FROM webhook_events WHERE id NOT IN")) {
        const limit = Number(bindings[0]);
        if (rows.length > limit) {
          rows.splice(0, rows.length - limit);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith("INSERT INTO webhook_events")) {
        rows.push({
          id: ++seq,
          run_id: String(bindings[0]),
          probe_id: bindings[1] === null ? null : String(bindings[1]),
          message_id: bindings[2] === null ? null : String(bindings[2]),
          received_at: Number(bindings[3]),
          payload: String(bindings[4]),
        });
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT MIN(received_at) AS oldest FROM webhook_events")) {
        const oldest = rows.length > 0 ? Math.min(...rows.map((r) => r.received_at)) : null;
        return { toArray: () => [{ oldest }] };
      }
      if (q.startsWith("SELECT id, run_id, probe_id, message_id, received_at, payload")) {
        const runId = String(bindings[0]);
        return {
          toArray: () =>
            rows
              .filter((r) => r.run_id === runId)
              .sort((a, b) => a.id - b.id)
              .map((r) => ({ ...r })),
        };
      }
      throw new Error(`Unexpected SQL in fake inbox: ${q}`);
    },
  };

  const inbox = new SegmentReceiverInbox({
    storage: {
      sql: fakeSql,
      async getAlarm() {
        return scheduledAlarm;
      },
      async setAlarm(time: number) {
        scheduledAlarm = time;
      },
    },
  });
  return {
    inbox,
    getRowCount: () => rows.length,
    getScheduledAlarm: () => scheduledAlarm,
    seedLegacyRow: (row: Omit<Row, "id">) => {
      rows.push({ id: ++seq, ...row });
    },
    namespace: {
      idFromName(name: string) {
        return name;
      },
      get() {
        return {
          fetch(input: string | Request, init?: RequestInit) {
            const req = typeof input === "string" ? new Request(input, init) : input;
            return inbox.fetch(req);
          },
        };
      },
    },
  };
}

function makeSegmentStateDir(opts?: {
  host?: string;
  exportHost?: unknown;
  includeReceiverToken?: boolean;
  includeWriteKey?: boolean;
}): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seg-l3-test-"));
  const scratch: Record<string, unknown> = {
    service: "segment",
    role: "scratch",
    host: opts?.host ?? "https://api.segment.example.test",
    project_id: "src_scratch_test",
  };
  if (opts?.exportHost !== null) {
    scratch.export_host = opts?.exportHost ?? "https://hapsu-seg-rx-abc123.workers.dev";
  }
  fs.writeFileSync(
    path.join(dir, "projects.json"),
    JSON.stringify({ version: 1, projects: [scratch] }),
    "utf8",
  );
  const creds: string[] = [];
  if (opts?.includeWriteKey ?? true) {
    creds.push("HAPSU_HARNESS_SEGMENT_SCRATCH_WRITE_KEY=REAL_SEG_WRITE_KEY_XYZ");
  }
  if (opts?.includeReceiverToken ?? true) {
    creds.push("HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN=REAL_RECEIVER_BEARER_TOKEN_999");
  }
  const credPath = path.join(dir, "credentials.env");
  fs.writeFileSync(credPath, `${creds.join("\n")}\n`, "utf8");
  fs.chmodSync(credPath, 0o600);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Runs a callback with `HAPSU_HARNESS_STATE_DIR` pinned to `stateDir` and all exported
 * `HAPSU_HARNESS_SEGMENT_*` environment variables isolated so ambient shell credentials cannot
 * override the temporary state directory under test.
 */
async function withIsolatedSegmentEnv<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  saved.set("HAPSU_HARNESS_STATE_DIR", process.env.HAPSU_HARNESS_STATE_DIR);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HAPSU_HARNESS_SEGMENT_")) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.env.HAPSU_HARNESS_STATE_DIR = stateDir;
  try {
    return await fn();
  } finally {
    for (const [key, val] of saved) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("H13 Segment webhook receiver core & Worker", () => {
  it("verifies Segment HMAC-SHA1 X-Signature and Bearer tokens fail-closed", async () => {
    const secret = "seg-shared-secret-test";
    const body = utf8ToBytes(JSON.stringify({ type: "track", event: "hello" }));
    const hex = await computeSegmentSignatureHex(secret, body);

    expect(hex).toMatch(/^[0-9a-f]{40}$/);
    expect(await verifySegmentSignature(secret, hex, body)).toBe(true);
    expect(await verifySegmentSignature(secret, hex.toUpperCase(), body)).toBe(true);
    expect(await verifySegmentSignature(secret, hex, utf8ToBytes("tampered"))).toBe(false);
    expect(await verifySegmentSignature("wrong-secret", hex, body)).toBe(false);
    expect(await verifySegmentSignature(undefined, hex, body)).toBe(false);
    expect(await verifySegmentSignature(secret, null, body)).toBe(false);
    expect(await verifySegmentSignature(secret, "not-hex", body)).toBe(false);

    expect(verifyBearerToken("tok-123", "Bearer tok-123")).toBe(true);
    expect(verifyBearerToken("tok-123", "bearer tok-123")).toBe(true);
    expect(verifyBearerToken("tok-123", "Bearer wrong")).toBe(false);
    expect(verifyBearerToken("tok-123", "Basic tok-123")).toBe(false);
    expect(verifyBearerToken(undefined, "Bearer tok-123")).toBe(false);
  });

  it("bounds streamed request bodies before buffering past maxBytes and cancels oversize streams", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("https://rx.test/ingest", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);

    const res = await readBodyBounded(req, 128);
    expect(res).toEqual({ ok: false, reason: "too_large" });
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBe(3); // 64 -> 128 -> 192 (> 128) stops immediately

    // Content-Length fast path rejects without pulling any body chunks.
    const clReq = new Request("https://rx.test/ingest", {
      method: "POST",
      headers: { "content-length": String(MAX_RECEIVER_BODY_BYTES + 10) },
      body: "small",
    });
    expect(await readBodyBounded(clReq, MAX_RECEIVER_BODY_BYTES)).toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("extracts probe-tagged Segment events and projects ONLY allowlisted Check A fields", () => {
    const single = extractTaggedSegmentEvents({
      type: "track",
      event: "h13_baseline_track",
      messageId: "m1",
      userId: "u1",
      timestamp: "2026-12-06T12:00:00.000Z",
      context: { ip: "203.0.113.5", userAgent: "secret-ua" },
      properties: {
        hapsu_harness_run_id: "l3-run1",
        hapsu_probe_id: "baseline-track",
        email: "must-not-persist@example.test",
      },
    });
    expect(single.tagged).toHaveLength(1);
    expect(single.ignored).toBe(0);
    expect(single.tagged[0]).toEqual({
      runId: "l3-run1",
      probeId: "baseline-track",
      messageId: "m1",
      payload: {
        type: "track",
        event: "h13_baseline_track",
        messageId: "m1",
        userId: "u1",
        timestamp: "2026-12-06T12:00:00.000Z",
      },
    });
    const serialized = JSON.stringify(single.tagged[0]);
    expect(serialized).not.toContain("203.0.113.5");
    expect(serialized).not.toContain("must-not-persist");
    expect(serialized).not.toContain("secret-ua");

    const batch = extractTaggedSegmentEvents({
      batch: [
        {
          type: "identify",
          messageId: "m2",
          traits: {
            hapsu_harness_run_id: "l3-run1",
            hapsu_probe_id: "identify-with-edge",
            secretTrait: "drop-me",
          },
        },
        {
          type: "track",
          event: "Segment Test Event",
          properties: { foo: "bar" },
        },
      ],
    });
    expect(batch.tagged).toHaveLength(1);
    expect(batch.ignored).toBe(1);
    expect(batch.tagged[0]?.probeId).toBe("identify-with-edge");
    expect(JSON.stringify(batch.tagged[0])).not.toContain("drop-me");
  });

  it("handles /healthz, signed /ingest, Bearer /events isolation, oversize payloads, idle alarm expiry, and post-insert row cap", async () => {
    const fake = createFakeInboxNamespace();
    const env: ReceiverEnv = {
      SEGMENT_INBOX: fake.namespace,
      SEGMENT_WEBHOOK_SECRET: "shared-secret-abc",
      RECEIVER_READ_TOKEN: "read-token-xyz",
    };

    const healthRes = await receiverWorker.fetch(new Request("https://rx.test/healthz"), env);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, service: "hapsu-segment-receiver" });

    const badSigRes = await receiverWorker.fetch(
      new Request("https://rx.test/ingest", {
        method: "POST",
        headers: { "x-signature": "0".repeat(40) },
        body: JSON.stringify({ type: "track" }),
      }),
      env,
    );
    expect(badSigRes.status).toBe(401);

    const bigRes = await receiverWorker.fetch(
      new Request("https://rx.test/ingest", {
        method: "POST",
        body: new Uint8Array(MAX_RECEIVER_BODY_BYTES + 1),
      }),
      env,
    );
    expect(bigRes.status).toBe(413);

    const testBody = utf8ToBytes(JSON.stringify({ type: "track", event: "Test Event" }));
    const testSig = await computeSegmentSignatureHex(
      env.SEGMENT_WEBHOOK_SECRET as string,
      testBody,
    );
    const testRes = await receiverWorker.fetch(
      new Request("https://rx.test/ingest", {
        method: "POST",
        headers: { "content-type": "application/json", "x-signature": testSig },
        body: testBody,
      }),
      env,
    );
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({ ok: true, stored: 0, ignored: 1 });

    const baseTime = Date.parse("2026-12-06T12:00:00.000Z");
    vi.spyOn(Date, "now").mockReturnValue(baseTime);

    for (const [runId, msgId] of [
      ["l3-run-a", "msg-a1"],
      ["l3-run-b", "msg-b1"],
    ]) {
      const payload = utf8ToBytes(
        JSON.stringify({
          type: "track",
          event: "h13_baseline_track",
          messageId: msgId,
          userId: SEGMENT_PROBE_USER_ID,
          timestamp: "2026-12-06T12:00:00.000Z",
          properties: {
            hapsu_harness_run_id: runId,
            hapsu_probe_id: "baseline-track",
            unfilteredSecret: "never-store",
          },
        }),
      );
      const sig = await computeSegmentSignatureHex(env.SEGMENT_WEBHOOK_SECRET as string, payload);
      const res = await receiverWorker.fetch(
        new Request("https://rx.test/ingest", {
          method: "POST",
          headers: { "content-type": "application/json", "x-signature": sig },
          body: payload,
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, stored: 1, ignored: 0 });
    }

    // Storing events must schedule an idle expiry alarm at oldest + 24h.
    expect(fake.getScheduledAlarm()).toBe(baseTime + RECEIVER_EVENT_TTL_MS);

    const unauthEvents = await receiverWorker.fetch(
      new Request("https://rx.test/events?run_id=l3-run-a"),
      env,
    );
    expect(unauthEvents.status).toBe(401);

    const runARes = await receiverWorker.fetch(
      new Request("https://rx.test/events?run_id=l3-run-a", {
        headers: { Authorization: "Bearer read-token-xyz" },
      }),
      env,
    );
    expect(runARes.status).toBe(200);
    const runAText = await runARes.text();
    expect(runAText).not.toContain("never-store");
    const runAJson = JSON.parse(runAText) as {
      run_id: string;
      count: number;
      events: { message_id: string; probe_id: string }[];
    };
    expect(runAJson.count).toBe(1);
    expect(runAJson.events[0]?.message_id).toBe("msg-a1");
    expect(runAJson.events[0]?.probe_id).toBe("baseline-track");

    // Pre-upgrade legacy row in SQLite with extra non-allowlisted properties is projected on /list read-back.
    fake.seedLegacyRow({
      run_id: "legacy-run",
      probe_id: "baseline-track",
      message_id: "legacy-m1",
      received_at: baseTime,
      payload: JSON.stringify({
        type: "track",
        event: "legacy_track",
        messageId: "legacy-m1",
        userId: "u1",
        properties: { secretEmail: "legacy-pii@example.test", hapsu_harness_run_id: "legacy-run" },
        context: { ip: "198.51.100.7" },
      }),
    });
    const legacyRes = await receiverWorker.fetch(
      new Request("https://rx.test/events?run_id=legacy-run", {
        headers: { Authorization: "Bearer read-token-xyz" },
      }),
      env,
    );
    expect(legacyRes.status).toBe(200);
    const legacyText = await legacyRes.text();
    expect(legacyText).not.toContain("legacy-pii@example.test");
    expect(legacyText).not.toContain("198.51.100.7");
    const legacyJson = JSON.parse(legacyText) as {
      events: { payload: Record<string, unknown> }[];
    };
    expect(legacyJson.events[0]?.payload).toEqual({
      type: "track",
      event: "legacy_track",
      messageId: "legacy-m1",
      userId: "u1",
    });

    // Idle alarm fires at the EXACT scheduled millisecond (`baseTime + TTL`) -> inclusive cutoff
    // purges rows immediately without re-arming the same deadline.
    vi.spyOn(Date, "now").mockReturnValue(baseTime + RECEIVER_EVENT_TTL_MS);
    await fake.inbox.alarm();
    expect(fake.getRowCount()).toBe(0);

    // Post-insert row cap enforcement: inserting RECEIVER_MAX_STORED_ROWS + 5 in one batch caps at RECEIVER_MAX_STORED_ROWS.
    const bulkEvents = Array.from({ length: RECEIVER_MAX_STORED_ROWS + 5 }, (_, i) => ({
      runId: "bulk-cap",
      probeId: "baseline-track",
      messageId: `m-${i}`,
      payload: { type: "track", event: "cap_test", messageId: `m-${i}` },
    }));
    const storeRes = await fake.inbox.fetch(
      new Request("https://inbox.internal/store", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: bulkEvents }),
      }),
    );
    expect(storeRes.status).toBe(200);
    expect(fake.getRowCount()).toBe(RECEIVER_MAX_STORED_ROWS);
  });
});

describe("H13 Segment service module, preflight, and Check A probes", () => {
  it("registers segmentService with oracle ready and import still no tool", () => {
    expect("preflight" in segmentService.oracle).toBe(true);
    expect(segmentService.import).toEqual({
      state: "no tool",
      reason: "`hapsu import segment` is a planned product feature not built yet",
    });
  });

  it("refuses sample role, uses MTU-safe fixed IDs, derives malformed-json from render, and rewrites both body & Basic auth", async () => {
    const oracle = createSegmentOracle({ pollDelaysMs: [0] });
    await expect(oracle.send([], "sample" as unknown as "scratch")).rejects.toThrow(
      /SAFETY REFUSAL/,
    );

    const now = new Date("2026-12-06T12:00:00.000Z");
    const probes = oracle.probes({ runId: "seg-run-1", now });
    expect(probes.map((p) => p.id)).toEqual([
      "baseline-track",
      "identify-with-edge",
      "page-with-url",
      "duplicate-message-id",
      "old-timestamp-10d",
      "missing-distinct-id",
      "unknown-write-key",
      "malformed-json",
    ]);

    const baseline = probes.find((p) => p.id === "baseline-track");
    const identify = probes.find((p) => p.id === "identify-with-edge");
    const unknown = probes.find((p) => p.id === "unknown-write-key");
    const missingId = probes.find((p) => p.id === "missing-distinct-id");
    const malformed = probes.find((p) => p.id === "malformed-json");
    if (
      !baseline ||
      !identify ||
      !unknown ||
      !missingId ||
      !malformed ||
      !oracle.toLocalHapsuRequest
    ) {
      throw new Error("missing expected Segment probes");
    }

    const baselineBody = JSON.parse(bytesToUtf8(baseline.request.body ?? new Uint8Array(0))) as {
      batch: { userId?: string }[];
    };
    expect(baselineBody.batch[0]?.userId).toBe(SEGMENT_PROBE_USER_ID);
    const identifyBody = JSON.parse(bytesToUtf8(identify.request.body ?? new Uint8Array(0))) as {
      batch: { userId?: string; anonymousId?: string }[];
    };
    expect(identifyBody.batch[0]?.userId).toBe(SEGMENT_PROBE_USER_ID);
    expect(identifyBody.batch[0]?.anonymousId).toBe(SEGMENT_PROBE_ANON_ID);

    const missingIdBody = JSON.parse(bytesToUtf8(missingId.request.body ?? new Uint8Array(0))) as {
      batch: { userId?: string; anonymousId?: string }[];
    };
    expect(missingIdBody.batch[0]?.userId).toBeUndefined();
    expect(missingIdBody.batch[0]?.anonymousId).toBeUndefined();

    // malformed-json is derived from render (§6.4): keeps rendered headers (incl. user-agent) and path.
    expect(malformed.request.path).toBe(baseline.request.path);
    expect(malformed.request.headers["user-agent"]).toBe(baseline.request.headers["user-agent"]);
    expect(bytesToUtf8(malformed.request.body ?? new Uint8Array(0))).toBe("{broken-json");

    const pyFakeKey = segmentManifest.wire.fakeKeys.python;
    expect(pyFakeKey).toBeTruthy();
    const localBaseline = oracle.toLocalHapsuRequest(baseline);
    expect(bytesToUtf8(localBaseline.body ?? new Uint8Array(0))).toContain(pyFakeKey);
    expect(localBaseline.headers.authorization).toBe(`Basic ${btoa(`${pyFakeKey}:`)}`);

    const localUnknown = oracle.toLocalHapsuRequest(unknown);
    expect(bytesToUtf8(localUnknown.body ?? new Uint8Array(0))).toContain(
      "seg_unknown_00000000000000000000000000000000",
    );
    expect(localUnknown.headers.authorization).toBe(
      `Basic ${btoa("seg_unknown_00000000000000000000000000000000:")}`,
    );

    const rewritten = replaceSegmentKey(
      baseline.request,
      "__HAPSU_SEGMENT_PLACEHOLDER_WRITE_KEY__",
      "my_key",
    );
    expect(rewritten.headers.authorization).toBe(`Basic ${btoa("my_key:")}`);
  });

  it("enforces HTTPS origins and reports honest BLOCKED_ENV / BLOCKED_CREDENTIALS / RUNNABLE", () => {
    // 1. Missing export_host -> BLOCKED_ENV
    const noHost = makeSegmentStateDir({ exportHost: null });
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: noHost.dir });
      const segL3 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 3,
      );
      expect(segL3?.readiness).toBe("BLOCKED_ENV");
      expect(segL3?.reason).toContain("export_host");
    } finally {
      noHost.cleanup();
    }

    // 2. Cleartext http:// export_host -> BLOCKED_ENV
    const httpExport = makeSegmentStateDir({
      exportHost: "http://hapsu-seg-rx-abc123.workers.dev",
    });
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: httpExport.dir });
      const segL3 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 3,
      );
      expect(segL3?.readiness).toBe("BLOCKED_ENV");
      expect(segL3?.reason).toContain("HTTPS origin");
    } finally {
      httpExport.cleanup();
    }

    // 3. Non-string export_host -> BLOCKED_ENV (never throws)
    const badTypeExport = makeSegmentStateDir({ exportHost: 12345 });
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: badTypeExport.dir });
      const segL3 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 3,
      );
      expect(segL3?.readiness).toBe("BLOCKED_ENV");
    } finally {
      badTypeExport.cleanup();
    }

    // 4. Cleartext http:// Segment ingest host -> BLOCKED_ENV
    const httpIngest = makeSegmentStateDir({ host: "http://api.segment.example.test" });
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: httpIngest.dir });
      const segL3 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 3,
      );
      expect(segL3?.readiness).toBe("BLOCKED_ENV");
      expect(segL3?.reason).toContain("HTTPS origin");
    } finally {
      httpIngest.cleanup();
    }

    // 5. Missing receiver token -> BLOCKED_CREDENTIALS
    const noTok = makeSegmentStateDir({ includeReceiverToken: false });
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: noTok.dir });
      const segL3 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 3,
      );
      expect(segL3?.readiness).toBe("BLOCKED_CREDENTIALS");
      expect(segL3?.reason).toContain("HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN");
    } finally {
      noTok.cleanup();
    }

    // 6. All valid HTTPS origins + credentials -> RUNNABLE
    const ready = makeSegmentStateDir();
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: ready.dir });
      const segL3 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 3,
      );
      expect(segL3?.readiness).toBe("RUNNABLE");
    } finally {
      ready.cleanup();
    }
  });

  it("observes the full poll window instead of stopping early on two equal partial counts", async () => {
    const tmp = makeSegmentStateDir();
    try {
      await withIsolatedSegmentEnv(tmp.dir, async () => {
        const oracle = createSegmentOracle({ pollDelaysMs: [0, 0, 0] });
        let pollNum = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          pollNum++;
          // Polls 1 and 2 both return only 1 partial event; poll 3 returns both events.
          const events =
            pollNum < 3
              ? [
                  {
                    probe_id: "baseline-track",
                    message_id: "m1",
                    payload: { type: "track", event: "a", messageId: "m1" },
                  },
                ]
              : [
                  {
                    probe_id: "baseline-track",
                    message_id: "m1",
                    payload: { type: "track", event: "a", messageId: "m1" },
                  },
                  {
                    probe_id: "identify-with-edge",
                    message_id: "m2",
                    payload: { type: "identify", messageId: "m2" },
                  },
                ];
          return new Response(JSON.stringify({ run_id: "seg-window", events }), { status: 200 });
        });

        const collected: unknown[] = [];
        for await (const ev of oracle.export(
          { from: new Date("2026-12-06T00:00:00Z"), to: new Date("2026-12-06T12:00:00Z") },
          "seg-window",
        )) {
          collected.push(ev);
        }
        expect(pollNum).toBe(3);
        expect(collected).toHaveLength(2);
      });
    } finally {
      tmp.cleanup();
    }
  });

  it("blocks with BLOCKED_ENV when the final deadline poll returns 503 after an earlier 200 poll", async () => {
    const tmp = makeSegmentStateDir();
    try {
      await withIsolatedSegmentEnv(tmp.dir, async () => {
        const oracle = createSegmentOracle({ pollDelaysMs: [0, 0] });
        let pollNum = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
          const u = String(url);
          if (u.startsWith("https://api.segment.example.test")) {
            return new Response(JSON.stringify({ success: true }), { status: 200 });
          }
          pollNum++;
          if (pollNum === 1) {
            return new Response(
              JSON.stringify({
                run_id: "seg-final-503",
                events: [
                  {
                    probe_id: "baseline-track",
                    message_id: "m1",
                    payload: { type: "track", event: "h13_baseline_track", messageId: "m1" },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response("upstream unavailable", { status: 503 });
        });

        const report = await runCheckA({
          service: "segment",
          oracle,
          mode: "observe",
          runId: "seg-final-503",
        });
        expect(pollNum).toBe(2);
        expect(report.verdict).toBe("BLOCKED_ENV");
        expect(report.detail).toContain("final deadline poll failed with HTTP 503");
      });
    } finally {
      tmp.cleanup();
    }
  });

  it("executes Check A diff end-to-end against mocked Segment API & receiver, redacting secrets and enforcing value-pinned waivers", async () => {
    const tmp = makeSegmentStateDir();
    const now = new Date("2026-12-06T12:00:00.000Z");
    const oracle = createSegmentOracle({ pollDelaysMs: [0, 0] });
    const probes = oracle.probes({ runId: "seg-diff-1", now });

    const forwardedEvents: Record<string, unknown>[] = [];
    for (const p of probes) {
      if (
        p.id === "malformed-json" ||
        p.id === "unknown-write-key" ||
        p.id === "missing-distinct-id"
      ) {
        continue;
      }
      const parsed = JSON.parse(bytesToUtf8(p.request.body ?? new Uint8Array(0))) as {
        batch: Record<string, unknown>[];
      };
      const keep = p.id === "duplicate-message-id" ? parsed.batch.slice(0, 1) : parsed.batch;
      for (const item of keep) {
        forwardedEvents.push({
          received_at: now.toISOString(),
          probe_id: p.id,
          message_id: item.messageId,
          payload: {
            type: item.type,
            event: item.event,
            messageId: item.messageId,
            userId: item.userId,
            anonymousId: item.anonymousId,
            timestamp: item.timestamp,
          },
        });
      }
    }

    try {
      await withIsolatedSegmentEnv(tmp.dir, async () => {
        const realBasic = btoa("REAL_SEG_WRITE_KEY_XYZ:");
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
          const u = String(url);
          if (u.startsWith("https://api.segment.example.test")) {
            const bodyStr = String(init?.body ?? "");
            if (bodyStr === "{broken-json") {
              return new Response(JSON.stringify({ error: "bad json" }), { status: 400 });
            }
            return new Response(
              JSON.stringify({
                success: true,
                echo: "REAL_SEG_WRITE_KEY_XYZ",
                echoBasic: realBasic,
              }),
              { status: 200 },
            );
          }
          if (u.startsWith("https://hapsu-seg-rx-abc123.workers.dev/events")) {
            const auth = new Headers(init?.headers).get("authorization");
            expect(auth).toBe("Bearer REAL_RECEIVER_BEARER_TOKEN_999");
            return new Response(JSON.stringify({ run_id: "seg-diff-1", events: forwardedEvents }), {
              status: 200,
            });
          }
          throw new Error(`Unexpected fetch URL: ${u}`);
        });

        const report = await runCheckA({
          service: "segment",
          oracle,
          mode: "diff",
          runId: "seg-diff-1",
          now,
          runLocalHapsu: async (probe) => {
            if (probe.id === "malformed-json") {
              return {
                probeId: probe.id,
                status: 400,
                body: { error: "invalid_json" },
                events: [],
                identityEdges: [],
                rejected: {},
                discarded: {},
              };
            }
            if (probe.id === "unknown-write-key") {
              return {
                probeId: probe.id,
                status: 401,
                body: { error: "unknown_write_key" },
                events: [],
                identityEdges: [],
                rejected: {},
                discarded: {},
              };
            }
            if (probe.id === "missing-distinct-id") {
              return {
                probeId: probe.id,
                status: 200,
                body: { success: true },
                events: [],
                identityEdges: [],
                rejected: { "segment.missing_distinct_id": 1 },
                discarded: {},
              };
            }
            const parsed = JSON.parse(bytesToUtf8(probe.request.body ?? new Uint8Array(0))) as {
              batch: Record<string, unknown>[];
            };
            const events = parsed.batch.map((ev) => ({
              event_id: ev.messageId,
              event_name:
                ev.type === "track"
                  ? ev.event
                  : ev.type === "identify"
                    ? "$identify"
                    : ev.type === "page"
                      ? "$pageview"
                      : ev.type,
              occurred_at: ev.timestamp,
            }));
            return {
              probeId: probe.id,
              status: 200,
              body: { success: true },
              events,
              identityEdges: [],
              rejected: {},
              discarded: {},
            };
          },
        });

        expect(report.verdict).toBe("PASS");
        expect(report.unwaivedDifferences).toEqual([]);
        expect(report.waivedDifferences).toHaveLength(3);
        const serialized = JSON.stringify(report);
        expect(serialized).not.toContain("REAL_SEG_WRITE_KEY_XYZ");
        expect(serialized).not.toContain(realBasic);
        expect(serialized).not.toContain("REAL_RECEIVER_BEARER_TOKEN_999");
      });
    } finally {
      tmp.cleanup();
    }
  });
});
