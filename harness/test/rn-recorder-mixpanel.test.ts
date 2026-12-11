import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

async function runCtl(
  ctlPath: string,
  args: string[],
  recorderUrl: string,
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const out = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", ctlPath, ...args],
      { encoding: "utf8", env: { ...process.env, HAPSU_RECORDER: recorderUrl } },
    );
    return { status: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      status: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

import {
  callsForScenarioRun,
  type TimelineLike,
} from "../../harness/recorders/rn/postprocess/calls.ts";
import { scriptedResponse } from "../../harness/recorders/rn/recorder/lib.ts";
import {
  defaultOptions,
  type RecordedRequest,
  startRecorder,
} from "../../harness/recorders/rn/recorder/recorder.ts";
import {
  isValidDelayMs,
  KIT_DIR,
  loadScenarios,
  MAX_DELAY_MS,
  SCENARIOS_PATH,
  type Scenario,
} from "../../harness/recorders/rn/recorder/scenarios.ts";
import { stubUpstream } from "../../harness/recorders/rn/recorder/upstream.ts";

const MP_TOKEN = "FAKE_MIXPANEL_TOKEN_rn0000000001";
const INGEST_ROUTES = ["/track", "/track/", "/engage", "/engage/", "/groups", "/groups/"] as const;
const VERBOSE_BODY = '{"status":1,"error":null}';

interface HttpReply {
  status: number;
  headers: Record<string, string>;
  body: string;
  error?: string;
}

function sendRaw(
  base: string,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<HttpReply> {
  return new Promise((resolve) => {
    const url = new URL(reqPath, base);
    const req = http.request(
      url,
      { method, headers: { ...headers, ...(body && { "content-length": String(body.length) }) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") out[k] = v;
          resolve({
            status: res.statusCode ?? 0,
            headers: out,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", (e) => resolve({ status: 0, headers: {}, body: "", error: e.message }));
    if (body) req.write(body);
    req.end();
  });
}

async function control(
  base: string,
  route: string,
  input?: unknown,
): Promise<Record<string, unknown>> {
  const res = await sendRaw(
    base,
    input === undefined ? "GET" : "POST",
    `/_rec${route}`,
    { "content-type": "application/json" },
    input === undefined ? undefined : Buffer.from(JSON.stringify(input)),
  );
  expect(res.status, `${route}: ${res.body}`).toBe(200);
  return JSON.parse(res.body) as Record<string, unknown>;
}

/**
 * Freezes the recorder's planned-delay timer, so a delayed exchange stays in flight until the test
 * advances the clock. Real sockets and `Date` keep working. `afterEach` restores real timers.
 */
function freezeDelayTimers(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

/**
 * Waits until exactly `count` planned-delay timers are armed. This replaces guessing with a short
 * sleep that a request has reached its delay, or that an abort has been handled.
 */
async function waitForDelayTimers(count: number): Promise<void> {
  const deadline = performance.now() + 4_000;
  while (vi.getTimerCount() !== count) {
    if (performance.now() > deadline) {
      throw new Error(`expected ${count} armed delay timers, found ${vi.getTimerCount()}`);
    }
    await new Promise<void>((r) => setImmediate(r));
  }
}

function encodeMixpanelWire(
  mode: "ios" | "android" | "js",
  event: string,
  eventId: string,
  options?: { verboseForm?: boolean },
): { headers: Record<string, string>; body: Buffer } {
  const json = JSON.stringify([
    {
      event,
      $mp_metadata: { $mp_event_id: eventId },
      properties: {
        token: MP_TOKEN,
        distinct_id: `$device:${eventId}`,
        mp_lib: "react-native",
        $lib_version: "4.1.0",
        $os: mode === "ios" ? "iOS" : mode === "android" ? "Android" : "android",
        time: 1796565440000,
      },
    },
  ]);
  if (mode === "ios") {
    return {
      headers: {
        "content-type": "application/json",
        "user-agent": "HapsuRNRecorder/1 CFNetwork/3896 Darwin/27.2.0",
      },
      body: Buffer.from(json, "utf8"),
    };
  }
  const params = new URLSearchParams();
  params.set("data", mode === "android" ? Buffer.from(json, "utf8").toString("base64") : json);
  if (options?.verboseForm) params.set("verbose", "1");
  return {
    headers: {
      "content-type":
        mode === "android"
          ? "application/x-www-form-urlencoded; charset=utf-8"
          : "application/x-www-form-urlencoded",
      "user-agent": mode === "android" ? "Dalvik/2.1.0 (Linux; U; Android 16)" : "okhttp/4.9.2",
    },
    body: Buffer.from(params.toString(), "utf8"),
  };
}

function completeTimeline(scenario: Scenario): TimelineLike[] {
  return [
    { type: "start" },
    ...scenario.steps.map(
      (step, index): TimelineLike => ({
        type: "step",
        index,
        do: step.do ?? null,
        args: step.args ?? {},
        ...(step.marker !== undefined ? { marker: step.marker } : {}),
      }),
    ),
    { type: "stop" },
  ];
}

afterEach(() => {
  vi.useRealTimers();
});

describe("RN recorder H19: request-aware stub, delayMs, and Mixpanel scenarios", () => {
  it("stubUpstream adopts findStubResponseFor across Mixpanel ingest routes", async () => {
    const stub = stubUpstream();
    for (const route of INGEST_ROUTES) {
      const quiet = await stub.forward({
        method: "POST",
        path: route,
        query: "ip=1",
        headers: { "content-type": "application/json" },
        body: Buffer.from("[]"),
      });
      expect(quiet.status, `${route} quiet`).toBe(200);
      expect(quiet.body, `${route} quiet`).toBe("1");

      const verboseQuery = await stub.forward({
        method: "POST",
        path: route,
        query: "ip=1&verbose=1",
        headers: { "content-type": "application/json" },
        body: Buffer.from("[]"),
      });
      expect(verboseQuery.status, `${route} verbose query`).toBe(200);
      expect(verboseQuery.body, `${route} verbose query`).toBe(VERBOSE_BODY);

      const verboseForm = await stub.forward({
        method: "POST",
        path: route,
        query: "ip=1",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: Buffer.from("data=%5B%5D&verbose=1"),
      });
      expect(verboseForm.status, `${route} verbose form`).toBe(200);
      expect(verboseForm.body, `${route} verbose form`).toBe(VERBOSE_BODY);

      const verboseZero = await stub.forward({
        method: "POST",
        path: route,
        query: "verbose=0",
        headers: { "content-type": "application/json" },
        body: Buffer.from("[]"),
      });
      expect(verboseZero.status, `${route} verbose=0`).toBe(200);
      expect(verboseZero.body, `${route} verbose=0`).toBe("1");
    }

    const unknown = await stub.forward({
      method: "POST",
      path: "/not-a-route",
      query: "",
      headers: {},
      body: Buffer.alloc(0),
    });
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.body)).toEqual({ error: "stub_unknown_route" });

    const preflight = await stub.forward({
      method: "OPTIONS",
      path: "/track/",
      query: "",
      headers: {},
      body: Buffer.alloc(0),
    });
    expect(preflight.status).toBe(204);
    expect(preflight.body).toBe("");
  });

  it("scriptedResponse honors custom body and preserves default error shape", () => {
    const customObj = scriptedResponse({
      status: 200,
      body: { status: 0, error: "invalid token" },
      times: 1,
      sdk: "mixpanel",
      routes: "ingest",
    });
    expect(customObj.status).toBe(200);
    expect(customObj.body).toBe('{"status":0,"error":"invalid token"}');

    const customStr = scriptedResponse({
      status: 200,
      body: "1",
      times: 1,
      sdk: "mixpanel",
      routes: "ingest",
    });
    expect(customStr.body).toBe("1");

    const fallback = scriptedResponse({
      status: 503,
      times: 1,
      sdk: "mixpanel",
      routes: "ingest",
    });
    expect(fallback.status).toBe(503);
    expect(fallback.body).toBe('{"error":"send_failed"}');
  });

  it("defines mixpanel-status-0, mixpanel-verbose, and mixpanel-resent scenarios and generates call facts", () => {
    const file = loadScenarios();
    const status0 = file.scenarios.find((s) => s.id === "mixpanel-status-0");
    const verbose = file.scenarios.find((s) => s.id === "mixpanel-verbose");
    const resent = file.scenarios.find((s) => s.id === "mixpanel-resent");

    expect(status0?.sdks).toEqual(["mixpanel"]);
    expect(status0?.retry).toMatchObject({
      status: 200,
      body: { status: 0, error: "invalid token" },
      times: -1,
      sdk: "mixpanel",
    });

    expect(verbose?.sdks).toEqual(["mixpanel"]);
    expect(verbose?.fixtures).toBe(true);
    expect(verbose?.steps.some((st) => st.do === "mp.set_logging")).toBe(true);

    expect(resent?.sdks).toEqual(["mixpanel"]);
    expect(resent?.retry).toMatchObject({
      status: 503,
      delay_ms: 4000,
      times: 1,
      sdk: "mixpanel",
    });

    if (!verbose) throw new Error("expected mixpanel-verbose");
    const produced = callsForScenarioRun(verbose, completeTimeline(verbose), {
      requireComplete: true,
      stepsTotal: verbose.steps.length,
    });
    expect(produced).toHaveLength(1);
    expect(produced[0]?.protocol).toBe("mixpanel");
    expect(produced[0]?.calls).toEqual([
      { kind: "track", marker: "mixpanel-verbose#1", name: "verbose_logging_on" },
      { kind: "flush" },
      { kind: "track", marker: "mixpanel-verbose#2", name: "verbose_logging_off" },
      { kind: "flush" },
    ]);
  });

  it("runs mixpanel-verbose, mixpanel-status-0, and mixpanel-resent with delayMs across iOS, Android, and JS wire formats", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rn-h19-"));
    const sessionsDir = path.join(tmp, "sessions");
    const format2OutDir = path.join(tmp, "fixtures");
    const rec = await startRecorder(
      {
        ...defaultOptions(),
        port: 0,
        host: "127.0.0.1",
        session: "h19-vitest",
        sessionsDir,
        upstream: "stub",
        format2OutDir,
        format2Protocol: "mixpanel",
        format2Sender: "rn-android",
        failClosedKeys: true,
        adb: false,
      },
      () => {},
    );
    try {
      // 1. mixpanel-verbose across iOS, Android, and JS wire encodings.
      await control(rec.url, "/start", { scenario: "mixpanel-verbose" });
      for (const mode of ["ios", "android", "js"] as const) {
        const quiet = encodeMixpanelWire(mode, "verbose_logging_off", `ev-q-${mode}`);
        const quietRes = await sendRaw(rec.url, "POST", "/track/?ip=1", quiet.headers, quiet.body);
        expect(quietRes.status, `${mode} quiet`).toBe(200);
        expect(quietRes.body, `${mode} quiet`).toBe("1");

        const verbose =
          mode === "ios"
            ? {
                path: "/track/?ip=1&verbose=1",
                ...encodeMixpanelWire(mode, "verbose_logging_on", `ev-v-${mode}`),
              }
            : {
                path: "/track/?ip=1",
                ...encodeMixpanelWire(mode, "verbose_logging_on", `ev-v-${mode}`, {
                  verboseForm: true,
                }),
              };
        const verboseRes = await sendRaw(
          rec.url,
          "POST",
          verbose.path,
          verbose.headers,
          verbose.body,
        );
        expect(verboseRes.status, `${mode} verbose`).toBe(200);
        expect(verboseRes.body, `${mode} verbose`).toBe(VERBOSE_BODY);
      }

      const f2Dir = path.join(format2OutDir, "mixpanel", "rn-android", "4.1.0", "recorded-android");
      const firstFixture = JSON.parse(
        fs.readFileSync(path.join(f2Dir, "mixpanel-verbose-01.json"), "utf8"),
      ) as { response: { body: unknown } };
      const secondFixture = JSON.parse(
        fs.readFileSync(path.join(f2Dir, "mixpanel-verbose-02.json"), "utf8"),
      ) as { response: { body: unknown } };
      expect(firstFixture.response.body).toBe(1);
      expect(secondFixture.response.body).toEqual({ status: 1, error: null });

      // 2. mixpanel-status-0 across iOS, Android, and JS wire encodings.
      await control(rec.url, "/start", { scenario: "mixpanel-status-0" });
      await control(rec.url, "/step", { index: 0 });
      for (const mode of ["ios", "android", "js"] as const) {
        const wire = encodeMixpanelWire(mode, "status_0_probe", `ev-s0-${mode}`);
        const res = await sendRaw(rec.url, "POST", "/track/?ip=1", wire.headers, wire.body);
        expect(res.status, `${mode} status:0`).toBe(200);
        expect(res.body, `${mode} status:0`).toBe('{"status":0,"error":"invalid token"}');
      }
      await control(rec.url, "/step", { index: 4 }); // proxy: recover
      const afterRecover = encodeMixpanelWire("ios", "status_0_after_recover", "ev-s0-after");
      const afterRes = await sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        afterRecover.headers,
        afterRecover.body,
      );
      expect(afterRes.status).toBe(200);
      expect(afterRes.body).toBe("1");

      // 3. mixpanel-resent: step 0 applies delayMs=4000, times=1, status=503.
      await control(rec.url, "/start", { scenario: "mixpanel-resent" });
      await control(rec.url, "/step", { index: 0 });
      const status = await control(rec.url, "/status");
      expect(status.plan).toEqual([
        expect.objectContaining({
          status: 503,
          delayMs: 4000,
          times: 1,
          protocol: "mixpanel",
          routes: "ingest",
        }),
      ]);

      // 4. Deterministic short delay_ms with overlapping JS-mode resend.
      await control(rec.url, "/recover", {});
      await control(rec.url, "/fail", {
        status: 503,
        delay_ms: 150,
        times: 1,
        sdk: "mixpanel",
      });
      const overlapWire = encodeMixpanelWire("js", "resent_probe", "ev-resent-js");
      freezeDelayTimers();
      let firstSettled = false;
      const firstReq = sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        overlapWire.headers,
        overlapWire.body,
      ).then((reply) => {
        firstSettled = true;
        return reply;
      });
      await waitForDelayTimers(1);
      // The resend is answered while the delayed original is still held.
      const secondReply = await sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        overlapWire.headers,
        overlapWire.body,
      );
      expect(secondReply.status).toBe(200);
      expect(secondReply.body).toBe("1");
      // The original is held for the full 150ms delay, and no longer.
      await vi.advanceTimersByTimeAsync(149);
      expect(vi.getTimerCount()).toBe(1);
      expect(firstSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
      expect((await firstReq).status).toBe(503);
      vi.useRealTimers();

      // 5. Sequential resend (iOS/Android pattern) using camelCase delayMs.
      await control(rec.url, "/fail", {
        status: 503,
        delayMs: 80,
        times: 1,
        sdk: "mixpanel",
      });
      const iosWire = encodeMixpanelWire("ios", "resent_probe", "ev-resent-ios");
      const seqStart = Date.now();
      const seqFirst = await sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        iosWire.headers,
        iosWire.body,
      );
      expect(seqFirst.status).toBe(503);
      expect(Date.now() - seqStart).toBeGreaterThanOrEqual(60);
      const seqSecond = await sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        iosWire.headers,
        iosWire.body,
      );
      expect(seqSecond.status).toBe(200);
      expect(seqSecond.body).toBe("1");

      // 6. Delayed socket drop works and invalid delay_ms is rejected.
      await control(rec.url, "/fail", {
        drop: true,
        delay_ms: 80,
        times: 1,
        sdk: "mixpanel",
      });
      const dropStart = Date.now();
      const dropWire = encodeMixpanelWire("android", "resent_drop", "ev-drop-and");
      const dropped = await sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        dropWire.headers,
        dropWire.body,
      );
      expect(dropped.status).toBe(0);
      expect(dropped.error).toBeDefined();
      expect(Date.now() - dropStart).toBeGreaterThanOrEqual(60);

      const badDelay = await sendRaw(
        rec.url,
        "POST",
        "/_rec/fail",
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ status: 503, delay_ms: -1, times: 1 })),
      );
      expect(badDelay.status).toBe(400);

      await control(rec.url, "/stop", {});
      const reqLogPath = path.join(
        sessionsDir,
        "h19-vitest",
        "03-mixpanel-resent",
        "requests.jsonl",
      );
      const records = fs
        .readFileSync(reqLogPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as RecordedRequest);
      const jsRecords = records.filter((r) => r.event_ids.includes("ev-resent-js"));
      expect(jsRecords).toHaveLength(2);
      const jsDelayedOriginal = jsRecords.find((r) => r.answered_by === "plan");
      const jsOverlapResend = jsRecords.find((r) => r.answered_by === "stub");
      expect(jsDelayedOriginal?.status).toBe(503);
      expect(jsDelayedOriginal?.attempt).toBe(1);
      expect(jsDelayedOriginal?.plan?.delay_ms).toBe(150);
      expect(jsOverlapResend?.status).toBe(200);
      expect(jsOverlapResend?.attempt).toBe(2);
      expect(jsDelayedOriginal?.t_ms).toBeLessThanOrEqual(jsOverlapResend?.t_ms ?? -1);
      const iosRecords = records.filter((r) => r.event_ids.includes("ev-resent-ios"));
      expect(iosRecords).toHaveLength(2);
      expect(iosRecords.map((r) => r.attempt)).toEqual([1, 2]);
    } finally {
      await rec.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("pins delayed exchanges to their originating run when switching scenarios mid-delay", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rn-h19-switch-"));
    const sessionsDir = path.join(tmp, "sessions");
    const rec = await startRecorder(
      {
        ...defaultOptions(),
        port: 0,
        host: "127.0.0.1",
        session: "switch-test",
        sessionsDir,
        upstream: "stub",
        failClosedKeys: true,
        adb: false,
      },
      () => {},
    );
    try {
      await control(rec.url, "/start", { scenario: "mixpanel-resent" });
      await control(rec.url, "/fail", {
        status: 503,
        delay_ms: 160,
        times: 1,
        sdk: "mixpanel",
      });
      const wire = encodeMixpanelWire("js", "resent_probe", "ev-origin-pin");
      freezeDelayTimers();
      const delayedPromise = sendRaw(rec.url, "POST", "/track/?ip=1", wire.headers, wire.body);
      await waitForDelayTimers(1);
      await control(rec.url, "/start", { scenario: "mixpanel-verbose" });
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(160);
      vi.useRealTimers();

      const reply = await delayedPromise;
      expect(reply.status).toBe(503);

      // New request under the second scenario still records under 02-mixpanel-verbose.
      const vWire = encodeMixpanelWire("ios", "verbose_logging_off", "ev-new-run");
      const vReply = await sendRaw(rec.url, "POST", "/track/?ip=1", vWire.headers, vWire.body);
      expect(vReply.status).toBe(200);
      expect(vReply.body).toBe("1");

      await control(rec.url, "/stop", {});

      const firstRunDir = path.join(sessionsDir, "switch-test", "01-mixpanel-resent");
      const secondRunDir = path.join(sessionsDir, "switch-test", "02-mixpanel-verbose");
      const firstRecords = fs
        .readFileSync(path.join(firstRunDir, "requests.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as RecordedRequest);
      const secondRecords = fs
        .readFileSync(path.join(secondRunDir, "requests.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as RecordedRequest);

      expect(firstRecords).toHaveLength(1);
      expect(firstRecords[0]?.scenario).toBe("mixpanel-resent");
      expect(firstRecords[0]?.run).toBe("01-mixpanel-resent");
      expect(firstRecords[0]?.event_ids).toEqual(["ev-origin-pin"]);
      expect(firstRecords[0]?.attempt).toBe(1);
      expect(firstRecords[0]?.t_ms).toBeGreaterThanOrEqual(0);

      const firstMeta = JSON.parse(fs.readFileSync(path.join(firstRunDir, "run.json"), "utf8")) as {
        requests: number;
      };
      expect(firstMeta.requests).toBe(1);

      expect(secondRecords).toHaveLength(1);
      expect(secondRecords[0]?.scenario).toBe("mixpanel-verbose");
      expect(secondRecords[0]?.event_ids).toEqual(["ev-new-run"]);
      expect(secondRecords[0]?.t_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await rec.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels in-flight delay timers on client abort and on close() with zero post-close writes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rn-h19-lifecycle-"));
    const sessionsDir = path.join(tmp, "sessions");
    try {
      // (a) Client abort during a long delay cancels the timer promptly; recorder stays healthy.
      const abortRec = await startRecorder(
        {
          ...defaultOptions(),
          port: 0,
          host: "127.0.0.1",
          session: "abort-test",
          sessionsDir,
          upstream: "stub",
          failClosedKeys: true,
          adb: false,
        },
        () => {},
      );
      try {
        await control(abortRec.url, "/start", { scenario: "mixpanel-resent" });
        await control(abortRec.url, "/fail", {
          status: 503,
          delay_ms: 5000,
          times: 1,
          sdk: "mixpanel",
        });
        const wire = encodeMixpanelWire("js", "resent_probe", "ev-client-abort");
        freezeDelayTimers();
        const req = http.request(new URL("/track/?ip=1", abortRec.url), {
          method: "POST",
          headers: { ...wire.headers, "content-length": String(wire.body.length) },
        });
        req.on("error", () => {});
        req.write(wire.body);
        req.end();
        await waitForDelayTimers(1);
        req.destroy();
        // The clock is frozen, so only cancellation can clear the 5s timer.
        await waitForDelayTimers(0);

        // Follow-up request succeeds immediately and gets attempt 2 for the same event.
        const followup = await sendRaw(
          abortRec.url,
          "POST",
          "/track/?ip=1",
          wire.headers,
          wire.body,
        );
        expect(followup.status).toBe(200);
        expect(followup.body).toBe("1");
      } finally {
        vi.useRealTimers();
        await abortRec.close();
      }

      const abortLogPath = path.join(
        sessionsDir,
        "abort-test",
        "01-mixpanel-resent",
        "requests.jsonl",
      );
      const abortRecords = fs
        .readFileSync(abortLogPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as RecordedRequest);
      // Aborted planned 503 was not recorded; follow-up 200 was recorded as attempt 2.
      expect(abortRecords).toHaveLength(1);
      expect(abortRecords[0]?.status).toBe(200);
      expect(abortRecords[0]?.attempt).toBe(2);

      // (b) close() while a delayed request is still in-flight cancels/drains before resolving,
      // writing no 00-unscoped directory or post-close records even after waiting past delay_ms.
      const closeRec = await startRecorder(
        {
          ...defaultOptions(),
          port: 0,
          host: "127.0.0.1",
          session: "close-test",
          sessionsDir,
          upstream: "stub",
          failClosedKeys: true,
          adb: false,
        },
        () => {},
      );
      await control(closeRec.url, "/start", { scenario: "mixpanel-resent" });
      await control(closeRec.url, "/fail", {
        status: 503,
        delay_ms: 220,
        times: 1,
        sdk: "mixpanel",
      });
      const pendingWire = encodeMixpanelWire("js", "resent_probe", "ev-close-inflight");
      freezeDelayTimers();
      const pendingPromise = sendRaw(
        closeRec.url,
        "POST",
        "/track/?ip=1",
        pendingWire.headers,
        pendingWire.body,
      );
      await waitForDelayTimers(1);
      // The clock is frozen: a close() that waited out the delay would never resolve, and one that
      // left the timer armed would fail the count.
      await closeRec.close();
      expect(vi.getTimerCount()).toBe(0);
      expect((await pendingPromise).status).toBe(0);

      // Move past the original 220ms delay, leave real time for any stray write to land, and assert
      // zero post-close writes or 00-unscoped creation.
      await vi.advanceTimersByTimeAsync(260);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 40));
      expect(fs.existsSync(path.join(sessionsDir, "close-test", "00-unscoped"))).toBe(false);
      expect(
        fs.existsSync(path.join(sessionsDir, "close-test", "01-mixpanel-resent", "requests.jsonl")),
      ).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces MAX_DELAY_MS (2_147_483_647) consistently across scenarios, control API, and CLI", async () => {
    expect(MAX_DELAY_MS).toBe(2_147_483_647);
    expect(isValidDelayMs(0)).toBe(true);
    expect(isValidDelayMs(2_147_483_647)).toBe(true);
    expect(isValidDelayMs(2_147_483_648)).toBe(false);
    expect(isValidDelayMs(-1)).toBe(false);
    expect(isValidDelayMs(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidDelayMs(Number.NaN)).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rn-h19-cap-"));
    const sessionsDir = path.join(tmp, "sessions");
    const rec = await startRecorder(
      {
        ...defaultOptions(),
        port: 0,
        host: "127.0.0.1",
        session: "cap-test",
        sessionsDir,
        upstream: "stub",
        failClosedKeys: true,
        adb: false,
      },
      () => {},
    );
    try {
      // Scenario loader boundary
      const raw = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8")) as {
        scenarios: { id: string; retry?: { delay_ms?: number } }[];
      };
      const withDelay = (d: number) => ({
        ...raw,
        scenarios: raw.scenarios.map((s) =>
          s.id === "mixpanel-resent" && s.retry ? { ...s, retry: { ...s.retry, delay_ms: d } } : s,
        ),
      });
      const atMaxPath = path.join(tmp, "at-max.json");
      const overMaxPath = path.join(tmp, "over-max.json");
      fs.writeFileSync(atMaxPath, JSON.stringify(withDelay(2_147_483_647)));
      fs.writeFileSync(overMaxPath, JSON.stringify(withDelay(2_147_483_648)));
      expect(() => loadScenarios(atMaxPath)).not.toThrow();
      expect(() => loadScenarios(overMaxPath)).toThrow(/2147483647/);

      // Control API boundary
      const accepted = await sendRaw(
        rec.url,
        "POST",
        "/_rec/fail",
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ status: 503, delay_ms: 2_147_483_647, times: 1 })),
      );
      expect(accepted.status).toBe(200);
      await control(rec.url, "/recover", {});

      const rejected = await sendRaw(
        rec.url,
        "POST",
        "/_rec/fail",
        { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ status: 503, delay_ms: 2_147_483_648, times: 1 })),
      );
      expect(rejected.status).toBe(400);

      // CLI boundary
      const ctlPath = path.join(KIT_DIR, "recorder", "ctl.ts");
      const cliOk = await runCtl(
        ctlPath,
        ["fail", "503", "1", "--delay-ms", "2147483647"],
        rec.url,
      );
      expect(cliOk.status, cliOk.stderr).toBe(0);
      await control(rec.url, "/recover", {});

      const cliOver = await runCtl(
        ctlPath,
        ["fail", "503", "1", "--delay-ms", "2147483648"],
        rec.url,
      );
      expect(cliOver.status).not.toBe(0);
      expect(cliOver.stderr).toContain("2147483647");
    } finally {
      await rec.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
