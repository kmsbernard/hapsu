/**
 * Self-test of the recording kit; no device, no emulator, no Cloudflare account.
 *
 *   node --experimental-strip-types harness/recorders/rn/selftest/selftest.ts
 *
 * Starts the recorder in front of the local hapsu-ingest Worker, replays the recorded React
 * Native fixtures through it with non-fake keys in every place a key can be, plays the
 * resend patterns the SDK sources describe against scripted statuses (Segment 2.24.x: 4xx
 * dropped on the first attempt, 429/5xx retried with Retry-After/backoff until recovery;
 * PostHog: 4 attempts then drop, 413 halving; a dropped connection), switches
 * scenarios through the control API, then runs the post-processor into a temporary folder and
 * checks the fixtures and results it writes. Finally the generated fixtures are sent to the
 * Worker again and must be accepted, so they drop into the replay tests. Exit code 0 = pass.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { mixpanelManifest } from "../../../protocols/mixpanel/index.ts";
import {
  isSegmentLegacyVersion,
  loadExpectedResponsesTable,
  runPostprocess,
} from "../postprocess/postprocess.ts";
import {
  AttemptCounter,
  classifyPath,
  FAKE_KEYS,
  type PlanStep,
  rewriteKeys,
  takeStep,
} from "../recorder/lib.ts";
import { defaultOptions, type RecordedRequest, startRecorder } from "../recorder/recorder.ts";
import { KIT_DIR, loadScenarios, REPO_DIR } from "../recorder/scenarios.ts";
import { callsChecks } from "./calls.test.ts";
import { markerChecks } from "./markers.test.ts";
import { mixpanelH19Checks } from "./mixpanel.test.ts";

const REAL_SEGMENT = "SEGMENT_REAL_WRITE_KEY_9f8e7d";
const REAL_POSTHOG = "phc_REALREALREALREALREALREALREALREALREAL42";

function fakeKey(protocol: string): string {
  const key = FAKE_KEYS[protocol];
  if (key === undefined) throw new Error(`no fake key for ${protocol}`);
  return key;
}

const keepTemp = process.argv.includes("--keep");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

type Json = Record<string, unknown>;
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Json;

// ---------------------------------------------------------------------------------------------
// HTTP helpers. node:http so a destroyed socket shows up as an error, like on a device.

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

const control = async (base: string, path: string, input?: unknown) => {
  const r = await send(
    base,
    input === undefined ? "GET" : "POST",
    `/_rec${path}`,
    { "content-type": "application/json" },
    input === undefined ? undefined : Buffer.from(JSON.stringify(input)),
  );
  if (r.status !== 200) throw new Error(`control ${path}: ${r.status} ${r.body}`);
  return JSON.parse(r.body) as Json;
};

// ---------------------------------------------------------------------------------------------
// Inputs: the committed recorded fixtures with real-looking keys put back in.

// Existing recorded Format 2 fixtures (the constructed ones were replaced in #94).
const SEG_DIR = join(REPO_DIR, "fixtures", "segment", "rn-legacy", "2.20.5", "recorded-ios");
const PH_DIR = join(REPO_DIR, "fixtures", "posthog", "rn-ios", "4.87.3", "recorded-ios");

function segmentBatch(): Json {
  const f = readJson(join(SEG_DIR, "baseline-segment-2.json"));
  const req = f.request as Json;
  return { ...(JSON.parse(String(req.body_text)) as Json), writeKey: REAL_SEGMENT };
}

function posthogFixtures(): { name: string; f: Json }[] {
  return readdirSync(PH_DIR)
    .filter((n) => n.endsWith(".json") && !n.endsWith(".rows.json") && !n.endsWith(".calls.json"))
    .sort()
    .map((name) => ({ name, f: readJson(join(PH_DIR, name)) }));
}

function withRealPosthogKey(text: string): string {
  return text.split(fakeKey("posthog")).join(REAL_POSTHOG);
}

function segEvent(id: string, name: string, os: string): Json {
  return {
    type: "track",
    event: name,
    properties: { probe_id: id },
    messageId: id,
    timestamp: new Date().toISOString(),
    anonymousId: "selftest-anon",
    context: {
      library: { name: "analytics-react-native", version: "2.24.2" },
      os: { name: os, version: "18.1" },
    },
    integrations: {},
  };
}

function phEvent(id: string, name: string): Json {
  return {
    event: name,
    distinct_id: "selftest-anon",
    uuid: id,
    timestamp: new Date().toISOString(),
    properties: {
      $lib: "posthog-react-native",
      $lib_version: "4.87.3",
      $os_name: "iOS",
      $os_version: "18.1",
      probe_id: id,
    },
  };
}

const segBody = (events: Json[]) =>
  Buffer.from(
    JSON.stringify({ batch: events, sentAt: new Date().toISOString(), writeKey: REAL_SEGMENT }),
  );
const phBody = (events: Json[]) =>
  Buffer.from(
    JSON.stringify({ api_key: REAL_POSTHOG, batch: events, sent_at: new Date().toISOString() }),
  );
const SEG_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "user-agent": "HapsuRNRecorder/1 CFNetwork/3826 Darwin/24.1.0",
};
const PH_HEADERS = {
  "content-type": "application/json",
  "user-agent": "posthog-react-native/4.87.3",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------

function unitChecks(): void {
  console.log("lib");
  const basic = `Basic ${Buffer.from(`${REAL_SEGMENT}:`).toString("base64")}`;
  const rw2 = rewriteKeys({
    method: "POST",
    path: "/v1/b",
    query: "",
    headers: { authorization: basic, "content-encoding": "gzip" },
    wire: gzipSync(
      Buffer.from(JSON.stringify({ writeKey: REAL_SEGMENT, batch: [{ note: REAL_SEGMENT }] })),
    ),
  });
  const decoded = gunzipSync(rw2.wire).toString("utf8");
  check(
    "rewriteKeys replaces body, nested value and Basic auth",
    !decoded.includes(REAL_SEGMENT) && decoded.includes(fakeKey("segment")),
  );
  check(
    "rewriteKeys rewrites Basic auth to the fake key",
    rw2.headers.authorization ===
      `Basic ${Buffer.from(`${FAKE_KEYS.segment}:`).toString("base64")}`,
  );
  check("rewriteKeys re-gzips a rewritten gzip body", rw2.gzip && rw2.wireRewritten);
  const rw3 = rewriteKeys({
    method: "GET",
    path: `/array/${REAL_POSTHOG}/config`,
    query: `token=${REAL_POSTHOG}`,
    headers: {},
    wire: Buffer.alloc(0),
  });
  check(
    "rewriteKeys replaces path and query keys",
    rw3.path === `/array/${FAKE_KEYS.posthog}/config` && rw3.query === `token=${FAKE_KEYS.posthog}`,
  );
  const fake = rewriteKeys({
    method: "POST",
    path: "/v1/b",
    query: "",
    headers: {},
    wire: Buffer.from(JSON.stringify({ writeKey: FAKE_KEYS.segment })),
  });
  check(
    "rewriteKeys keeps fake keys untouched",
    fake.keys.replacedCount === 0 && !fake.wireRewritten,
  );
  check(
    "classifyPath",
    classifyPath("POST", "/v1/b").sdk === "segment" &&
      classifyPath("POST", "/batch/").kind === "ingest" &&
      classifyPath("GET", "/array/x/config").kind === "aux" &&
      classifyPath("POST", "/track").sdk === "mixpanel" &&
      classifyPath("POST", "/engage").sdk === "mixpanel" &&
      classifyPath("POST", "/unregistered-path").sdk === null,
  );
  const plan: PlanStep[] = [{ status: 503, times: 2, sdk: "segment", routes: "ingest" }];
  const a = takeStep(plan, "posthog", "ingest");
  const b = takeStep(plan, "segment", "aux");
  const c = takeStep(plan, "segment", "ingest");
  const d = takeStep(plan, "segment", "ingest");
  const e = takeStep(plan, "segment", "ingest");
  check(
    "takeStep matches SDK and route, counts down, then forwards",
    a === null &&
      b === null &&
      c?.status === 503 &&
      d?.status === 503 &&
      e === null &&
      plan.length === 0,
  );
  const counter = new AttemptCounter();
  const n1 = counter.next("segment", "POST", "/v1/b", ["x", "y"]);
  const n2 = counter.next("segment", "POST", "/v1/b", ["x", "y", "z"]);
  const n3 = counter.next("posthog", "POST", "/batch/", ["x"]);
  check(
    "AttemptCounter counts resends per SDK, also merged with new events",
    n1 === 1 && n2 === 2 && n3 === 1,
  );
}

function dataChecks(): void {
  console.log("scenario data and app");
  const file = loadScenarios();
  const actions = readFileSync(join(KIT_DIR, "app", "src", "actions.ts"), "utf8");
  const ids = new Set([...actions.matchAll(/^\s+"([a-z]+(?:\.[a-z_]+)?)",$/gm)].map((m) => m[1]));
  const used = new Set(
    file.scenarios.flatMap((s) => s.steps.map((st) => st.do).filter((x): x is string => !!x)),
  );
  const missing = [...used].filter((u) => !ids.has(u));
  check(
    "every `do` action in scenarios.json exists in app/src/actions.ts",
    missing.length === 0,
    missing.join(", "),
  );
  const checklistPath = join(KIT_DIR, "CHECKLIST.md");
  const checklist = existsSync(checklistPath) ? readFileSync(checklistPath, "utf8") : "";
  const absent = file.scenarios.filter((s) => !checklist.includes(`\`${s.id}\``)).map((s) => s.id);
  check("every scenario has a section in CHECKLIST.md", absent.length === 0, absent.join(", "));
  const pkg = readJson(join(KIT_DIR, "app", "package.json"));
  const deps = pkg.dependencies as Record<string, string>;
  const config = readFileSync(join(KIT_DIR, "app", "src", "config.ts"), "utf8");
  for (const sdk of ["segment", "posthog"] as const) {
    const info = file.sdks[sdk];
    if (info === undefined) throw new Error(`scenarios.json has no sdk ${sdk}`);
    const pinned = deps[info.package];
    check(
      `${info.package} pinned to ${info.version} in app/package.json`,
      pinned === info.version,
      pinned ?? "",
    );
  }
  check(
    `mixpanel-react-native pinned to 4.1.1 in app/package.json`,
    deps["mixpanel-react-native"] === "4.1.1",
    deps["mixpanel-react-native"],
  );
  check(
    "app/src/config.ts resolves SDK_VERSIONS dynamically from ../package.json (no hard-coded 4.87.3)",
    config.includes('from "../package.json"') &&
      config.includes("resolveSdkVersions") &&
      !config.includes("4.87.3"),
  );
  const v1PkgPath = join(KIT_DIR, "app", "variants", "posthog-v1", "package.json");
  const v1LockPath = join(KIT_DIR, "app", "variants", "posthog-v1", "package-lock.json");
  check(
    "posthog-v1 RN sample-app build config exists",
    existsSync(v1PkgPath) && existsSync(v1LockPath),
  );
  if (existsSync(v1PkgPath) && existsSync(v1LockPath)) {
    const v1Pkg = readJson(v1PkgPath);
    const v1Deps = v1Pkg.dependencies as Record<string, string>;
    const v1Exact = Object.entries(v1Deps).filter(([, v]) => !/^\d+\.\d+\.\d+$/.test(v));
    check(
      "posthog-v1 app variant pins exact dependencies with posthog-react-native 5.5.1",
      v1Exact.length === 0 && v1Deps["posthog-react-native"] === "5.5.1",
      v1Deps["posthog-react-native"],
    );
    const v1Lock = readJson(v1LockPath) as { packages?: Record<string, { version?: string }> };
    check(
      "posthog-v1 package-lock resolves posthog-react-native 5.5.1 and @posthog/core 1.74.1",
      v1Lock.packages?.["node_modules/posthog-react-native"]?.version === "5.5.1" &&
        v1Lock.packages?.["node_modules/@posthog/core"]?.version === "1.74.1",
      `${v1Lock.packages?.["node_modules/posthog-react-native"]?.version ?? "?"} / ${v1Lock.packages?.["node_modules/@posthog/core"]?.version ?? "?"}`,
    );
  }
  const legacyPkgPath = join(KIT_DIR, "app", "variants", "segment-legacy", "package.json");
  const legacyLockPath = join(KIT_DIR, "app", "variants", "segment-legacy", "package-lock.json");
  check(
    "segment-legacy RN sample-app build config exists",
    existsSync(legacyPkgPath) && existsSync(legacyLockPath),
  );
  if (existsSync(legacyPkgPath) && existsSync(legacyLockPath)) {
    const appDeps = readJson(join(KIT_DIR, "app", "package.json")).dependencies as Record<
      string,
      string
    >;
    const legacyDeps = readJson(legacyPkgPath).dependencies as Record<string, string>;
    const changed = Object.keys({ ...appDeps, ...legacyDeps })
      .filter((name) => appDeps[name] !== legacyDeps[name])
      .sort();
    check(
      "segment-legacy app variant differs from the app only in @segment/analytics-react-native 2.20.5",
      changed.join() === "@segment/analytics-react-native" &&
        legacyDeps["@segment/analytics-react-native"] === "2.20.5",
      changed.join(),
    );
    const legacyLock = readJson(legacyLockPath) as {
      packages?: Record<string, { version?: string }>;
    };
    check(
      "segment-legacy package-lock resolves @segment/analytics-react-native 2.20.5",
      legacyLock.packages?.["node_modules/@segment/analytics-react-native"]?.version === "2.20.5",
      legacyLock.packages?.["node_modules/@segment/analytics-react-native"]?.version ?? "?",
    );
  }
  const responsesTs = join(REPO_DIR, "apps", "ingest", "src", "shell", "responses.ts");
  const phSdkMeta = file.sdks.posthog;
  const segSdkMeta = file.sdks.segment;
  if (phSdkMeta && segSdkMeta) {
    const ph524 = loadExpectedResponsesTable(responsesTs, "posthog", phSdkMeta, "5.2.4");
    check(
      "loadExpectedResponsesTable allows empty fallback for pending posthog-react-native 5.2.4",
      Object.keys(ph524).length === 0,
    );
    const throwsFor = (fn: () => unknown): boolean => {
      try {
        fn();
        return false;
      } catch {
        return true;
      }
    };
    check(
      "loadExpectedResponsesTable fails closed on missing responses.ts even for PostHog 5.2.4",
      throwsFor(() =>
        loadExpectedResponsesTable(
          join(KIT_DIR, "does-not-exist.ts"),
          "posthog",
          phSdkMeta,
          "5.2.4",
        ),
      ),
    );
    check(
      "loadExpectedResponsesTable fails closed on mismatched legacy PostHog 4.x version",
      throwsFor(() => loadExpectedResponsesTable(responsesTs, "posthog", phSdkMeta, "4.99.0")),
    );
    check(
      "loadExpectedResponsesTable fails closed on mismatched Segment RN version",
      throwsFor(() => loadExpectedResponsesTable(responsesTs, "segment", segSdkMeta, "9.9.9")),
    );
    check(
      "loadExpectedResponsesTable allows empty fallback for the pinned legacy Segment RN 2.20.5",
      Object.keys(loadExpectedResponsesTable(responsesTs, "segment", segSdkMeta, "2.20.5"))
        .length === 0,
    );
    check(
      "Segment RN 2.20.x maps to the rn-legacy sender; 2.24.x and other SDKs do not",
      isSegmentLegacyVersion("segment", "2.20.5") &&
        !isSegmentLegacyVersion("segment", "2.24.2") &&
        !isSegmentLegacyVersion("posthog", "2.20.5"),
    );
    const badTmp = mkdtempSync(join(tmpdir(), "hapsu-bad-responses-"));
    try {
      const badFile = join(badTmp, "responses.ts");
      writeFileSync(badFile, "/*\n * | Status | Wrong | Wrong | Wrong |\n */\n");
      check(
        "loadExpectedResponsesTable fails closed on corrupted responses.ts header even for PostHog 5.2.4",
        throwsFor(() => loadExpectedResponsesTable(badFile, "posthog", phSdkMeta, "5.2.4")),
      );
    } finally {
      rmSync(badTmp, { recursive: true, force: true });
    }
  }
  const exact = Object.entries(deps).filter(([, v]) => !/^\d+\.\d+\.\d+$/.test(v));
  check(
    "every app dependency is an exact version",
    exact.length === 0,
    exact.map(([k, v]) => `${k}@${v}`).join(", "),
  );
  const lockPath = join(KIT_DIR, "app", "package-lock.json");
  if (existsSync(lockPath)) {
    const lock = readJson(lockPath) as { packages?: Record<string, { version?: string }> };
    const core = lock.packages?.["node_modules/@posthog/core"]?.version;
    check("package-lock pins @posthog/core 1.69.9", core === "1.69.9", core);
  }
  markerChecks(check);
}

async function liveChecks(tmp: string): Promise<void> {
  console.log("recorder (local hapsu-ingest Worker)");
  const sessions = join(tmp, "sessions");
  const recorder = await startRecorder(
    {
      ...defaultOptions(),
      port: 0,
      host: "127.0.0.1",
      session: "selftest",
      sessionsDir: sessions,
      adb: false,
    },
    () => {},
  );
  const base = recorder.url;
  try {
    // Before any scenario: lands in 00-unscoped.
    const settings = await send(base, "GET", `/v1/projects/${REAL_SEGMENT}/settings`, {});
    check(
      "settings call before any scenario is forwarded (200)",
      settings.status === 200,
      settings.body,
    );
    await control(base, "/device", {
      event: "app_start",
      device: {
        platform: "ios",
        os_version: "18.1",
        model: "iPhone 16",
        manufacturer: "Apple",
        is_device: false,
        app_version: "1.0.0",
        app_build: "1",
        react_native: "0.88.1",
      },
    });

    // Baseline: recorded fixtures, real keys.
    await control(base, "/start", { scenario: "baseline-segment" });
    const s1 = await send(
      base,
      "POST",
      "/v1/b",
      SEG_HEADERS,
      Buffer.from(JSON.stringify(segmentBatch())),
    );
    check(
      "Segment RN iOS batch accepted by the Worker through the recorder",
      s1.status === 200,
      s1.body,
    );
    await control(base, "/start", { scenario: "baseline-posthog" });
    let phOk = 0;
    let phTotal = 0;
    for (const { name, f } of posthogFixtures()) {
      const req = f.request as Json;
      const text = req.body_text === null ? null : withRealPosthogKey(String(req.body_text));
      const gz = name.startsWith("baseline-posthog-5");
      const body = text === null ? undefined : gz ? gzipSync(Buffer.from(text)) : Buffer.from(text);
      const headers: Record<string, string> = { ...(req.headers as Record<string, string>) };
      if (gz) headers["content-encoding"] = "gzip";
      const path = String(req.path).split(fakeKey("posthog")).join(REAL_POSTHOG);
      const r = await send(
        base,
        String(req.method),
        `${path}${req.query ? `?${req.query}` : ""}`,
        headers,
        body,
      );
      phTotal += 1;
      if (r.status === 200) phOk += 1;
    }
    check(
      "every recorded PostHog RN iOS request accepted through the recorder",
      phOk === phTotal && phTotal > 0,
      `${phOk}/${phTotal}`,
    );

    // Identity journey with phases from steps.
    await control(base, "/start", { scenario: "identity-journey" });
    const journey = readJson(join(PH_DIR, "identity-journey-6.json"));
    const journeyReq = journey.request as Json;
    await control(base, "/step", { index: 16 });
    const j = await send(
      base,
      "POST",
      "/batch/",
      PH_HEADERS,
      Buffer.from(withRealPosthogKey(String(journeyReq.body_text))),
    );
    check("identity-journey request recorded under its scenario", j.status === 200);
    const status = await control(base, "/status");
    check("status reports the phase set by a step", (status.run as Json).phase === "after-restart");

    // err-401: both Segment 2.24.x (default4xxBehavior: 'drop') and PostHog drop on 1st attempt.
    await control(base, "/start", { scenario: "err-401" });
    await control(base, "/step", { index: 0 });
    await control(base, "/step", { index: 1 });
    const seg401 = await send(
      base,
      "POST",
      "/v1/b",
      SEG_HEADERS,
      segBody([segEvent("p401-1", "hapsu_probe", "iOS")]),
    );
    const ph401 = await send(
      base,
      "POST",
      "/batch/",
      PH_HEADERS,
      phBody([phEvent("ph-p401-1", "hapsu_probe")]),
    );
    await control(base, "/step", { index: 3 }); // restart (neither SDK resends)
    await control(base, "/device", {
      event: "app_start",
      device: { platform: "ios", os_version: "18.1" },
    });
    await control(base, "/step", { index: 5 }); // recover
    check(
      "err-401: both SDKs answered 401 once and drop without resending",
      seg401.status === 401 && ph401.status === 401,
      `${seg401.status} ${ph401.status}`,
    );

    // err-503: Segment 2.24.x retries with exponential backoff (up to 100 retries / 12 h) and
    // delivers after recovery within this window; PostHog makes 4 attempts and drops.
    await control(base, "/start", { scenario: "err-503" });
    await control(base, "/step", { index: 0 }); // proxy: fail (503, both SDKs, until recovered)
    await control(base, "/step", { index: 1 });
    const probes = ["p503-1", "p503-2", "p503-3"];
    const segProbe = segBody(probes.map((id) => segEvent(id, "hapsu_probe", "iOS")));
    const phProbe = phBody(probes.map((id) => phEvent(`ph-${id}`, "hapsu_probe")));
    const seg503: number[] = [];
    const ph503: number[] = [];
    for (let i = 0; i < 4; i++) {
      ph503.push((await send(base, "POST", "/batch/", PH_HEADERS, phProbe)).status);
      await sleep(30);
    }
    for (let i = 0; i < 2; i++) {
      seg503.push((await send(base, "POST", "/v1/b", SEG_HEADERS, segProbe)).status);
      await sleep(60);
    }
    const aux = await send(base, "GET", `/array/${REAL_POSTHOG}/config`, PH_HEADERS);
    check(
      "scripted 503 applies to event uploads only; side calls still forwarded",
      aux.status === 200,
    );
    await control(base, "/step", { index: 3 }); // manual: kill and relaunch
    await control(base, "/device", {
      event: "app_start",
      device: { platform: "ios", os_version: "18.1" },
    });
    seg503.push((await send(base, "POST", "/v1/b", SEG_HEADERS, segProbe)).status);
    await sleep(60);
    await control(base, "/step", { index: 5 }); // proxy: recover
    const segRecovered = await send(base, "POST", "/v1/b", SEG_HEADERS, segProbe);
    check(
      "Segment probe answered 503 three times, then 200 after recovery",
      seg503.join() === "503,503,503" && segRecovered.status === 200,
      `${seg503} ${segRecovered.status}`,
    );
    check(
      "PostHog probe answered 503 four times",
      ph503.join() === "503,503,503,503",
      ph503.join(),
    );

    // err-413: PostHog halves the batch, Segment resends.
    await control(base, "/start", { scenario: "err-413" });
    await control(base, "/step", { index: 0 });
    const ids413 = Array.from({ length: 8 }, (_, i) => `ph413-${i + 1}`);
    for (const n of [8, 4, 2, 1])
      await send(
        base,
        "POST",
        "/batch/",
        PH_HEADERS,
        phBody(ids413.slice(0, n).map((id) => phEvent(id, "hapsu_probe"))),
      );
    await control(base, "/step", { index: 5 });

    // err-network: the recorder closes the connection without an answer.
    await control(base, "/start", { scenario: "err-network" });
    await control(base, "/step", { index: 0 });
    const dropped = await send(
      base,
      "POST",
      "/batch/",
      PH_HEADERS,
      phBody([phEvent("net-1", "hapsu_probe")]),
    );
    check(
      "drop plan closes the connection without an answer",
      dropped.status === 0 && dropped.error !== undefined,
      dropped.error,
    );
    await control(base, "/step", { index: 5 });
    const afterDrop = await send(
      base,
      "POST",
      "/batch/",
      PH_HEADERS,
      phBody([phEvent("net-1", "hapsu_probe")]),
    );
    check("after recovery the same batch is forwarded", afterDrop.status === 200);

    // Ad-hoc control: answer 429 with Retry-After to the next two Segment uploads only.
    await control(base, "/start", { scenario: "err-429-retry-after" });
    await control(base, "/fail", { status: 429, times: 2, retry_after: 10, sdk: "segment" });
    const r1 = await send(
      base,
      "POST",
      "/v1/b",
      SEG_HEADERS,
      segBody([segEvent("ra-1", "hapsu_probe", "iOS")]),
    );
    const r2 = await send(
      base,
      "POST",
      "/v1/b",
      SEG_HEADERS,
      segBody([segEvent("ra-1", "hapsu_probe", "iOS")]),
    );
    const r3 = await send(
      base,
      "POST",
      "/v1/b",
      SEG_HEADERS,
      segBody([segEvent("ra-1", "hapsu_probe", "iOS")]),
    );
    check(
      "`fail 429 2 --retry-after 10 --sdk segment` answers two 429 with Retry-After, then forwards",
      r1.status === 429 &&
        r1.headers["retry-after"] === "10" &&
        r2.status === 429 &&
        r3.status === 200,
      `${r1.status} ${r1.headers["retry-after"]} ${r2.status} ${r3.status}`,
    );
    const body429 = JSON.parse(r1.body) as Json;
    check("scripted error body has the Worker's shape", body429.error === "rate_limited");
    await control(base, "/stop", {});

    // Session files.
    const runDirs = readdirSync(join(sessions, "selftest"))
      .filter((n) => statSync(join(sessions, "selftest", n)).isDirectory())
      .sort();
    check(
      "one folder per scenario run, plus unscoped",
      [
        "00-unscoped",
        "01-baseline-segment",
        "02-baseline-posthog",
        "03-identity-journey",
        "04-err-401",
        "05-err-503",
        "06-err-413",
        "07-err-network",
        "08-err-429-retry-after",
      ].every((d) => runDirs.includes(d)),
      runDirs.join(", "),
    );
    const lines = (dir: string) =>
      readFileSync(join(sessions, "selftest", dir, "requests.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as RecordedRequest);
    const unscoped = lines("00-unscoped");
    check(
      "the pre-scenario settings call is in 00-unscoped",
      unscoped.length === 1 && unscoped[0]?.path === `/v1/projects/${FAKE_KEYS.segment}/settings`,
    );
    const e503 = lines("05-err-503");
    const segAttempts = e503.filter((r) => r.sdk === "segment").map((r) => r.attempt);
    check(
      "attempt numbers count the resends of one batch",
      segAttempts.join() === "1,2,3,4",
      segAttempts.join(),
    );
    const first = e503.find((r) => r.sdk === "segment") as RecordedRequest;
    check(
      "request record has timing, sizes, body, platform, key report",
      typeof first.t_ms === "number" &&
        first.wire_bytes > 0 &&
        first.body_text !== null &&
        first.platform === "ios" &&
        first.key_rewrite.replaced === 1,
    );
    const delivered = e503.find((r) => r.sdk === "segment" && r.status === 200);
    check(
      "Worker rows are attached to forwarded requests",
      (delivered?.worker?.rows.length ?? 0) === 3,
      String(delivered?.worker?.rows.length),
    );
    const all = readdirSync(join(sessions, "selftest"), { recursive: true })
      .map(String)
      .filter((p) => p.endsWith(".jsonl") || p.endsWith(".json"))
      .map((p) => readFileSync(join(sessions, "selftest", p), "utf8"))
      .join("\n");
    check(
      "no real key anywhere in the session files",
      !all.includes(REAL_SEGMENT) && !all.includes(REAL_POSTHOG),
    );
    const gzRecord = lines("02-baseline-posthog").find((r) => r.gzip);
    check(
      "gzip request keeps raw bytes (re-gzipped with the fake key)",
      gzRecord?.raw_body_base64 !== null &&
        gzRecord !== undefined &&
        gunzipSync(Buffer.from(gzRecord.raw_body_base64 as string, "base64")).toString("utf8") ===
          gzRecord.body_text,
    );

    // Post-processing.
    console.log("postprocess");
    const fixturesOut = join(tmp, "fixtures");
    const resultsOut = join(tmp, "results");
    const opts = {
      session: join(sessions, "selftest"),
      fixturesOut,
      resultsOut,
      force: false,
      responsesTs: join(REPO_DIR, "apps", "ingest", "src", "shell", "responses.ts"),
      fixturesRoot: join(REPO_DIR, "fixtures"),
    };
    const summary = runPostprocess(opts);
    const segDir = join(fixturesOut, "segment", "rn-ios", "2.24.2", "recorded-ios");
    // Output folders and results follow the manifest sender pin, not the synthetic payload's version.
    const phPin = loadScenarios().sdks.posthog?.version ?? "?";
    const phDir = join(fixturesOut, "posthog", "rn-ios", phPin, "recorded-ios");
    check(
      "fixture folders recorded-ios written for both SDKs",
      existsSync(segDir) && existsSync(phDir),
    );
    const readme = existsSync(join(segDir, "README.md"))
      ? readFileSync(join(segDir, "README.md"), "utf8")
      : "";
    check(
      "fixture README names device, OS version, SDK version and date",
      /iPhone 16/.test(readme) &&
        /18\.1/.test(readme) &&
        /2\.24\.2/.test(readme) &&
        /\d{4}-\d{2}-\d{2}/.test(readme),
    );
    const segFix = readJson(join(segDir, "baseline-segment-1.json"));
    const segReq = segFix.request as Json;
    check(
      "Segment fixture has Format 2 layout (format: 2, method, path, headers, received_at, fake writeKey)",
      segFix.format === 2 &&
        segReq.method === "POST" &&
        segReq.path === "/v1/b" &&
        typeof segFix.received_at === "string" &&
        (JSON.parse(String(segReq.body_text)) as Json).writeKey === FAKE_KEYS.segment &&
        !("host" in (segReq.headers as Json)),
    );
    const phFiles = readdirSync(phDir).filter((n) => n.endsWith(".json"));
    const phGz = phFiles
      .map((n) => readJson(join(phDir, n)))
      .find((f) => ((f.request as Json).headers as Json)?.["content-encoding"] === "gzip");
    const phGzReq = phGz?.request as Json | undefined;
    check(
      "PostHog fixture has Format 2 gzip body_base64 matching body_text",
      phGz !== undefined &&
        phGz.format === 2 &&
        gunzipSync(Buffer.from(String(phGzReq?.body_base64), "base64")).toString("utf8") ===
          phGzReq?.body_text,
    );
    check(
      "retry scenarios produce no fixtures",
      !readdirSync(segDir).some((n) => n.startsWith("err-")),
    );
    let refused = false;
    try {
      runPostprocess(opts);
    } catch {
      refused = true;
    }
    check("existing recorded-<platform> folder is not overwritten without --force", refused);
    runPostprocess({ ...opts, force: true });

    const segRes = readJson(join(resultsOut, "segment-analytics-react-native-2.24.2-ios.json"));
    const phRes = readJson(join(resultsOut, `posthog-react-native-${phPin}-ios.json`));
    check(
      "results written per SDK and platform (json + md)",
      summary.results.length === 4 &&
        existsSync(join(resultsOut, `posthog-react-native-${phPin}-ios.md`)),
    );
    const seg401Row = (segRes.retry_table as Json)["401"] as Json;
    const seg401Obs = seg401Row.observed as Json;
    check(
      "Segment 2.24.2 401: dropped on first attempt, did not survive restart, matches the pinned responses.ts row",
      seg401Obs.attempts === 1 &&
        seg401Obs.outcome === "dropped_first_attempt" &&
        seg401Obs.survived_restart === false &&
        seg401Row.verdict === "match",
      JSON.stringify(seg401Row),
    );
    const seg503Row = (segRes.retry_table as Json)["503"] as Json;
    const segObs = seg503Row.observed as Json;
    check(
      "Segment 503: 3 failing attempts, survived restart, delivered once after recovery",
      segObs.attempts === 3 &&
        segObs.survived_restart === true &&
        segObs.outcome === "kept_until_recovery" &&
        segObs.duplicate_deliveries === 0 &&
        segObs.rows_delivered === 3,
      JSON.stringify(segObs),
    );
    check(
      "Segment 503 matches the responses.ts row (kept until recovery)",
      seg503Row.verdict === "match",
      String(seg503Row.verdict),
    );
    const ph503Row = (phRes.retry_table as Json)["503"] as Json;
    const phObs = ph503Row.observed as Json;
    check(
      "PostHog 503: 4 attempts then dropped, matches '3 retries'",
      phObs.attempts === 4 &&
        phObs.outcome === "retried_then_dropped" &&
        ph503Row.verdict === "match",
      JSON.stringify(ph503Row),
    );
    const ph413 = ((phRes.retry_table as Json)["413"] as Json).observed as Json;
    check(
      "PostHog 413: halving batch sizes recorded",
      JSON.stringify(ph413.batch_sizes) === "[8,4,2,1]" &&
        ph413.outcome === "batch_halved_then_dropped",
      JSON.stringify(ph413),
    );
    const net = ((phRes.retry_table as Json)["network error"] as Json) ?? {};
    check(
      "network error row is reported as not in the responses.ts table",
      net.verdict === "not_in_table",
      String(net.verdict),
    );
    const missingRow = ((segRes.retry_table as Json)["400"] as Json).verdict;
    check("scenarios not recorded are marked not_recorded", missingRow === "not_recorded");
    const identity = phRes.identity as Json | null;
    check(
      "PostHog identity answers present",
      identity !== null && typeof identity === "object" && "answers" in identity,
    );
    const promoted = phRes.promoted_columns as Json;
    const os = (promoted.columns as Json).os_name as Json;
    check(
      "promoted column fill rates computed from Worker rows and payloads",
      Number(os.eligible_rows) > 0 && Number(os.payload_eligible) > 0,
      JSON.stringify(os),
    );
    const diff = segRes.reference_diff as Json;
    check(
      "diff against the committed reference recording computed",
      diff.status === "compared",
      String(diff.status),
    );

    // The generated fixtures drop into the replay path: the Worker accepts every one again.
    console.log("generated fixtures through the Worker");
    let ok = 0;
    let total = 0;
    for (const dir of [segDir, phDir]) {
      for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
        const f = readJson(join(dir, name));
        const req = f.request as Json;
        const headers = { ...(req.headers as Record<string, string>) };
        const b64 = String(req.body_base64 ?? "");
        const wire = b64.length > 0 ? Buffer.from(b64, "base64") : undefined;
        const r = await send(
          base,
          String(req.method),
          `${req.path}${req.query ? `?${req.query}` : ""}`,
          headers,
          req.method === "GET" ? undefined : wire,
        );
        total += 1;
        if (r.status === 200) ok += 1;
      }
    }
    check(
      "every generated fixture is accepted by the Worker (200)",
      ok === total && total > 0,
      `${ok}/${total}`,
    );

    // H2b manifest-driven stub upstream + fail-closed keys + Format 2 output.
    console.log("stub upstream + fail-closed keys + format 2 (H2b)");
    const f2Out = join(tmp, "format2-out");
    const stubRec = await startRecorder(
      {
        ...defaultOptions(),
        port: 0,
        host: "127.0.0.1",
        session: "selftest-stub",
        sessionsDir: sessions,
        upstream: "stub",
        format2OutDir: f2Out,
        failClosedKeys: true,
        adb: false,
      },
      () => {},
    );
    try {
      const refusedReal = await send(
        stubRec.url,
        "POST",
        "/v1/b",
        SEG_HEADERS,
        segBody([segEvent("refused-1", "hapsu_probe", "iOS")]),
      );
      const refusedUnclassified = await send(
        stubRec.url,
        "POST",
        "/track",
        {
          ...SEG_HEADERS,
          authorization: `Basic ${Buffer.from(`${REAL_SEGMENT}:`).toString("base64")}`,
        },
        segBody([segEvent("refused-2", "hapsu_probe", "iOS")]),
      );
      const stubSessionFiles = readdirSync(join(sessions, "selftest-stub"), { recursive: true })
        .map(String)
        .filter((p) => p.endsWith(".jsonl") || p.endsWith(".json"))
        .map((p) => readFileSync(join(sessions, "selftest-stub", p), "utf8"))
        .join("\n");
      check(
        "fail-closed stub recorder refuses non-fake key on known & unclassified routes (403) and writes nothing",
        refusedReal.status === 403 &&
          refusedUnclassified.status === 403 &&
          !existsSync(f2Out) &&
          !stubSessionFiles.includes(REAL_SEGMENT),
        `known=${refusedReal.status} unclassified=${refusedUnclassified.status}`,
      );
      await control(stubRec.url, "/start", { scenario: "baseline-segment" });
      const okStub = await send(
        stubRec.url,
        "POST",
        "/v1/b",
        {
          ...SEG_HEADERS,
          cookie: "session_id=do-not-persist",
          "x-custom-secret": "strip-me",
        },
        Buffer.from(
          JSON.stringify({
            batch: [segEvent("stub-1", "hapsu_probe", "iOS")],
            sentAt: new Date().toISOString(),
            writeKey: FAKE_KEYS.segment,
          }),
        ),
      );
      const stubFixturePath = join(
        f2Out,
        "segment",
        "rn-ios",
        "2.24.2",
        "recorded-ios",
        "baseline-segment-01.json",
      );
      const stubFixture = existsSync(stubFixturePath) ? readJson(stubFixturePath) : null;
      const stubReqHeaders = ((stubFixture?.request as Json | undefined)?.headers ?? {}) as Json;
      const stubRespHeaders = ((stubFixture?.response as Json | undefined)?.headers ?? {}) as Json;
      check(
        "stub recorder answers from manifest, strips cookies/custom headers, and writes Format 2 fixture",
        okStub.status === 200 &&
          stubFixture?.format === 2 &&
          stubFixture?.upstream === "stub" &&
          (stubFixture?.response as Json)?.status === 200 &&
          !("cookie" in stubReqHeaders) &&
          !("x-custom-secret" in stubReqHeaders) &&
          typeof stubRespHeaders["content-type"] === "string",
        `status=${okStub.status} exists=${existsSync(stubFixturePath)} reqHeaders=${JSON.stringify(stubReqHeaders)}`,
      );

      // Postprocess the same stub session and verify identical allowlisting, upstream, and response headers.
      const stubPostFixtures = join(tmp, "stub-post-fixtures");
      const stubPostResults = join(tmp, "stub-post-results");
      runPostprocess({
        session: join(sessions, "selftest-stub"),
        fixturesOut: stubPostFixtures,
        resultsOut: stubPostResults,
        force: true,
        responsesTs: join(REPO_DIR, "apps", "ingest", "src", "shell", "responses.ts"),
        fixturesRoot: join(REPO_DIR, "fixtures"),
      });
      const postStubPath = join(
        stubPostFixtures,
        "segment",
        "rn-ios",
        "2.24.2",
        "recorded-ios",
        "baseline-segment-1.json",
      );
      const postStubFixture = existsSync(postStubPath) ? readJson(postStubPath) : null;
      const postReqHeaders = ((postStubFixture?.request as Json | undefined)?.headers ??
        {}) as Json;
      const postRespHeaders = ((postStubFixture?.response as Json | undefined)?.headers ??
        {}) as Json;
      check(
        "postprocess on stub session preserves upstream=stub, response.headers, and strips cookies/custom headers",
        postStubFixture?.format === 2 &&
          postStubFixture?.upstream === "stub" &&
          !("cookie" in postReqHeaders) &&
          !("x-custom-secret" in postReqHeaders) &&
          typeof postRespHeaders["content-type"] === "string",
        `exists=${existsSync(postStubPath)} upstream=${String(postStubFixture?.upstream)} reqHeaders=${JSON.stringify(postReqHeaders)} respHeaders=${JSON.stringify(postRespHeaders)}`,
      );
    } finally {
      await stubRec.close();
    }
    const jsOut = join(tmp, "format2-js-out");
    const jsRec = await startRecorder(
      {
        ...defaultOptions(),
        port: 0,
        host: "127.0.0.1",
        session: "selftest-js-sender",
        upstream: "stub",
        adb: false,
        sessionsDir: sessions,
        format2OutDir: jsOut,
        format2Protocol: "mixpanel",
        format2Sender: "rn-js",
        failClosedKeys: true,
      },
      () => {},
    );
    try {
      // Unrelated protocol (segment) is skipped by format2Protocol="mixpanel"
      await send(
        jsRec.url,
        "POST",
        "/v1/b",
        SEG_HEADERS,
        Buffer.from(
          JSON.stringify({
            batch: [segEvent("seg-ignored", "hapsu_probe", "iOS")],
            sentAt: new Date().toISOString(),
            writeKey: FAKE_KEYS.segment,
          }),
        ),
      );
      const mpToken = "FAKE_MIXPANEL_TOKEN_rn0000000001";
      const mpBody = JSON.stringify([
        { event: "js_mode_test", properties: { token: mpToken, distinct_id: "u-js" } },
      ]);
      const mpRes = await send(
        jsRec.url,
        "POST",
        "/track/",
        { "content-type": "application/json" },
        Buffer.from(mpBody),
      );
      const jsFixturePath = join(
        jsOut,
        "mixpanel",
        "rn-js",
        mixpanelManifest.senders.find((s) => s.id === "rn-js")?.version ?? "?",
        "recorded-js",
        "unscoped-01.json",
      );
      const jsFixture = existsSync(jsFixturePath) ? readJson(jsFixturePath) : null;
      check(
        "--protocol + --sender rn-js writes mixpanel/rn-js/<pinned>/recorded-js with sender.id=rn-js and skips other protocols",
        mpRes.status === 200 &&
          mpRes.body === "1" &&
          jsFixture?.format === 2 &&
          (jsFixture?.sender as Json)?.id === "rn-js" &&
          (jsFixture?.response as Json)?.body === 1 &&
          !existsSync(join(jsOut, "segment")),
        `status=${mpRes.status} body=${mpRes.body} exists=${existsSync(jsFixturePath)}`,
      );
    } finally {
      await jsRec.close();
    }
  } finally {
    await recorder.close();
  }
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), "hapsu-rn-recorder-"));
  try {
    unitChecks();
    dataChecks();
    callsChecks(check);
    await liveChecks(tmp);
    await mixpanelH19Checks(check, tmp);
  } finally {
    if (keepTemp) console.log(`kept ${tmp}`);
    else rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\nselftest: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

await main();
