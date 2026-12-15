/**
 * Self-tests for H19: request-aware stub (`findStubResponseFor`), custom planned response bodies,
 * response delay (`delayMs`), and the Mixpanel RN scenarios (`mixpanel-status-0`,
 * `mixpanel-verbose`, `mixpanel-resent`) across iOS, Android, and JS wire encodings. No device.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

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

import { mixpanelManifest } from "../../../protocols/mixpanel/index.ts";
import { callsForScenarioRun, type TimelineLike } from "../postprocess/calls.ts";
import { scriptedResponse } from "../recorder/lib.ts";
import { defaultOptions, type RecordedRequest, startRecorder } from "../recorder/recorder.ts";
import {
  isValidDelayMs,
  KIT_DIR,
  loadScenarios,
  MAX_DELAY_MS,
  SCENARIOS_PATH,
  type Scenario,
} from "../recorder/scenarios.ts";
import { stubUpstream } from "../recorder/upstream.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
type Json = Record<string, unknown>;

const MP_TOKEN = "FAKE_MIXPANEL_TOKEN_rn0000000001";
const INGEST_ROUTES = ["/track", "/track/", "/engage", "/engage/", "/groups", "/groups/"] as const;
const VERBOSE_BODY = '{"status":1,"error":null}';

interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string;
  error?: string;
}

function send(
  base: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<Reply> {
  return new Promise((resolve) => {
    const url = new URL(path, base);
    const req = httpRequest(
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

async function control(base: string, path: string, input?: unknown): Promise<Json> {
  const r = await send(
    base,
    input === undefined ? "GET" : "POST",
    `/_rec${path}`,
    { "content-type": "application/json" },
    input === undefined ? undefined : Buffer.from(JSON.stringify(input)),
  );
  if (r.status !== 200) throw new Error(`control ${path}: ${r.status} ${r.body}`);
  return JSON.parse(r.body) as Json;
}

function mixpanelPayload(event: string, eventId: string, os: string): unknown[] {
  return [
    {
      event,
      $mp_metadata: { $mp_event_id: eventId },
      properties: {
        token: MP_TOKEN,
        distinct_id: `$device:${eventId}`,
        mp_lib: "react-native",
        $lib_version: "4.1.0",
        $os: os,
        time: 1796565440000,
      },
    },
  ];
}

/** Encodes one Mixpanel batch in the exact wire format used by rn-ios, rn-android, or rn-js. */
export function encodeMixpanelWire(
  mode: "ios" | "android" | "js",
  event: string,
  eventId: string,
  options?: { verboseForm?: boolean },
): { headers: Record<string, string>; body: Buffer } {
  const json = JSON.stringify(
    mixpanelPayload(
      event,
      eventId,
      mode === "ios" ? "iOS" : mode === "android" ? "Android" : "android",
    ),
  );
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

export async function mixpanelH19Checks(check: Check, tmp: string): Promise<void> {
  console.log("mixpanel request-aware stub, delayMs, and H19 scenarios");

  // 1. Unit: stubUpstream uses findStubResponseFor across all Mixpanel ingest routes.
  const stub = stubUpstream();
  let stubOk = true;
  let stubDetail = "";
  for (const route of INGEST_ROUTES) {
    const quiet = await stub.forward({
      method: "POST",
      path: route,
      query: "ip=1",
      headers: { "content-type": "application/json" },
      body: Buffer.from("[]"),
    });
    const verboseQuery = await stub.forward({
      method: "POST",
      path: route,
      query: "ip=1&verbose=1",
      headers: { "content-type": "application/json" },
      body: Buffer.from("[]"),
    });
    const verboseForm = await stub.forward({
      method: "POST",
      path: route,
      query: "ip=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: Buffer.from("data=%5B%5D&verbose=1"),
    });
    const verboseZero = await stub.forward({
      method: "POST",
      path: route,
      query: "verbose=0",
      headers: { "content-type": "application/json" },
      body: Buffer.from("[]"),
    });
    if (
      quiet.status !== 200 ||
      quiet.body !== "1" ||
      verboseQuery.status !== 200 ||
      verboseQuery.body !== VERBOSE_BODY ||
      verboseForm.status !== 200 ||
      verboseForm.body !== VERBOSE_BODY ||
      verboseZero.status !== 200 ||
      verboseZero.body !== "1"
    ) {
      stubOk = false;
      stubDetail = `${route}: quiet=${quiet.body} q=${verboseQuery.body} f=${verboseForm.body} z=${verboseZero.body}`;
      break;
    }
  }
  const unknown = await stub.forward({
    method: "POST",
    path: "/not-a-route",
    query: "",
    headers: {},
    body: Buffer.alloc(0),
  });
  check(
    "stubUpstream adopts findStubResponseFor (verbose=1 query/form -> object, otherwise 1, unknown -> 404)",
    stubOk && unknown.status === 404,
    stubDetail || `unknown=${unknown.status}`,
  );

  // 2. Unit: scriptedResponse custom body and default fallback.
  const custom = scriptedResponse({
    status: 200,
    body: { status: 0, error: "invalid token" },
    times: 1,
    sdk: "mixpanel",
    routes: "ingest",
  });
  const fallback = scriptedResponse({
    status: 503,
    times: 1,
    sdk: "mixpanel",
    routes: "ingest",
  });
  check(
    "scriptedResponse supports custom JSON body and keeps default error shape",
    custom.status === 200 &&
      custom.body === '{"status":0,"error":"invalid token"}' &&
      fallback.status === 503 &&
      fallback.body === '{"error":"send_failed"}',
    `custom=${custom.body} fallback=${fallback.body}`,
  );

  // 3. Scenarios data + calls generation for mixpanel-verbose.
  const file = loadScenarios();
  const status0 = file.scenarios.find((s) => s.id === "mixpanel-status-0");
  const verbose = file.scenarios.find((s) => s.id === "mixpanel-verbose");
  const resent = file.scenarios.find((s) => s.id === "mixpanel-resent");
  check(
    "scenarios.json defines mixpanel-status-0, mixpanel-verbose, and mixpanel-resent",
    status0?.retry?.status === 200 &&
      JSON.stringify(status0.retry.body) === '{"status":0,"error":"invalid token"}' &&
      verbose?.fixtures === true &&
      verbose.steps.some((st) => st.do === "mp.set_logging") &&
      resent?.retry?.status === 503 &&
      resent.retry.delay_ms === 4000 &&
      resent.retry.times === 1,
  );
  if (verbose) {
    const produced = callsForScenarioRun(verbose, completeTimeline(verbose), {
      requireComplete: true,
      stepsTotal: verbose.steps.length,
    });
    const mpCalls = produced.find((p) => p.protocol === "mixpanel")?.calls ?? [];
    check(
      "callsForScenarioRun maps mixpanel-verbose and omits mp.set_logging",
      produced.length === 1 &&
        mpCalls.length === 4 &&
        mpCalls[0]?.marker === "mixpanel-verbose#1" &&
        mpCalls[2]?.marker === "mixpanel-verbose#2",
      JSON.stringify(mpCalls),
    );
  }

  // 4. Live RN stub recorder checks across iOS, Android, and JS mode wire encodings.
  const sessions = join(tmp, "sessions-h19");
  const f2Out = join(tmp, "format2-h19");
  const rec = await startRecorder(
    {
      ...defaultOptions(),
      port: 0,
      host: "127.0.0.1",
      session: "selftest-h19",
      sessionsDir: sessions,
      upstream: "stub",
      format2OutDir: f2Out,
      format2Protocol: "mixpanel",
      format2Sender: "rn-android",
      failClosedKeys: true,
      adb: false,
    },
    () => {},
  );
  try {
    // 4a. mixpanel-verbose: quiet vs verbose query/form across iOS, Android, JS encodings.
    await control(rec.url, "/start", { scenario: "mixpanel-verbose" });
    const iosQuiet = encodeMixpanelWire("ios", "verbose_logging_off", "ev-ios-q");
    const iosQuietRes = await send(
      rec.url,
      "POST",
      "/track/?ip=1",
      iosQuiet.headers,
      iosQuiet.body,
    );
    const iosVerboseRes = await send(
      rec.url,
      "POST",
      "/track/?ip=1&verbose=1",
      iosQuiet.headers,
      iosQuiet.body,
    );
    const andQuiet = encodeMixpanelWire("android", "verbose_logging_off", "ev-and-q");
    const andQuietRes = await send(
      rec.url,
      "POST",
      "/track/?ip=1",
      andQuiet.headers,
      andQuiet.body,
    );
    const andVerbose = encodeMixpanelWire("android", "verbose_logging_on", "ev-and-v", {
      verboseForm: true,
    });
    const andVerboseRes = await send(
      rec.url,
      "POST",
      "/track/?ip=1",
      andVerbose.headers,
      andVerbose.body,
    );
    const jsQuiet = encodeMixpanelWire("js", "verbose_logging_off", "ev-js-q");
    const jsQuietRes = await send(rec.url, "POST", "/track/?ip=1", jsQuiet.headers, jsQuiet.body);
    const jsVerbose = encodeMixpanelWire("js", "verbose_logging_on", "ev-js-v", {
      verboseForm: true,
    });
    const jsVerboseRes = await send(
      rec.url,
      "POST",
      "/track/?ip=1",
      jsVerbose.headers,
      jsVerbose.body,
    );
    // Format 2 output folders follow the manifest sender pin, not the synthetic payload's version.
    const mpPin = mixpanelManifest.senders.find((s) => s.id === "rn-android")?.version ?? "?";
    const quietFixPath = join(
      f2Out,
      "mixpanel",
      "rn-android",
      mpPin,
      "recorded-android",
      "mixpanel-verbose-01.json",
    );
    const verboseFixPath = join(
      f2Out,
      "mixpanel",
      "rn-android",
      mpPin,
      "recorded-android",
      "mixpanel-verbose-02.json",
    );
    const quietFix = existsSync(quietFixPath)
      ? (JSON.parse(readFileSync(quietFixPath, "utf8")) as Json)
      : null;
    const verboseFix = existsSync(verboseFixPath)
      ? (JSON.parse(readFileSync(verboseFixPath, "utf8")) as Json)
      : null;
    check(
      "live RN stub recorder splits verbose=1 and non-verbose responses across iOS, Android, and JS wire formats",
      iosQuietRes.status === 200 &&
        iosQuietRes.body === "1" &&
        iosVerboseRes.status === 200 &&
        iosVerboseRes.body === VERBOSE_BODY &&
        andQuietRes.status === 200 &&
        andQuietRes.body === "1" &&
        andVerboseRes.status === 200 &&
        andVerboseRes.body === VERBOSE_BODY &&
        jsQuietRes.status === 200 &&
        jsQuietRes.body === "1" &&
        jsVerboseRes.status === 200 &&
        jsVerboseRes.body === VERBOSE_BODY &&
        (quietFix?.response as Json | undefined)?.body === 1 &&
        JSON.stringify((verboseFix?.response as Json | undefined)?.body) === VERBOSE_BODY,
      `ios=${iosQuietRes.body}/${iosVerboseRes.body} and=${andQuietRes.body}/${andVerboseRes.body} js=${jsQuietRes.body}/${jsVerboseRes.body}`,
    );

    // 4b. mixpanel-status-0: scenario step applies HTTP 200 + {"status":0,"error":"invalid token"} across all 3 modes.
    await control(rec.url, "/start", { scenario: "mixpanel-status-0" });
    await control(rec.url, "/step", { index: 0 });
    const status0Replies: Reply[] = [];
    for (const mode of ["ios", "android", "js"] as const) {
      const encoded = encodeMixpanelWire(mode, "status_0_probe", `ev-s0-${mode}`);
      status0Replies.push(
        await send(rec.url, "POST", "/track/?ip=1", encoded.headers, encoded.body),
      );
    }
    await control(rec.url, "/step", { index: 4 }); // proxy: recover
    const recovered = encodeMixpanelWire("js", "status_0_after_recover", "ev-s0-rec");
    const recoveredRes = await send(
      rec.url,
      "POST",
      "/track/?ip=1",
      recovered.headers,
      recovered.body,
    );
    check(
      "mixpanel-status-0 scenario returns HTTP 200 + status: 0 across iOS/Android/JS, then 1 after recover",
      status0Replies.every(
        (r) => r.status === 200 && r.body === '{"status":0,"error":"invalid token"}',
      ) &&
        recoveredRes.status === 200 &&
        recoveredRes.body === "1",
      `replies=${status0Replies.map((r) => `${r.status}:${r.body}`).join(", ")} rec=${recoveredRes.status}:${recoveredRes.body}`,
    );

    // 4c. mixpanel-resent: scenario step schedules delayMs=4000, and delay_ms works for overlapping & sequential resends.
    await control(rec.url, "/start", { scenario: "mixpanel-resent" });
    await control(rec.url, "/step", { index: 0 });
    const st = await control(rec.url, "/status");
    const plan = (st.plan as Json[] | undefined) ?? [];
    check(
      "mixpanel-resent step 0 plans status 503 with delayMs 4000 and times 1",
      plan.length === 1 &&
        plan[0]?.status === 503 &&
        plan[0]?.delayMs === 4000 &&
        plan[0]?.times === 1,
      JSON.stringify(plan),
    );

    // Exercise actual delay_ms with a short deterministic delay (150ms) and an overlapping JS resend.
    await control(rec.url, "/recover", {});
    await control(rec.url, "/fail", {
      status: 503,
      delay_ms: 150,
      times: 1,
      sdk: "mixpanel",
    });
    const jsResent = encodeMixpanelWire("js", "resent_probe", "ev-resent-overlap");
    const order: string[] = [];
    const t0 = Date.now();
    const firstPromise = send(
      rec.url,
      "POST",
      "/track/?ip=1",
      jsResent.headers,
      jsResent.body,
    ).then((r) => {
      order.push("first");
      return { r, elapsed: Date.now() - t0 };
    });
    await new Promise((r) => setTimeout(r, 30));
    const secondPromise = send(
      rec.url,
      "POST",
      "/track/?ip=1",
      jsResent.headers,
      jsResent.body,
    ).then((r) => {
      order.push("second");
      return { r, elapsed: Date.now() - t0 };
    });
    const [firstOut, secondOut] = await Promise.all([firstPromise, secondPromise]);
    await control(rec.url, "/stop", {});

    const resentDir = join(sessions, "selftest-h19", "03-mixpanel-resent");
    const resentLines = readFileSync(join(resentDir, "requests.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as RecordedRequest);
    const plannedReq = resentLines.find((r) => r.answered_by === "plan");
    const stubReq = resentLines.find((r) => r.answered_by === "stub");
    check(
      "delay_ms holds the first request so an overlapping resend finishes first with 200 and keeps attempt 1 (503) vs attempt 2 (200)",
      order.join(",") === "second,first" &&
        firstOut.r.status === 503 &&
        firstOut.elapsed >= 120 &&
        secondOut.r.status === 200 &&
        secondOut.r.body === "1" &&
        plannedReq?.attempt === 1 &&
        stubReq?.attempt === 2 &&
        (plannedReq?.t_ms ?? Number.POSITIVE_INFINITY) <= (stubReq?.t_ms ?? -1) &&
        plannedReq?.plan?.delay_ms === 150 &&
        (plannedReq?.latency_ms ?? 0) >= 120 &&
        stubReq?.event_ids[0] === "ev-resent-overlap" &&
        plannedReq?.event_ids[0] === "ev-resent-overlap",
      `order=${order.join(",")} first=${firstOut.r.status}/${firstOut.elapsed}ms second=${secondOut.r.status}/${secondOut.r.body} plannedAttempt=${String(plannedReq?.attempt)} stubAttempt=${String(stubReq?.attempt)}`,
    );

    // Boundary check for MAX_DELAY_MS across control API, CLI, and scenario loader.
    const maxDelayOk = await send(
      rec.url,
      "POST",
      "/_rec/fail",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ status: 503, delay_ms: MAX_DELAY_MS, times: 1 })),
    );
    await control(rec.url, "/recover", {});
    const overflowDelay = await send(
      rec.url,
      "POST",
      "/_rec/fail",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ status: 503, delay_ms: MAX_DELAY_MS + 1, times: 1 })),
    );
    const badDelay = await send(
      rec.url,
      "POST",
      "/_rec/fail",
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ status: 503, delay_ms: -5, times: 1 })),
    );
    const ctlPath = join(KIT_DIR, "recorder", "ctl.ts");
    const ctlMaxOk = await runCtl(
      ctlPath,
      ["fail", "503", "1", "--delay-ms", String(MAX_DELAY_MS)],
      rec.url,
    );
    await control(rec.url, "/recover", {});
    const ctlOverflow = await runCtl(
      ctlPath,
      ["fail", "503", "1", "--delay-ms", String(MAX_DELAY_MS + 1)],
      rec.url,
    );
    const rawScenarios = JSON.parse(readFileSync(SCENARIOS_PATH, "utf8")) as {
      scenarios: { id: string; retry?: { delay_ms?: number } }[];
    };
    const scenAtMax = join(tmp, "scenarios-max-delay.json");
    const scenOverMax = join(tmp, "scenarios-over-delay.json");
    const withDelay = (d: number) => ({
      ...rawScenarios,
      scenarios: rawScenarios.scenarios.map((s) =>
        s.id === "mixpanel-resent" && s.retry ? { ...s, retry: { ...s.retry, delay_ms: d } } : s,
      ),
    });
    writeFileSync(scenAtMax, JSON.stringify(withDelay(MAX_DELAY_MS)));
    writeFileSync(scenOverMax, JSON.stringify(withDelay(MAX_DELAY_MS + 1)));
    let scenMaxAccepted = false;
    try {
      loadScenarios(scenAtMax);
      scenMaxAccepted = true;
    } catch {
      scenMaxAccepted = false;
    }
    let scenOverflowRejected = false;
    try {
      loadScenarios(scenOverMax);
    } catch {
      scenOverflowRejected = true;
    }
    check(
      "MAX_DELAY_MS (2147483647) accepted and 2147483648 / negative rejected across control API, CLI, and scenarios",
      isValidDelayMs(MAX_DELAY_MS) &&
        !isValidDelayMs(MAX_DELAY_MS + 1) &&
        maxDelayOk.status === 200 &&
        overflowDelay.status === 400 &&
        badDelay.status === 400 &&
        ctlMaxOk.status === 0 &&
        ctlOverflow.status !== 0 &&
        scenMaxAccepted &&
        scenOverflowRejected,
      `api=${maxDelayOk.status}/${overflowDelay.status}/${badDelay.status} ctl=${ctlMaxOk.status}/${ctlOverflow.status} scen=${scenMaxAccepted}/${scenOverflowRejected}`,
    );

    // Scenario switch during active delay keeps the delayed exchange in its originating run.
    await control(rec.url, "/start", { scenario: "mixpanel-resent" });
    await control(rec.url, "/fail", { status: 503, delay_ms: 140, times: 1, sdk: "mixpanel" });
    const switchWire = encodeMixpanelWire("ios", "switch_probe", "ev-switch-origin");
    const delayedSwitch = send(
      rec.url,
      "POST",
      "/track/?ip=1",
      switchWire.headers,
      switchWire.body,
    );
    await new Promise((r) => setTimeout(r, 30));
    await control(rec.url, "/start", { scenario: "mixpanel-verbose" });
    const switchReply = await delayedSwitch;
    await control(rec.url, "/stop", {});
    const originReqs = readFileSync(
      join(sessions, "selftest-h19", "04-mixpanel-resent", "requests.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as RecordedRequest);
    const nextRunReqPath = join(sessions, "selftest-h19", "05-mixpanel-verbose", "requests.jsonl");
    check(
      "switching scenarios mid-delay keeps the delayed exchange in its originating run with non-negative t_ms",
      switchReply.status === 503 &&
        originReqs.length === 1 &&
        originReqs[0]?.scenario === "mixpanel-resent" &&
        originReqs[0]?.attempt === 1 &&
        (originReqs[0]?.t_ms ?? -1) >= 0 &&
        !existsSync(nextRunReqPath),
      `status=${switchReply.status} origin=${originReqs.length} t_ms=${String(originReqs[0]?.t_ms)} nextExists=${existsSync(nextRunReqPath)}`,
    );
  } finally {
    await rec.close();
  }

  // Close & abort lifecycle: aborting or closing mid-delay cancels timers and writes nothing post-close.
  const closeSessions = join(tmp, "sessions-close-h19");
  const closeRec = await startRecorder(
    {
      ...defaultOptions(),
      port: 0,
      host: "127.0.0.1",
      session: "selftest-close-h19",
      sessionsDir: closeSessions,
      upstream: "stub",
      failClosedKeys: true,
      adb: false,
    },
    () => {},
  );
  await control(closeRec.url, "/start", { scenario: "mixpanel-resent" });
  await control(closeRec.url, "/fail", { status: 503, delay_ms: 200, times: 1, sdk: "mixpanel" });
  const abortWire = encodeMixpanelWire("js", "abort_close_probe", "ev-abort-close");
  const abortReq = httpRequest(new URL("/track/?ip=1", closeRec.url), {
    method: "POST",
    headers: { ...abortWire.headers, "content-length": String(abortWire.body.length) },
  });
  abortReq.on("error", () => {});
  abortReq.write(abortWire.body);
  abortReq.end();
  await new Promise((r) => setTimeout(r, 30));
  abortReq.destroy();
  const closeStart = Date.now();
  await closeRec.close();
  const closeElapsed = Date.now() - closeStart;
  await new Promise((r) => setTimeout(r, 260));
  const unscopedDir = join(closeSessions, "selftest-close-h19", "00-unscoped");
  const closeRunReqs = join(
    closeSessions,
    "selftest-close-h19",
    "01-mixpanel-resent",
    "requests.jsonl",
  );
  check(
    "abort/close during delay cancels timer promptly and writes no post-close files or 00-unscoped dir",
    closeElapsed < 150 && !existsSync(unscopedDir) && !existsSync(closeRunReqs),
    `closeMs=${closeElapsed} unscoped=${existsSync(unscopedDir)} runReqs=${existsSync(closeRunReqs)}`,
  );
}
