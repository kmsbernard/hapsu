/**
 * When the weekly cleanup acts on a queued request. The schedule is the one hapsu-cleanup
 * declares in apps/cleanup/wrangler.jsonc ("37 18 * * SUN", UTC); keep the two in step.
 */

/** Cron of the weekly hapsu-cleanup run (UTC). */
export const WEEKLY_CRON = "37 18 * * SUN";
const RUN_DAY = 0; // Sunday
const RUN_HOUR = 18;
const RUN_MINUTE = 37;

/** Partitions are rewritten once their day ended this long before the run (job: CLOSED_AFTER). */
export const CLOSED_AFTER_HOURS = 48;

/** The first weekly run strictly after `now`. */
export function nextWeeklyRun(now: Date): Date {
  const run = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RUN_HOUR, RUN_MINUTE),
  );
  run.setUTCDate(run.getUTCDate() + ((RUN_DAY - run.getUTCDay() + 7) % 7));
  if (run.getTime() <= now.getTime()) run.setUTCDate(run.getUTCDate() + 7);
  return run;
}

/** Last partition day a run at `run` rewrites (the job's `eligible_through`). */
export function eligibleThrough(run: Date): string {
  const d = new Date(run.getTime() - CLOSED_AFTER_HOURS * 3_600_000);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function isoSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}
