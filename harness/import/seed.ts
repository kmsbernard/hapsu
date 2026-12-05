import { runPostHogSeedCommand } from "./seed-posthog.ts";

/** Protocol-neutral CLI dispatcher for `pnpm harness seed <service>` (§9.2). */
export async function runSeedCommand(args: readonly string[]): Promise<number> {
  return runPostHogSeedCommand(args);
}
