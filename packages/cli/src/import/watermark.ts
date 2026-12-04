/**
 * Import watermark stored under `<import-prefix>watermarks/` in the data bucket.
 *
 * Tracks the latest completed closed UTC day for a `(posthog_host, posthog_project_id,
 * hapsu_project_id)` tuple so repeat runs during cutover import only newly closed days.
 *
 * Safety rules:
 * - Unambiguous hashed key scoped by host + PostHog project ID + Hapsu project ID.
 * - Validated on read against the requested tuple.
 * - Advanced monotonically and contiguously: only moves forward when the run covers
 *   `fromDay <= existing.last_completed_day + 1` (never jumps over an unimported gap!).
 */

import { createHash } from "node:crypto";
import { type ObjectStore, PreconditionFailed, StoreError } from "../gdpr/store.ts";
import { addUtcDays } from "./window.ts";

export const WATERMARK_FORMAT = "hapsu-import-watermark";
export const WATERMARK_VERSION = 1;

export interface ImportWatermark {
  readonly format: typeof WATERMARK_FORMAT;
  readonly version: typeof WATERMARK_VERSION;
  readonly source: "posthog";
  readonly posthog_project_id: string;
  readonly posthog_host: string;
  readonly project_id: string;
  readonly last_completed_day: string;
  readonly last_run_id: string;
  readonly updated_at: string;
}

export interface WatermarkSnapshot {
  readonly watermark: ImportWatermark;
  readonly etag: string;
}

export interface WatermarkScope {
  readonly posthogHost: string;
  readonly posthogProjectId: string;
  readonly hapsuProjectId: string;
}

/** Collision-free watermark key scoped to `(host, posthogProjectId, hapsuProjectId)`. */
export function watermarkKey(scope: WatermarkScope): string {
  const digest = createHash("sha256")
    .update(`${scope.posthogHost}\0${scope.posthogProjectId}\0${scope.hapsuProjectId}`, "utf-8")
    .digest("hex")
    .slice(0, 20);
  const safePh = scope.posthogProjectId.replace(/[^A-Za-z0-9]/g, "_").slice(0, 24);
  const safeHapsu = scope.hapsuProjectId.replace(/[^A-Za-z0-9]/g, "_").slice(0, 24);
  return `watermarks/posthog-${safePh}-${safeHapsu}-${digest}.json`;
}

export function parseWatermark(
  raw: Uint8Array,
  where: string,
  expected?: WatermarkScope,
): ImportWatermark {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    throw new StoreError(
      `${where}: watermark is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new StoreError(`${where}: watermark must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== WATERMARK_FORMAT || obj.version !== WATERMARK_VERSION) {
    throw new StoreError(
      `${where}: unsupported watermark format/version (${String(obj.format)} v${String(obj.version)})`,
    );
  }
  if (
    typeof obj.last_completed_day !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(obj.last_completed_day)
  ) {
    throw new StoreError(`${where}: watermark missing valid last_completed_day`);
  }
  const wm: ImportWatermark = {
    format: WATERMARK_FORMAT,
    version: WATERMARK_VERSION,
    source: "posthog",
    posthog_project_id: String(obj.posthog_project_id ?? ""),
    posthog_host: String(obj.posthog_host ?? ""),
    project_id: String(obj.project_id ?? ""),
    last_completed_day: obj.last_completed_day,
    last_run_id: String(obj.last_run_id ?? ""),
    updated_at: String(obj.updated_at ?? ""),
  };
  if (expected) {
    if (
      wm.posthog_host !== expected.posthogHost ||
      wm.posthog_project_id !== expected.posthogProjectId ||
      wm.project_id !== expected.hapsuProjectId
    ) {
      throw new StoreError(
        `${where}: watermark scope (${wm.posthog_host}, ${wm.posthog_project_id}, ${wm.project_id}) does not match requested target`,
      );
    }
  }
  return wm;
}

export async function readWatermark(
  store: ObjectStore,
  scope: WatermarkScope,
): Promise<WatermarkSnapshot | null> {
  const key = watermarkKey(scope);
  const obj = await store.get(key);
  if (obj === null) return null;
  return {
    watermark: parseWatermark(obj.data, store.describe(key), scope),
    etag: obj.etag,
  };
}

export interface AdvanceWatermarkInput extends WatermarkScope {
  /** Inclusive start UTC day covered by this run (used to prevent jumping over gaps). */
  readonly coveredFromDay: string;
  /** Inclusive end UTC day covered by this run. */
  readonly completedThroughDay: string;
  readonly runId: string;
  readonly now: Date;
}

export interface AdvanceWatermarkResult {
  readonly watermark: ImportWatermark | null;
  readonly advanced: boolean;
  readonly skippedReason?: "already_ahead" | "non_contiguous_gap";
}

/**
 * Monotonically and contiguously advances the watermark to `completedThroughDay`.
 * - If an existing watermark is already `>= completedThroughDay`, keeps it unchanged.
 * - If `coveredFromDay > existing.last_completed_day + 1`, refuses to jump over the gap
 *   and returns `advanced: false` with `skippedReason: "non_contiguous_gap"`.
 * - Retries on HTTP 412 (PreconditionFailed) up to 4 times.
 */
export async function advanceWatermark(
  store: ObjectStore,
  input: AdvanceWatermarkInput,
): Promise<AdvanceWatermarkResult> {
  const scope: WatermarkScope = {
    posthogHost: input.posthogHost,
    posthogProjectId: input.posthogProjectId,
    hapsuProjectId: input.hapsuProjectId,
  };
  const key = watermarkKey(scope);
  for (let attempt = 1; attempt <= 4; attempt++) {
    const existing = await readWatermark(store, scope);
    if (existing) {
      if (existing.watermark.last_completed_day >= input.completedThroughDay) {
        return {
          watermark: existing.watermark,
          advanced: false,
          skippedReason: "already_ahead",
        };
      }
      const nextExpectedDay = addUtcDays(existing.watermark.last_completed_day, 1);
      if (input.coveredFromDay > nextExpectedDay) {
        return {
          watermark: existing.watermark,
          advanced: false,
          skippedReason: "non_contiguous_gap",
        };
      }
    }
    const next: ImportWatermark = {
      format: WATERMARK_FORMAT,
      version: WATERMARK_VERSION,
      source: "posthog",
      posthog_project_id: input.posthogProjectId,
      posthog_host: input.posthogHost,
      project_id: input.hapsuProjectId,
      last_completed_day: input.completedThroughDay,
      last_run_id: input.runId,
      updated_at: input.now.toISOString(),
    };
    const body = `${JSON.stringify(next, null, 2)}\n`;
    try {
      if (existing) {
        await store.put(key, body, { ifMatch: existing.etag });
      } else {
        await store.put(key, body, { ifNoneMatch: true });
      }
      return { watermark: next, advanced: true };
    } catch (err) {
      if (err instanceof PreconditionFailed && attempt < 4) continue;
      throw err;
    }
  }
  throw new StoreError(`failed to update watermark ${store.describe(key)} after 4 attempts`);
}
