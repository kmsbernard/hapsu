/**
 * Call facts from a run timeline. No device.
 *
 * The Mixpanel check regenerates `baseline-mixpanel.calls.json` from the scenario steps the
 * committed recordings executed and compares the bytes. Segment and PostHog expectations are
 * the facts the same mapping produces; those recordings are a later Mac run.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Call } from "../../../../harness/core/index.ts";
import { callsForScenarioRun, type TimelineLike } from "../postprocess/calls.ts";
import { runPostprocess } from "../postprocess/postprocess.ts";
import type { RecordedRequest } from "../recorder/recorder.ts";
import { KIT_DIR, loadScenarios, REPO_DIR, type Scenario } from "../recorder/scenarios.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

const COMMITTED = [
  "fixtures/mixpanel/rn-ios/4.1.0/recorded-ios/baseline-mixpanel.calls.json",
  "fixtures/mixpanel/rn-android/4.1.0/recorded-android/baseline-mixpanel.calls.json",
  "fixtures/mixpanel/rn-js/4.1.0/recorded-js/baseline-mixpanel.calls.json",
] as const;

function scenarioById(id: string): Scenario {
  const scenario = loadScenarios().scenarios.find((item) => item.id === id);
  if (scenario === undefined) throw new Error(`missing scenario ${id}`);
  return scenario;
}

function completeTimeline(scenario: Scenario, mode: "legacy" | "modern"): TimelineLike[] {
  const steps = scenario.steps.map((step, index): TimelineLike => {
    const entry: TimelineLike = { type: "step", index, do: step.do ?? null };
    if (mode === "legacy") return entry;
    return {
      ...entry,
      args: step.args ?? {},
      ...(step.marker !== undefined ? { marker: step.marker } : {}),
    };
  });
  return [{ type: "start" }, ...steps, { type: "stop" }];
}

function producedText(scenario: Scenario, mode: "legacy" | "modern", protocol: string): string {
  const produced = callsForScenarioRun(scenario, completeTimeline(scenario, mode), {
    requireComplete: true,
    stepsTotal: scenario.steps.length,
  });
  const item = produced.find((row) => row.protocol === protocol);
  if (item === undefined) throw new Error(`${scenario.id} produced no ${protocol} calls`);
  return item.text;
}

function render(calls: readonly Call[]): string {
  return `${JSON.stringify({ calls }, null, 2)}\n`;
}

function diffAt(actual: string, expected: string): string {
  const limit = Math.min(actual.length, expected.length);
  for (let index = 0; index < limit; index += 1) {
    if (actual.charCodeAt(index) === expected.charCodeAt(index)) continue;
    return `at ${index}: ${JSON.stringify(actual.slice(index, index + 48))} vs ${JSON.stringify(expected.slice(index, index + 48))}`;
  }
  return `length ${actual.length} vs ${expected.length}`;
}

function markers(calls: readonly Call[]): string[] {
  return calls.flatMap((call) => (call.marker === undefined ? [] : [call.marker]));
}

function writeRun(
  session: string,
  id: string,
  scenario: Scenario,
  mode: "legacy" | "modern",
  request: RecordedRequest,
  devices: unknown[],
): void {
  const dir = join(session, id);
  mkdirSync(dir, { recursive: true });
  const timeline = completeTimeline(scenario, mode)
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  writeFileSync(
    join(dir, "run.json"),
    `${JSON.stringify(
      {
        scenario: scenario.id,
        steps_total: scenario.steps.length,
        upstream: "worker",
        devices,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(dir, "timeline.jsonl"), `${timeline}\n`);
  writeFileSync(join(dir, "requests.jsonl"), `${JSON.stringify(request)}\n`);
}

function recorded(sdk: string, scenario: string, body: string): RecordedRequest {
  return {
    v: 1,
    seq: 1,
    run: `01-${scenario}`,
    scenario,
    received_at: "2026-12-08T00:00:00.000Z",
    t_ms: 1,
    latency_ms: 1,
    remote: "loopback",
    platform: "ios",
    platform_source: "device",
    sdk,
    route_kind: "ingest",
    method: "POST",
    path: sdk === "mixpanel" ? "/track/" : "/v1/b",
    query: "",
    headers: {},
    key_rewrite: { replaced: 0, locations: [] },
    gzip: false,
    wire_bytes: body.length,
    body_bytes: body.length,
    body_text: body,
    raw_body_base64: null,
    events: 0,
    event_ids: [],
    event_names: [],
    probe_ids: [],
    attempt: 1,
    answered_by: "stub",
    plan: null,
    status: 200,
    response_headers: {},
    response_body: "",
    worker: null,
  };
}

const SEGMENT_BASELINE: readonly Call[] = [
  { kind: "track", marker: "baseline-segment#1", name: "Order Completed" },
  { kind: "flush" },
  { kind: "screen", marker: "baseline-segment#2" },
  { kind: "flush" },
  { kind: "identify", marker: "baseline-segment#3", user: "rn-seg-user-1", edge: true },
  { kind: "flush" },
  { kind: "track", marker: "baseline-segment#4", name: "After Identify" },
  { kind: "flush" },
  { kind: "group", marker: "baseline-segment#5", groupId: "org-9" },
  { kind: "flush" },
  { kind: "alias", user: "rn-seg-user-1-alias", edge: true },
  { kind: "flush" },
  { kind: "reset" },
  { kind: "track", marker: "baseline-segment#6", name: "After Reset" },
  { kind: "flush" },
];

const POSTHOG_BASELINE: readonly Call[] = [
  { kind: "track", marker: "baseline-posthog#1", name: "order_completed" },
  { kind: "flush" },
  { kind: "screen", marker: "baseline-posthog#2" },
  { kind: "flush" },
  { kind: "identify", marker: "baseline-posthog#3", user: "rn-ph-user-1", edge: true },
  { kind: "flush" },
  { kind: "track", marker: "baseline-posthog#4", name: "plan_changed" },
  { kind: "flush" },
  { kind: "set_person", marker: "baseline-posthog#5" },
  { kind: "flush" },
  { kind: "group", marker: "baseline-posthog#6", groupType: "company", groupId: "acme" },
  { kind: "flush" },
  { kind: "alias", user: "rn-ph-user-1-alias", edge: true },
  { kind: "flush" },
  { kind: "track", marker: "baseline-posthog#7", name: "with_super_property" },
  { kind: "flush" },
  { kind: "reset" },
  { kind: "track", marker: "baseline-posthog#8", name: "after_reset" },
  { kind: "flush" },
];

export function callsChecks(check: Check): void {
  console.log("call facts");
  const mixpanel = scenarioById("baseline-mixpanel");
  const committed = readFileSync(join(REPO_DIR, COMMITTED[0]), "utf8");
  const legacy = producedText(mixpanel, "legacy", "mixpanel");
  const modern = producedText(mixpanel, "modern", "mixpanel");
  for (const rel of COMMITTED) {
    const bytes = readFileSync(join(REPO_DIR, rel), "utf8");
    check(
      `regenerated calls match ${rel}`,
      legacy === bytes && modern === bytes,
      diffAt(legacy, bytes),
    );
  }
  check("the three committed Mixpanel call files are the same bytes", committed === legacy);

  const segment = scenarioById("baseline-segment");
  const segmentText = producedText(segment, "modern", "segment");
  check(
    "Segment baseline calls carry each marker, name, user and edge",
    segmentText === render(SEGMENT_BASELINE),
    diffAt(segmentText, render(SEGMENT_BASELINE)),
  );
  const posthogText = producedText(scenarioById("baseline-posthog"), "modern", "posthog");
  check(
    "PostHog baseline calls map capture to track and omit register",
    posthogText === render(POSTHOG_BASELINE) && !posthogText.includes("register"),
    diffAt(posthogText, render(POSTHOG_BASELINE)),
  );

  const journey = callsForScenarioRun(
    scenarioById("identity-journey"),
    completeTimeline(scenarioById("identity-journey"), "modern"),
    { requireComplete: true, stepsTotal: scenarioById("identity-journey").steps.length },
  );
  const segmentCalls = journey.find((item) => item.protocol === "segment")?.calls ?? [];
  const posthogCalls = journey.find((item) => item.protocol === "posthog")?.calls ?? [];
  check(
    "identity-journey splits Segment and PostHog calls and shares both.track",
    journey.map((item) => item.protocol).join() === "segment,posthog" &&
      markers(segmentCalls).join() ===
        [
          "identity-journey#2",
          "identity-journey#3",
          "identity-journey#5",
          "identity-journey#6",
          "identity-journey#8",
          "identity-journey#10",
          "identity-journey#11",
          "identity-journey#12",
          "identity-journey#13",
        ].join() &&
      markers(posthogCalls).join() ===
        [
          "identity-journey#1",
          "identity-journey#3",
          "identity-journey#4",
          "identity-journey#6",
          "identity-journey#7",
          "identity-journey#8",
          "identity-journey#9",
          "identity-journey#11",
          "identity-journey#12",
          "identity-journey#13",
        ].join(),
  );
  const identified = (calls: readonly Call[], marker: string) =>
    calls.find((call) => call.marker === marker);
  check(
    "identity calls name the user and ask for an edge",
    identified(segmentCalls, "identity-journey#5")?.user === "rn-user-A" &&
      identified(segmentCalls, "identity-journey#5")?.edge === true &&
      identified(segmentCalls, "identity-journey#10")?.user === "rn-user-B" &&
      identified(posthogCalls, "identity-journey#4")?.user === "rn-user-A" &&
      identified(posthogCalls, "identity-journey#9")?.user === "rn-user-B" &&
      identified(posthogCalls, "identity-journey#9")?.edge === true,
  );

  const partial = callsForScenarioRun(segment, [{ type: "start" }], {
    requireComplete: false,
    stepsTotal: segment.steps.length,
  });
  check("an unfinished run writes no calls", partial.length === 0);
  let rejected = "";
  try {
    callsForScenarioRun(segment, [{ type: "start" }], {
      requireComplete: true,
      stepsTotal: segment.steps.length,
    });
  } catch (error) {
    rejected = (error as Error).message;
  }
  check("a calls export refuses an unfinished run", rejected.includes("incomplete"));

  const mismatched: Scenario = {
    ...mixpanel,
    id: "marker-mismatch",
    steps: [
      {
        do: "mp.track",
        ko: "track",
        marker: "other",
        args: { event: "order_completed", properties: { hapsu_step: "mp-rn#1" } },
      },
    ],
  };
  let mismatch = "";
  try {
    callsForScenarioRun(mismatched, completeTimeline(mismatched, "modern"), {
      requireComplete: true,
      stepsTotal: 1,
    });
  } catch (error) {
    mismatch = (error as Error).message;
  }
  check(
    "a step marker that disagrees with hapsu_step is rejected",
    mismatch.includes("does not match"),
  );

  const root = mkdtempSync(join(tmpdir(), "hapsu-rn-calls-"));
  try {
    const session = join(root, "session");
    const segmentDir = join(session, "01-baseline-segment");
    const mixpanelDir = join(session, "02-baseline-mixpanel");
    mkdirSync(session, { recursive: true });
    writeFileSync(
      join(session, "session.json"),
      `${JSON.stringify({ started_at: "2026-12-08T00:00:00.000Z", session: "calls-unit" })}\n`,
    );
    writeRun(
      session,
      "01-baseline-segment",
      segment,
      "modern",
      recorded("segment", "baseline-segment", '{"batch":[]}'),
      [],
    );
    writeRun(
      session,
      "02-baseline-mixpanel",
      mixpanel,
      "legacy",
      recorded("mixpanel", "baseline-mixpanel", '[{"event":"order_completed"}]'),
      [{ platform: "ios", sdk_versions: { "mixpanel-react-native": "4.1.0" } }],
    );
    const summary = runPostprocess({
      session,
      fixturesOut: join(root, "fixtures"),
      resultsOut: join(root, "results"),
      force: false,
      responsesTs: join(REPO_DIR, "apps", "ingest", "src", "shell", "responses.ts"),
      fixturesRoot: join(REPO_DIR, "fixtures"),
    });
    const segmentFile = join(
      root,
      "fixtures",
      "segment",
      "rn-ios",
      "2.24.2",
      "recorded-ios",
      "baseline-segment.calls.json",
    );
    const mixpanelFile = join(
      root,
      "fixtures",
      "mixpanel",
      "rn-ios",
      "4.1.0",
      "recorded-ios",
      "baseline-mixpanel.calls.json",
    );
    check(
      "postprocess writes one calls file per protocol",
      summary.calls.length === 2 &&
        readFileSync(segmentFile, "utf8") === render(SEGMENT_BASELINE) &&
        readFileSync(mixpanelFile, "utf8") === committed,
      summary.calls.join(", "),
    );

    const cli = spawnSync(
      "python3",
      [join(REPO_DIR, "harness/protocols/mixpanel/rn-results.py"), "calls", mixpanelDir],
      { encoding: "utf8" },
    );
    check(
      "rn-results.py calls prints the generic generator for any complete run",
      cli.status === 0 && cli.stdout === committed,
      cli.stderr || `status ${cli.status}`,
    );
    const segmentCli = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(KIT_DIR, "postprocess/calls.ts"), segmentDir],
      { encoding: "utf8" },
    );
    check(
      "the calls CLI accepts a Segment run",
      segmentCli.status === 0 && segmentCli.stdout === render(SEGMENT_BASELINE),
      segmentCli.stderr || `status ${cli.status}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
