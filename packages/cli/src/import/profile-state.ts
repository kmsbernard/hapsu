/**
 * What an import remembers about Mixpanel profile snapshots, beside the event watermark (spec
 * `6.9.mixpanel-profiles`):
 *
 * - the marker: the last snapshot that was loaded completely. Later runs fetch only profiles seen
 *   since then.
 * - the pending object: a snapshot was started and has not finished. It is written before the first
 *   request and deleted after the marker, so a run that stops anywhere in between is picked up by
 *   the next one, however recent the marker is.
 * - one verification baseline per snapshot day, apart from the event baselines.
 */

import { type ObjectStore, StoreError } from "../gdpr/store.ts";
import {
  type MixpanelImportScope,
  parseVerifyDayBaseline,
  scopeHash,
  sourceKeyPrefix,
  VERIFY_DAY_FORMAT,
  VERIFY_DAY_VERSION,
  type VerifyDayBaseline,
} from "./scope.ts";
import { addUtcDays, maxUtcDay, UTC_DAY_PATTERN } from "./window.ts";

export const PROFILE_MARKER_FORMAT = "hapsu-import-profile-marker";
export const PROFILE_PENDING_FORMAT = "hapsu-import-profile-pending";
export const PROFILE_STATE_VERSION = 1;
/** A later run also re-reads the two days before the previous snapshot. */
export const PROFILE_OVERLAP_DAYS = 2;

export interface ProfileMarker {
  readonly format: typeof PROFILE_MARKER_FORMAT;
  readonly version: typeof PROFILE_STATE_VERSION;
  readonly snapshot_day: string;
  readonly last_run_id: string;
  readonly updated_at: string;
}

export interface ProfilePending {
  readonly format: typeof PROFILE_PENDING_FORMAT;
  readonly version: typeof PROFILE_STATE_VERSION;
  /** Batch sub-run ID, as in the baseline it may have written. */
  readonly run_id: string;
  readonly snapshot_day: string;
  /** The unfinished run was to fetch every profile, so its retry has to as well. */
  readonly full: boolean;
  readonly started_at: string;
}

const prefix = sourceKeyPrefix("mixpanel");

export function profileMarkerKey(scope: MixpanelImportScope): string {
  return `${prefix}profile-markers/${scopeHash(scope)}.json`;
}

export function profilePendingKey(scope: MixpanelImportScope): string {
  return `${prefix}profile-pending/${scopeHash(scope)}.json`;
}

export function verifyProfilesPrefix(scope: MixpanelImportScope): string {
  return `${prefix}verify-profiles/${scopeHash(scope)}/`;
}

export function verifyProfilesKey(scope: MixpanelImportScope, snapshotDay: string): string {
  return `${verifyProfilesPrefix(scope)}${snapshotDay}.json`;
}

/** The object's fields, or null when it is not one this version wrote. */
async function readState(
  store: ObjectStore,
  key: string,
  format: string,
): Promise<{ readonly found: boolean; readonly fields: Record<string, unknown> | null }> {
  const object = await store.get(key);
  if (!object) return { found: false, fields: null };
  let fields: Record<string, unknown> | null = null;
  try {
    fields = JSON.parse(new TextDecoder().decode(object.data)) as Record<string, unknown> | null;
  } catch {
    // Unreadable.
  }
  const ok =
    fields?.format === format &&
    fields.version === PROFILE_STATE_VERSION &&
    typeof fields.snapshot_day === "string" &&
    UTC_DAY_PATTERN.test(fields.snapshot_day);
  return { found: true, fields: ok ? fields : null };
}

async function writeState(store: ObjectStore, key: string, value: object): Promise<void> {
  await store.put(key, `${JSON.stringify(value, null, 2)}\n`, { contentType: "application/json" });
}

async function remove(store: ObjectStore, key: string): Promise<void> {
  if (!store.delete) throw new StoreError(`cannot delete ${store.describe(key)}`);
  await store.delete(key);
}

export async function readProfileMarker(
  store: ObjectStore,
  scope: MixpanelImportScope,
): Promise<ProfileMarker | null> {
  const key = profileMarkerKey(scope);
  const { found, fields } = await readState(store, key, PROFILE_MARKER_FORMAT);
  if (found && !fields) {
    throw new StoreError(`${store.describe(key)}: unreadable or unsupported profile marker`);
  }
  return fields as ProfileMarker | null;
}

/** An unreadable object still means "unfinished", and then the safe retry is a full one. */
export async function readProfilePending(
  store: ObjectStore,
  scope: MixpanelImportScope,
): Promise<(Pick<ProfilePending, "full"> & Partial<ProfilePending>) | null> {
  const key = profilePendingKey(scope);
  const { found, fields } = await readState(store, key, PROFILE_PENDING_FORMAT);
  if (!found) return null;
  return fields ? (fields as unknown as ProfilePending) : { full: true };
}

export interface ProfilePlan {
  /** Null: every profile. Otherwise only those with `$last_seen` on or after this day. */
  readonly sinceDay: string | null;
}

/** Which profiles a run has to fetch, or null for none. */
export function planProfiles(input: {
  readonly marker: Pick<ProfileMarker, "snapshot_day"> | null;
  readonly pending: Pick<ProfilePending, "full"> | null;
  readonly hasEventDays: boolean;
  /** An explicit `--from`, or `--no-watermark`. */
  readonly everything: boolean;
}): ProfilePlan | null {
  const { marker, pending } = input;
  if (input.everything || !marker || pending?.full) return { sinceDay: null };
  if (!input.hasEventDays && !pending) return null;
  return { sinceDay: addUtcDays(marker.snapshot_day, -PROFILE_OVERLAP_DAYS) };
}

/**
 * Records that a snapshot starts. Drops the baseline of an unfinished earlier one: its rows may
 * never have been loaded, and the retry can land on another day, so `--verify` would report them
 * as lost for good.
 */
export async function beginProfileSnapshot(
  store: ObjectStore,
  scope: MixpanelImportScope,
  input: Pick<ProfilePending, "run_id" | "snapshot_day" | "full" | "started_at">,
): Promise<void> {
  const earlier = await readProfilePending(store, scope);
  if (earlier?.snapshot_day) {
    const baseline = await readProfileBaseline(store, scope, earlier.snapshot_day);
    if (baseline?.run_id === earlier.run_id) {
      await remove(store, verifyProfilesKey(scope, earlier.snapshot_day));
    }
  }
  await writeState(store, profilePendingKey(scope), {
    format: PROFILE_PENDING_FORMAT,
    version: PROFILE_STATE_VERSION,
    ...input,
  } satisfies ProfilePending);
}

/** Records that a snapshot is loaded. The marker never moves back. */
export async function completeProfileSnapshot(
  store: ObjectStore,
  scope: MixpanelImportScope,
  input: { readonly snapshotDay: string; readonly runId: string; readonly now: Date },
): Promise<ProfileMarker> {
  const previous = await readProfileMarker(store, scope);
  const marker: ProfileMarker = {
    format: PROFILE_MARKER_FORMAT,
    version: PROFILE_STATE_VERSION,
    snapshot_day: previous
      ? maxUtcDay(previous.snapshot_day, input.snapshotDay)
      : input.snapshotDay,
    last_run_id: input.runId,
    updated_at: input.now.toISOString(),
  };
  await writeState(store, profileMarkerKey(scope), marker);
  await remove(store, profilePendingKey(scope));
  return marker;
}

export async function readProfileBaseline(
  store: ObjectStore,
  scope: MixpanelImportScope,
  snapshotDay: string,
): Promise<VerifyDayBaseline | null> {
  const key = verifyProfilesKey(scope, snapshotDay);
  const object = await store.get(key);
  return object ? parseVerifyDayBaseline(object.data, store.describe(key)) : null;
}

export async function writeProfileBaseline(
  store: ObjectStore,
  scope: MixpanelImportScope,
  baseline: Omit<VerifyDayBaseline, "format" | "version">,
): Promise<void> {
  await writeState(store, verifyProfilesKey(scope, baseline.day), {
    format: VERIFY_DAY_FORMAT,
    version: VERIFY_DAY_VERSION,
    ...baseline,
  } satisfies VerifyDayBaseline);
}

/** Snapshot days in `[fromDay, toDay]` that have a baseline, in order. */
export async function listProfileBaselineDays(
  store: ObjectStore,
  scope: MixpanelImportScope,
  fromDay: string,
  toDay: string,
): Promise<string[]> {
  const keys = (await store.list?.(verifyProfilesPrefix(scope))) ?? [];
  return keys
    .map((key) => /\/(\d{4}-\d{2}-\d{2})\.json$/.exec(key)?.[1] ?? "")
    .filter((day) => day >= fromDay && day <= toDay)
    .sort();
}
