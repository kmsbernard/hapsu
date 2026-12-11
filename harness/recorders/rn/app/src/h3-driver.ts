// Drives the same recorder actions as the buttons, with no taps.
// EXPO_PUBLIC_HAPSU_DRIVE_H3=1 keeps driveH3 (Mixpanel baseline and Mixpanel fault probe).
// EXPO_PUBLIC_HAPSU_DRIVE=1 runs driveScenario for whatever scenario the recorder already started.
import { AppState } from "react-native";
import { actionArgs, isActionId, runAction } from "./actions";
import type { RecorderClient, Scenario } from "./recorder";
import type { Sdks } from "./sdks";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Gap after an SDK call so a flush can leave the device before the next step. */
const STEP_GAP_MS = 600;

export async function driveH3(client: RecorderClient, sdks: Sdks, scenarios: Scenario[]) {
  const status = await client.status();
  if (status.upstream !== "stub (manifest)" || !status.run) {
    throw new Error("Start a scenario on the local stub before launching the H3 driver");
  }
  const scenario = scenarios.find((s) => s.id === status.run?.scenario);
  if (scenario?.id === "baseline-mixpanel") {
    if (status.run.step !== -1) throw new Error("Start a fresh H3 baseline before relaunch");
    for (const [index, step] of scenario.steps.entries()) {
      if (!step.do?.startsWith("mp.") || !isActionId(step.do))
        throw new Error("Unexpected H3 step");
      await client.step(index);
      await runAction(sdks, step.do, step.args ?? {}, scenario);
      await delay(600);
    }
  } else if (
    scenario?.id.startsWith("err-") &&
    status.plan.some((p) => (p.protocol ?? p.sdk) === "mixpanel")
  ) {
    await runAction(sdks, "mp.track", { event: "H3 Retry Probe" }, scenario);
    await delay(600);
    await runAction(sdks, "mp.flush", {}, scenario);
  } else {
    throw new Error("Expected baseline-mixpanel or a Mixpanel fault plan");
  }
  await client.mark("h3-driver-finished");
}

/** Resolves after the app leaves the foreground and becomes active again. */
function waitForBackgroundRoundTrip(): Promise<void> {
  return new Promise((resolve) => {
    let leftForeground = false;
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background" || next === "inactive") leftForeground = true;
      else if (leftForeground && next === "active") {
        sub.remove();
        resolve();
      }
    });
  });
}

/**
 * Runs every remaining step of the scenario already started on the recorder.
 * `do` steps call the SDK (including `seg.*` and `ph.*`). `wait_s` steps wait.
 * Proxy steps are applied by `client.step`. A `background` step waits until the host
 * has backgrounded and foregrounded the app. `kill_and_relaunch` records the step and
 * returns; the next launch continues after it.
 */
export async function driveScenario(
  client: RecorderClient,
  sdks: Sdks,
  scenarios: Scenario[],
): Promise<void> {
  const status = await client.status();
  const run = status.run;
  if (run === null) {
    throw new Error("Start a scenario on the recorder before launching the driver");
  }
  const scenario = scenarios.find((s) => s.id === run.scenario);
  if (scenario === undefined) throw new Error(`Unknown scenario ${run.scenario}`);

  let index = run.step + 1;
  while (index < scenario.steps.length) {
    const step = scenario.steps[index];
    if (step === undefined) throw new Error(`Missing step ${index}`);
    await client.step(index);
    if (step.do !== undefined) {
      if (!isActionId(step.do)) throw new Error(`unknown action ${step.do}`);
      await runAction(sdks, step.do, actionArgs(step), scenario);
      await delay(STEP_GAP_MS);
    }
    if (step.manual === "kill_and_relaunch" || step.manual === "wait") {
      await client.mark("driver-awaiting-manual", { manual: step.manual, index });
      return;
    }
    if (step.manual === "background") {
      await client.mark("driver-awaiting-manual", { manual: "background", index });
      await waitForBackgroundRoundTrip();
      await client.mark("driver-manual-done", { manual: "background", index });
    }
    if (step.wait_s !== undefined && step.wait_s > 0) await delay(step.wait_s * 1000);
    index += 1;
  }
  await client.mark("driver-finished");
}
