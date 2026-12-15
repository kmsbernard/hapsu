/** Paging of Mixpanel user profiles, and how they reach the stager (spec `6.9.mixpanel-profiles`). */

import type { ImportedEventsRow } from "@hapsu/ingest/src/adapters/posthog/stored.ts";
import {
  isProfileFetchPaced,
  type MixpanelClient,
  MixpanelExportError,
  PROFILE_REQUEST_INTERVAL_MS,
} from "./mixpanel-client.ts";
import type { StageOutcome, StageSource } from "./stage.ts";

/**
 * Most pages one container step reads (#299). Paced at one request every 61 seconds, 5 pages take
 * about 5 minutes, so each Workflow-to-container call stays short. Calls of about 26 minutes (25
 * pages) were often lost when they returned ("internal workflows error"), and retrying the same
 * long call did not help. The pacing wait runs before every paced page, also the first page of a
 * step, so more steps do not raise the request rate.
 */
export const MAX_PROFILE_PAGES_PER_STEP = 5;
/** A short wait on HTTP 429 keeps the session alive. After the last one the Workflow waits. */
export const PROFILE_RATE_LIMIT_WAIT_MS = 60_000;
export const MAX_PROFILE_RATE_LIMIT_WAITS = 3;
/**
 * A page that fails transiently (network, 408, 5xx) is asked again on the same session, after
 * waiting one request interval and then two (#292): at least the pacing gap, so a retry never
 * spends more of the hourly query quota than the paced fetch does. 401, 403 and 429 are not
 * retried here.
 */
export const MAX_PROFILE_PAGE_RETRIES = 2;
export function profilePageRetryWaitMs(retry: number): number {
  return PROFILE_REQUEST_INTERVAL_MS * 2 ** (retry - 1);
}
/**
 * A step starts no page after this, and no wait that would end later. The Workflow kills the step after 29.5
 * minutes, which would lose its pages; stopping early only costs another step.
 */
export const PROFILE_STEP_BUDGET_MS = 27 * 60_000;
/** Shorter than the export's: one page has to fit between the budget and the kill. */
export const PROFILE_IDLE_TIMEOUT_MS = 2 * 60_000;
/**
 * Kept free before the attempt's deadline for writing the staged pages and the report (#292). The
 * stager subtracts it from the time the container reports left (`HAPSU_JOB_TIME_LEFT_MS`).
 */
export const PROFILE_STAGING_RESERVE_MS = 60_000;

/** Where the paging of one result stands. Holds nothing but counters and Mixpanel's session ID. */
export interface ProfilePosition {
  /** Next page to read. */
  readonly page: number;
  readonly sessionId: string | null;
  /** Null before the first page. */
  readonly pageSize: number | null;
  readonly total: number | null;
  /** Profiles read so far. */
  readonly fetched: number;
}

export const FIRST_PROFILE_PAGE: ProfilePosition = {
  page: 0,
  sessionId: null,
  pageSize: null,
  total: null,
  fetched: 0,
};

export interface ProfileFetchResult {
  readonly position: ProfilePosition;
  readonly done: boolean;
  /** Set when Mixpanel still answers HTTP 429. `position` is where to continue. */
  readonly rateLimited?: MixpanelExportError;
}

/**
 * Reads the next pages of one profile result, in order, and hands each page to `onPage`. Throws
 * `session_lost` when the result ends before `total` profiles arrived.
 */
export async function fetchProfilePages(options: {
  readonly client: Pick<MixpanelClient, "fetchProfilePage">;
  readonly from: ProfilePosition;
  readonly sinceDay: string | null;
  readonly sleep: (ms: number) => Promise<void>;
  /** Milliseconds of any clock. */
  readonly now: () => number;
  readonly onPage: (profiles: readonly unknown[]) => Promise<void>;
  /**
   * On the `now` clock: when the last request must have ended, counted from the start of the step
   * attempt, so container startup counts too (#292). No request or wait ends later, and a wait is
   * started only when a whole page request (`PROFILE_IDLE_TIMEOUT_MS`) still fits after it.
   */
  readonly deadline?: number;
}): Promise<ProfileFetchResult> {
  const { client, sinceDay, sleep, now, onPage, deadline } = options;
  const started = now();
  const left = () => (deadline === undefined ? Number.POSITIVE_INFINITY : deadline - now());
  const fits = (waitMs: number) =>
    now() - started + waitMs <= PROFILE_STEP_BUDGET_MS &&
    waitMs + PROFILE_IDLE_TIMEOUT_MS <= left();
  /** A transient retry needs its wait and a whole request inside both limits (spec 6.9). */
  const retryFits = (waitMs: number) =>
    now() - started + waitMs + PROFILE_IDLE_TIMEOUT_MS <= PROFILE_STEP_BUDGET_MS &&
    waitMs + PROFILE_IDLE_TIMEOUT_MS <= left();
  let position = options.from;
  let rateLimitWaits = 0;
  let pageRetries = 0;
  let pausedAlready = false;

  for (let read = 0; read < MAX_PROFILE_PAGES_PER_STEP; ) {
    if (read > 0 && !fits(0)) break;
    if (!pausedAlready && isProfileFetchPaced(position.total, position.pageSize)) {
      if (!fits(PROFILE_REQUEST_INTERVAL_MS)) {
        if (read > 0) break;
        // No page read means no progress to report, which the Workflow would not retry.
        throw new MixpanelExportError(
          "Mixpanel profiles: too little of the step attempt left for a paced page",
          "transient",
        );
      }
      await sleep(PROFILE_REQUEST_INTERVAL_MS);
    }
    let page: Awaited<ReturnType<MixpanelClient["fetchProfilePage"]>>;
    try {
      page = await client.fetchProfilePage({
        ...position,
        sinceDay,
        ...(deadline === undefined ? {} : { timeoutMs: Math.max(0, left()) }),
      });
    } catch (err) {
      if (!(err instanceof MixpanelExportError)) throw err;
      if (err.kind === "rate_limited") {
        const wait = PROFILE_RATE_LIMIT_WAIT_MS;
        const worthWaiting = rateLimitWaits < MAX_PROFILE_RATE_LIMIT_WAITS && fits(wait);
        if (!worthWaiting || (err.retryAfterMs ?? 0) > wait) {
          return { position, done: false, rateLimited: err };
        }
        rateLimitWaits++;
        await sleep(wait);
        pausedAlready = true;
        continue;
      }
      if (err.kind === "transient" && pageRetries < MAX_PROFILE_PAGE_RETRIES) {
        const wait = profilePageRetryWaitMs(pageRetries + 1);
        if (retryFits(wait)) {
          pageRetries++;
          await sleep(wait);
          pausedAlready = true;
          continue;
        }
      }
      // Keeps the pages this step already has. The next step starts with the failed one, and if
      // that fails again there, the step's own retries apply.
      if (err.kind === "transient" && read > 0) break;
      throw err;
    }

    pausedAlready = false;
    pageRetries = 0;
    await onPage(page.profiles);
    read++;
    // Both come from page 0; later pages leave them out, which is not a short result.
    const total = position.total ?? page.total ?? 0;
    const pageSize = position.pageSize ?? page.pageSize;
    if (pageSize === null) {
      throw new MixpanelExportError("Mixpanel profiles: no page size from page 0", "failed");
    }
    position = {
      page: position.page + 1,
      sessionId: page.sessionId,
      pageSize,
      total,
      fetched: position.fetched + page.profiles.length,
    };
    if (position.fetched >= total) return { position, done: true };
    if (page.profiles.length < pageSize) {
      throw new MixpanelExportError(
        `Mixpanel profiles ended after ${position.fetched} of ${total}`,
        "session_lost",
      );
    }
    if (position.sessionId === null) {
      throw new MixpanelExportError("Mixpanel profiles: the response has no session_id", "failed");
    }
  }
  return { position, done: false };
}

/** One line of the intermediate row files: a finished row, or why a profile has none. */
export type ProfileRowRecord =
  | { readonly row: ImportedEventsRow }
  | { readonly rejected: string }
  | { readonly discarded: string };

/** Feeds those files to the shared stager, which sorts, deduplicates and cuts them into chunks. */
export function mixpanelProfileStageSource(snapshotDay: string): StageSource {
  return {
    source: "mixpanel",
    async normalize(record): Promise<StageOutcome> {
      const line = record as ProfileRowRecord;
      if ("row" in line) return { kind: "row", row: line.row, edge: null };
      return "rejected" in line
        ? { kind: "rejected", reason: line.rejected }
        : { kind: "discarded", reason: line.discarded };
    },
    lossKey: () => ({ day: snapshotDay, eventName: "$identify", dedupeKey: "" }),
    collapse(row) {
      const traits = row.traits as Record<string, unknown> | null | undefined;
      const lastSeen = traits?.$last_seen;
      return {
        key: row.distinct_id,
        // `occurred_at` first: `$last_seen` need not be a string that sorts by time.
        rank: `${row.occurred_at} ${typeof lastSeen === "string" ? lastSeen : ""}`,
      };
    },
  };
}
