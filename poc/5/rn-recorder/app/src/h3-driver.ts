// Drives the same recorder actions as the buttons in a dedicated simulator bundle.
import { isActionId, runAction } from "./actions";
import type { RecorderClient, Scenario } from "./recorder";
import type { Sdks } from "./sdks";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
