/**
 * Static check for `hapsu_step` markers. No device.
 *
 * Wired into `selftest.ts`. A Segment or PostHog step that emits one event must name a unique
 * `marker`, and `actions.ts` must copy that marker onto the object the SDK sends. Alias,
 * register, flush, reset, probe, and traffic are not in that set: alias calls cannot carry a
 * property, register does not emit, and probe/traffic emit many events from one step.
 *
 * A marker already stored in a Mixpanel step's properties must be passed through by that action.
 * This does not prove the marker arrives on the Segment or PostHog wire.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KIT_DIR, loadScenarios, type Step } from "../recorder/scenarios.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

/** Bag `marked(args, …)` must use. Matches where each SDK accepts a caller property. */
const MARKED_BAG: Record<string, "properties" | "traits" | "set"> = {
  "seg.track": "properties",
  "seg.screen": "properties",
  "seg.identify": "traits",
  "seg.group": "traits",
  "ph.capture": "properties",
  "ph.screen": "properties",
  "ph.identify": "properties",
  "ph.set_person": "set",
  "ph.group": "properties",
  "both.track": "properties",
};

/** Mixpanel actions that forward `args.properties`, where `hapsu_step` already lives. */
const MIXPANEL_PROPERTIES = new Set(["mp.track", "mp.screen", "mp.set_profile", "mp.group"]);

function caseBody(source: string, id: string): string {
  const needle = `case "${id}":`;
  const start = source.indexOf(needle);
  if (start < 0) return "";
  const rest = source.slice(start + needle.length);
  const next = rest.search(/\n {4}case |\n {2}\}/);
  return next < 0 ? rest : rest.slice(0, next);
}

function nestedMarkers(
  args: Record<string, unknown> | undefined,
): { bag: string; value: string }[] {
  if (args === undefined) return [];
  const found: { bag: string; value: string }[] = [];
  for (const bag of ["properties", "traits", "set"] as const) {
    const value = args[bag];
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    if (!("hapsu_step" in value)) continue;
    const marker = (value as Record<string, unknown>).hapsu_step;
    found.push({ bag, value: typeof marker === "string" ? marker : `(${typeof marker})` });
  }
  return found;
}

function scenarioUsesSegmentOrPostHog(sdks: readonly string[]): boolean {
  return sdks.includes("segment") || sdks.includes("posthog");
}

export function markerChecks(check: Check): void {
  console.log("hapsu_step markers");
  const file = loadScenarios();
  const actionsPath = join(KIT_DIR, "app", "src", "actions.ts");
  const driverPath = join(KIT_DIR, "app", "src", "h3-driver.ts");
  const appPath = join(KIT_DIR, "app", "App.tsx");
  const actions = readFileSync(actionsPath, "utf8");
  const driver = readFileSync(driverPath, "utf8");
  const app = readFileSync(appPath, "utf8");
  const driveH3Start = driver.indexOf("export async function driveH3");
  const driveH3 = driver.slice(driveH3Start, driver.indexOf("export async function driveScenario"));

  const owners = new Map<string, string>();
  const claim = (value: string, where: string): string | null => {
    const prev = owners.get(value);
    if (prev !== undefined && prev !== where) return `${value} on ${prev} and ${where}`;
    owners.set(value, where);
    return null;
  };

  const problems: string[] = [];
  let eventSteps = 0;
  let markedSteps = 0;

  for (const scenario of file.scenarios) {
    const inScope = scenarioUsesSegmentOrPostHog(scenario.sdks);
    scenario.steps.forEach((step, index) => {
      const where = `${scenario.id} step ${index + 1} (${step.do ?? step.manual ?? "wait"})`;
      const action = step.do;
      const bag = action !== undefined ? MARKED_BAG[action] : undefined;
      if (inScope && bag !== undefined) {
        eventSteps += 1;
        if (typeof step.marker !== "string" || step.marker.length === 0) {
          problems.push(`${where} emits one event and has no marker`);
        } else {
          markedSteps += 1;
          const dup = claim(step.marker, where);
          if (dup !== null) problems.push(dup);
          if (!/^[a-z0-9-]+#\d+$/.test(step.marker)) {
            problems.push(`${where} marker ${step.marker} is not <scenario>#<n>`);
          }
        }
      } else if (inScope && step.marker !== undefined) {
        problems.push(`${where} has marker ${step.marker} but does not emit one markable event`);
      } else if (!inScope && step.marker !== undefined) {
        const dup = claim(step.marker, where);
        if (dup !== null) problems.push(dup);
      }

      for (const nested of nestedMarkers(step.args)) {
        if (inScope && bag === undefined) {
          problems.push(`${where} nests hapsu_step but does not emit one markable event`);
        }
        const dup = claim(nested.value, where);
        if (dup !== null) problems.push(dup);
        if (step.marker !== undefined && nested.value !== step.marker) {
          problems.push(`${where} marker ${step.marker} disagrees with ${nested.bag}.hapsu_step`);
        }
        const forwarded = action !== undefined && forwards(actions, action, nested.bag);
        if (!forwarded) problems.push(`${where} does not pass ${nested.bag} to the SDK`);
      }

      if (typeof argsTopMarker(step) === "string") {
        problems.push(`${where} puts hapsu_step on args instead of marker or a property bag`);
      }
    });
  }

  check(
    "every Segment and PostHog event step has a unique marker",
    problems.length === 0 && eventSteps > 0 && markedSteps === eventSteps,
    problems.join("; ") || `${markedSteps} markers`,
  );

  const emitted: string[] = [];
  for (const [id, bag] of Object.entries(MARKED_BAG)) {
    const body = caseBody(actions, id);
    if (!body.includes(`marked(args, "${bag}")`)) {
      emitted.push(`${id} does not call marked(args, "${bag}")`);
    }
  }
  for (const id of MIXPANEL_PROPERTIES) {
    const body = caseBody(actions, id);
    if (!body.includes('obj(args, "properties")') && !body.includes('marked(args, "properties")')) {
      emitted.push(`${id} does not forward properties`);
    }
  }
  check(
    "every marker bag is passed to the SDK by its action",
    emitted.length === 0 && owners.size > 0,
    emitted.join("; ") || `${owners.size} marker values`,
  );

  const h3Branch = app.slice(app.indexOf("EXPO_PUBLIC_HAPSU_DRIVE_H3"));
  check(
    "EXPO_PUBLIC_HAPSU_DRIVE_H3 still calls driveH3 only",
    h3Branch.startsWith('EXPO_PUBLIC_HAPSU_DRIVE_H3 === "1"') &&
      h3Branch.includes("await driveH3(") &&
      h3Branch.indexOf("await driveH3(") < h3Branch.indexOf('EXPO_PUBLIC_HAPSU_DRIVE === "1"') &&
      h3Branch.includes("await driveScenario(") &&
      driveH3.includes('step.do?.startsWith("mp.")') &&
      !driveH3.includes("actionArgs") &&
      !driveH3.includes("driveScenario"),
  );
  check(
    "the unattended driver and the buttons pass step.marker into runAction",
    app.includes("actionArgs(nextStep)") && driver.includes("actionArgs(step)"),
  );
}

function argsTopMarker(step: Step): unknown {
  return step.args?.hapsu_step;
}

function forwards(actions: string, id: string, bag: string): boolean {
  const body = caseBody(actions, id);
  return body.includes(`marked(args, "${bag}")`) || body.includes(`obj(args, "${bag}")`);
}
