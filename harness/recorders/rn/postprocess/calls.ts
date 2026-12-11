/**
 * One `*.calls.json` per scenario and protocol, from the run timeline and `hapsu_step`.
 *
 * `Call` is the call-fact record checked by `harness/core/call-facts.ts`. This file only
 * reads that type. Mixpanel, Segment and PostHog share this mapping. `rn-results.py` prints
 * it; it no longer has its own baseline-mixpanel mapping.
 *
 * A run is complete when the timeline's step entries are indices `0 .. steps_total-1` in
 * order and the last entry is `stop`. An incomplete run produces no calls file. A timeline
 * that omits `args` (recordings from before the recorder snapshotted arguments) uses the
 * current scenario steps when the `do` sequence still matches.
 *
 * Field order matches the committed Mixpanel call files: `kind`, then `marker`, then the
 * other fields. `name` is set for `track` only. Screen calls are matched by marker.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Call } from "../../../../harness/core/index.ts";
import { loadScenarios, type Scenario, type Step } from "../recorder/scenarios.ts";

export interface TimelineLike {
  readonly type: string;
  readonly index?: unknown;
  readonly do?: unknown;
  readonly args?: unknown;
  readonly marker?: unknown;
}

export interface ScenarioCalls {
  readonly protocol: string;
  readonly calls: readonly Call[];
  readonly text: string;
}

const PROTOCOL_ORDER = ["segment", "posthog", "mixpanel"] as const;

/** Actions that do not become a call. Register/logging emit nothing. Probe and traffic emit many events. */
const SKIPPED_ACTIONS = new Set([
  "ph.register",
  "mp.set_logging",
  "probe",
  "traffic.start",
  "traffic.stop",
]);

interface ResolvedStep {
  readonly index: number;
  readonly action: string | null;
  readonly args: Record<string, unknown>;
  readonly marker?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function actionOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function required(args: Record<string, unknown>, key: string, action: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${action} is missing ${key}`);
  }
  return value;
}

function nestedMarker(args: Record<string, unknown>): string | undefined {
  let found: string | undefined;
  for (const key of ["properties", "traits", "set"] as const) {
    const bag = args[key];
    if (!isRecord(bag) || typeof bag.hapsu_step !== "string") continue;
    if (found !== undefined && found !== bag.hapsu_step) {
      throw new Error(`hapsu_step in ${key} does not match ${found}`);
    }
    found = bag.hapsu_step;
  }
  return found;
}

function oneMarker(index: number, values: readonly (string | undefined)[]): string | undefined {
  let found: string | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    if (found !== undefined && found !== value) {
      throw new Error(`step ${index} marker ${found} does not match ${value}`);
    }
    found = value;
  }
  return found;
}

/** Kind, then marker, then the other fields. Absent fields are omitted so the JSON matches. */
function build(parts: {
  kind: Call["kind"];
  marker?: string | undefined;
  name?: string | undefined;
  user?: string | undefined;
  edge?: true | undefined;
  previousId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  groupType?: string | undefined;
  groupId?: string | undefined;
}): Call {
  return {
    kind: parts.kind,
    ...(parts.marker !== undefined ? { marker: parts.marker } : {}),
    ...(parts.name !== undefined ? { name: parts.name } : {}),
    ...(parts.user !== undefined ? { user: parts.user } : {}),
    ...(parts.edge === true ? { edge: true } : {}),
    ...(parts.previousId !== undefined ? { previousId: parts.previousId } : {}),
    ...(parts.properties !== undefined ? { properties: parts.properties } : {}),
    ...(parts.groupType !== undefined ? { groupType: parts.groupType } : {}),
    ...(parts.groupId !== undefined ? { groupId: parts.groupId } : {}),
  };
}

function callFromAction(
  action: string,
  args: Record<string, unknown>,
  marker: string | undefined,
  currentPostHogUser: string | undefined,
): Call {
  switch (action) {
    case "seg.track":
    case "ph.capture":
    case "mp.track":
    case "both.track":
      return build({ kind: "track", marker, name: required(args, "event", action) });
    case "seg.screen":
    case "ph.screen":
    case "mp.screen":
      return build({ kind: "screen", marker });
    case "seg.identify":
      return build({
        kind: "identify",
        marker,
        user: required(args, "userId", action),
        edge: true,
      });
    case "ph.identify":
    case "mp.identify":
      return build({
        kind: "identify",
        marker,
        user: required(args, "distinctId", action),
        edge: true,
      });
    case "seg.group":
      return build({ kind: "group", marker, groupId: required(args, "groupId", action) });
    case "ph.group":
      return build({
        kind: "group",
        marker,
        groupType: required(args, "groupType", action),
        groupId: required(args, "groupKey", action),
      });
    case "mp.group":
      return build({
        kind: "group",
        marker,
        groupType: required(args, "groupKey", action),
        groupId: required(args, "groupId", action),
      });
    case "mp.set_profile":
      return build({ kind: "set_profile", marker });
    case "ph.set_person":
      return build({ kind: "set_person", marker });
    case "seg.alias":
      return build({ kind: "alias", user: required(args, "newUserId", action), edge: true });
    case "ph.alias": {
      // PostHog `$create_alias` emits `distinct_id` = the active identified user (and
      // `identity_edges.to_id` = that user, `from_id` = `args.alias`).
      const alias = required(args, "alias", action);
      return build({ kind: "alias", user: currentPostHogUser ?? alias, edge: true });
    }
    case "mp.alias": {
      const distinctId = required(args, "distinctId", action);
      return build({
        kind: "alias",
        user: distinctId,
        previousId: distinctId,
        properties: { alias: required(args, "alias", action) },
      });
    }
    case "seg.reset":
    case "ph.reset":
    case "mp.reset":
    case "both.reset":
      return build({ kind: "reset" });
    case "seg.flush":
    case "ph.flush":
    case "mp.flush":
    case "both.flush":
      return build({ kind: "flush" });
    default:
      throw new Error(`no call-fact mapping for action ${action}`);
  }
}

function protocolsFor(action: string, scenarioSdks: readonly string[]): readonly string[] {
  if (action.startsWith("seg.")) return ["segment"];
  if (action.startsWith("ph.")) return ["posthog"];
  if (action.startsWith("mp.")) return ["mixpanel"];
  if (action.startsWith("both.")) {
    return scenarioSdks.filter(
      (sdk) => sdk === "segment" || sdk === "posthog" || sdk === "mixpanel",
    );
  }
  throw new Error(`no call-fact mapping for action ${action}`);
}

function scenarioMarker(step: Step | undefined, action: string | null): string | undefined {
  if (step === undefined || step.do !== action || step.marker === undefined) return undefined;
  return step.marker;
}

function resolveModern(scenario: Scenario, entry: TimelineLike): ResolvedStep {
  const index = typeof entry.index === "number" ? entry.index : -1;
  const scenarioStep = index >= 0 ? scenario.steps[index] : undefined;
  const action = actionOf(entry.do) ?? scenarioStep?.do ?? null;
  if (!isRecord(entry.args)) throw new Error(`step ${index} args must be an object`);
  const marker = oneMarker(index, [
    typeof entry.marker === "string" ? entry.marker : undefined,
    scenarioMarker(scenarioStep, action),
    nestedMarker(entry.args),
  ]);
  return {
    index,
    action,
    args: entry.args,
    ...(marker !== undefined ? { marker } : {}),
  };
}

function resolveSteps(scenario: Scenario, timeline: readonly TimelineLike[]): ResolvedStep[] {
  const executed = timeline.filter((entry) => entry.type === "step");
  const legacy = executed.some((entry) => !Object.hasOwn(entry, "args"));
  if (!legacy) return executed.map((entry) => resolveModern(scenario, entry));
  const expected = scenario.steps.map((step) => step.do ?? null);
  const actual = executed.map((entry) => actionOf(entry.do));
  const same =
    expected.length === actual.length && expected.every((action, i) => action === actual[i]);
  if (!same) {
    throw new Error(
      `timeline steps do not match scenario ${scenario.id}; use the scenario revision the run was recorded with`,
    );
  }
  return scenario.steps.map((step, index) => {
    const args = step.args ?? {};
    const marker = oneMarker(index, [step.marker, nestedMarker(args)]);
    return {
      index,
      action: step.do ?? null,
      args,
      ...(marker !== undefined ? { marker } : {}),
    };
  });
}

function callsForProtocol(
  steps: readonly ResolvedStep[],
  protocol: string,
  scenarioSdks: readonly string[],
): Call[] {
  const calls: Call[] = [];
  let currentPostHogUser: string | undefined;
  for (const step of steps) {
    if (step.action === null || SKIPPED_ACTIONS.has(step.action)) continue;
    if (!protocolsFor(step.action, scenarioSdks).includes(protocol)) continue;
    const call = callFromAction(step.action, step.args, step.marker, currentPostHogUser);
    calls.push(call);
    if (step.action === "ph.identify") {
      currentPostHogUser = call.user;
    } else if (step.action === "ph.reset" || step.action === "both.reset") {
      currentPostHogUser = undefined;
    }
  }
  return calls;
}

export function renderCallsFile(calls: readonly Call[]): string {
  return `${JSON.stringify({ calls }, null, 2)}\n`;
}

/** One protocol prints `{ "calls": [...] }`. Several print `{ "protocols": { ... } }`. */
export function renderRunCalls(produced: readonly ScenarioCalls[]): string {
  const only = produced.length === 1 ? produced[0] : undefined;
  if (only !== undefined) return only.text;
  const protocols: Record<string, { calls: readonly Call[] }> = {};
  for (const item of produced) protocols[item.protocol] = { calls: item.calls };
  return `${JSON.stringify({ protocols }, null, 2)}\n`;
}

export function isCompleteRun(timeline: readonly TimelineLike[], stepsTotal: number): boolean {
  if (!Number.isInteger(stepsTotal) || stepsTotal < 0) return false;
  const executed = timeline.filter((entry) => entry.type === "step");
  if (executed.length !== stepsTotal) return false;
  for (let index = 0; index < stepsTotal; index += 1) {
    const entry = executed[index];
    if (entry === undefined || entry.index !== index) return false;
  }
  return timeline.at(-1)?.type === "stop";
}

export function callsForScenarioRun(
  scenario: Scenario,
  timeline: readonly TimelineLike[],
  options: { requireComplete: boolean; stepsTotal: number },
): ScenarioCalls[] {
  if (!isCompleteRun(timeline, options.stepsTotal)) {
    if (options.requireComplete) {
      throw new Error(
        `incomplete run ${scenario.id}: expected steps 0..${options.stepsTotal - 1} and a final stop`,
      );
    }
    return [];
  }
  const steps = resolveSteps(scenario, timeline);
  const found = new Set<string>();
  for (const step of steps) {
    if (step.action === null || SKIPPED_ACTIONS.has(step.action)) continue;
    for (const protocol of protocolsFor(step.action, scenario.sdks)) found.add(protocol);
  }
  const produced: ScenarioCalls[] = [];
  for (const protocol of PROTOCOL_ORDER) {
    if (!found.has(protocol)) continue;
    const calls = callsForProtocol(steps, protocol, scenario.sdks);
    if (calls.length === 0) continue;
    produced.push({ protocol, calls, text: renderCallsFile(calls) });
  }
  if (options.requireComplete && produced.length === 0) {
    throw new Error(`scenario ${scenario.id} produced no calls`);
  }
  return produced;
}

function readJsonl(path: string): TimelineLike[] {
  const text = readFileSync(path, "utf8");
  const out: TimelineLike[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const value: unknown = JSON.parse(line);
    if (!isRecord(value) || typeof value.type !== "string") {
      throw new Error(`${path}: each timeline line must be an object with type`);
    }
    out.push({
      type: value.type,
      ...("index" in value ? { index: value.index } : {}),
      ...("do" in value ? { do: value.do } : {}),
      ...("args" in value ? { args: value.args } : {}),
      ...("marker" in value ? { marker: value.marker } : {}),
    });
  }
  return out;
}

function main(): void {
  const runDir = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
  if (runDir === undefined) {
    console.error("usage: calls.ts <run-dir>");
    process.exit(1);
  }
  const meta = JSON.parse(readFileSync(resolve(runDir, "run.json"), "utf8")) as {
    scenario?: unknown;
    steps_total?: unknown;
  };
  const scenarioId = typeof meta.scenario === "string" ? meta.scenario : "";
  const scenario = loadScenarios().scenarios.find((item) => item.id === scenarioId);
  if (scenario === undefined) {
    console.error(`calls: unknown scenario ${scenarioId}`);
    process.exit(1);
  }
  const stepsTotal =
    typeof meta.steps_total === "number" ? meta.steps_total : scenario.steps.length;
  const produced = callsForScenarioRun(scenario, readJsonl(resolve(runDir, "timeline.jsonl")), {
    requireComplete: true,
    stepsTotal,
  });
  process.stdout.write(renderRunCalls(produced));
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(`calls: ${(error as Error).message}`);
    process.exit(1);
  }
}
