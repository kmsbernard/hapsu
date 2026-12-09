import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  callsForScenarioRun,
  type TimelineLike,
} from "../../poc/5/rn-recorder/postprocess/calls.ts";
import { scriptedResponse } from "../../poc/5/rn-recorder/recorder/lib.ts";
import {
  defaultOptions,
  type RecordedRequest,
  startRecorder,
} from "../../poc/5/rn-recorder/recorder/recorder.ts";
import { loadScenarios, type Scenario } from "../../poc/5/rn-recorder/recorder/scenarios.ts";
import { stubUpstream } from "../../poc/5/rn-recorder/recorder/upstream.ts";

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
      const completionOrder: string[] = [];
      const started = Date.now();
      const firstReq = sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        overlapWire.headers,
        overlapWire.body,
      ).then((reply) => {
        completionOrder.push("first");
        return { reply, elapsed: Date.now() - started };
      });
      await new Promise((r) => setTimeout(r, 30));
      const secondReq = sendRaw(
        rec.url,
        "POST",
        "/track/?ip=1",
        overlapWire.headers,
        overlapWire.body,
      ).then((reply) => {
        completionOrder.push("second");
        return { reply, elapsed: Date.now() - started };
      });
      const [firstResult, secondResult] = await Promise.all([firstReq, secondReq]);
      expect(completionOrder).toEqual(["second", "first"]);
      expect(firstResult.reply.status).toBe(503);
      expect(firstResult.elapsed).toBeGreaterThanOrEqual(120);
      expect(secondResult.reply.status).toBe(200);
      expect(secondResult.reply.body).toBe("1");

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
      expect(jsRecords.map((r) => r.attempt).sort()).toEqual([1, 2]);
      expect(jsRecords.find((r) => r.answered_by === "plan")?.plan?.delay_ms).toBe(150);
      const iosRecords = records.filter((r) => r.event_ids.includes("ev-resent-ios"));
      expect(iosRecords).toHaveLength(2);
      expect(iosRecords.map((r) => r.attempt)).toEqual([1, 2]);
    } finally {
      await rec.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
