import { formatTimestamp, MAX_PAST_SKEW_US } from "@hapsu/core";
import { DEFAULT_LIMITS, resolveLimits, type SendLimits } from "../../pipeline/limits.ts";
import { checkRow } from "../../pipeline/validate.ts";
import type { ImportedEventsRow } from "../posthog/stored.ts";
import type { PrivacySettings } from "../types.ts";
import { IP_KEYS } from "./context-keys.ts";
import { normalizeMixpanelEngageRecord } from "./normalize.ts";
import { type MixpanelProjectTimezone, storedTimeMicros } from "./stored.ts";

/**
 * One user profile as the Query API (`POST /api/query/engage`) returns it (spec
 * `6.9.mixpanel-profiles`). It holds final values: what `$set_once`, `$add` or `$append` did to a
 * property is not visible.
 */
export interface StoredMixpanelProfile {
  readonly $distinct_id?: unknown;
  readonly $properties?: unknown;
  readonly [key: string]: unknown;
}

/**
 * Never imported: addresses; push tokens, which are credentials; and the `$user_id` and
 * `$device_id` that Mixpanel adds to `/engage` profiles on its servers (measured on scratch, design
 * §3.8.1), which a live `/engage` update does not carry.
 */
export const MIXPANEL_PROFILE_REMOVED_KEYS: ReadonlySet<string> = new Set([
  ...IP_KEYS,
  "$ios_devices",
  "$android_devices",
  "$user_id",
  "$device_id",
]);

/** A profile without any property to store. Skipped and counted, not an error. */
export const EMPTY_PROFILE = "mixpanel.empty_profile";
/** Time input of the `h1:` ID of a profile without `$last_seen`. Changing it changes those IDs. */
const NO_LAST_SEEN = "no_last_seen";

export interface NormalizeStoredMixpanelProfileOptions {
  readonly projectId: string;
  /** Snapshot day `S` (YYYY-MM-DD), the partition of every profile row. */
  readonly snapshotDay: string;
  readonly timezone: MixpanelProjectTimezone;
  readonly privacy?: PrivacySettings;
  readonly limits?: Partial<SendLimits>;
}

export type StoredMixpanelProfileOutcome =
  | { readonly kind: "row"; readonly row: ImportedEventsRow }
  | { readonly kind: "rejected" | "discarded"; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `$last_seen` as Mixpanel sent it, so an unchanged profile keeps its ID on every snapshot day. */
function lastSeenHashInput(raw: unknown): string {
  if (typeof raw === "number") return String(raw);
  return typeof raw === "string" && raw !== "" ? raw : NO_LAST_SEEN;
}

/**
 * Turns one profile into the `$identify` row a live `/engage` `$set` would write, placed on the
 * snapshot day. `occurred_at` is `$last_seen` limited to `[S - 30 days, S]`: trait queries keep
 * the latest row, so stamping the import time would let an old snapshot beat newer live values.
 */
export async function normalizeStoredMixpanelProfile(
  profile: unknown,
  options: NormalizeStoredMixpanelProfileOptions,
): Promise<StoredMixpanelProfileOutcome> {
  const record: StoredMixpanelProfile = isRecord(profile) ? profile : {};
  const rawTraits = isRecord(record.$properties) ? record.$properties : {};
  const lastSeen = rawTraits.$last_seen;

  const receivedAt = new Date(`${options.snapshotDay}T00:00:00Z`);
  const latest = receivedAt.getTime() * 1_000;
  const earliest = latest - MAX_PAST_SKEW_US;
  const seen = storedTimeMicros(lastSeen, options.timezone) ?? earliest;
  const occurred = Math.min(Math.max(seen, earliest), latest);

  // `fromEntries` defines keys instead of assigning them, so "__proto__" stays a plain key.
  const traits = Object.fromEntries(
    Object.entries(rawTraits).filter(([key]) => !MIXPANEL_PROFILE_REMOVED_KEYS.has(key)),
  );
  const outcome = await normalizeMixpanelEngageRecord(
    {
      record: {
        $distinct_id: record.$distinct_id,
        $time: formatTimestamp(occurred),
        $set: traits,
      },
      tokenStatus: "ok",
    },
    {
      projectId: options.projectId,
      receivedAt,
      geo: null,
      ...(options.privacy ? { privacy: options.privacy } : {}),
    },
    { hashTimestamp: lastSeenHashInput(lastSeen) },
  );
  if (!outcome.ok) return { kind: "rejected", reason: outcome.reason };
  // On the finished row, because the privacy settings can remove the last trait too.
  if (Object.keys(outcome.row.traits ?? {}).length === 0) {
    return { kind: "discarded", reason: EMPTY_PROFILE };
  }

  const limits = options.limits ? resolveLimits(options.limits) : DEFAULT_LIMITS;
  const check = checkRow("events", outcome.row, limits);
  if (!check.ok) return { kind: "rejected", reason: `mixpanel.import_${check.reason}` };
  return { kind: "row", row: { ...outcome.row, __ingest_ts: outcome.row.received_at } };
}
