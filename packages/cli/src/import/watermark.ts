/**
 * Import watermark stored under `<import-prefix>watermarks/` in the data bucket.
 *
 * Tracks the latest completed closed UTC day of one import scope (source project plus Hapsu
 * project) so repeat runs during cutover import only newly closed days.
 *
 * Safety rules:
 * - Unambiguous hashed key per scope (`scopeHash`).
 * - Validated on read against the requested scope.
 * - Advanced monotonically and contiguously: only moves forward when the run covers
 *   `fromDay <= existing.last_completed_day + 1` (never jumps over an unimported gap!).
 */

import { type ObjectStore, PreconditionFailed, StoreError } from "../gdpr/store.ts";
import {
  type ImportScope,
  MIXPANEL_REGIONS,
  type MixpanelRegion,
  scopeHash,
  sourceKeyPrefix,
} from "./scope.ts";
import { addUtcDays } from "./window.ts";

export const WATERMARK_FORMAT = "hapsu-import-watermark";
export const WATERMARK_VERSION = 1;

interface WatermarkBase {
  readonly format: typeof WATERMARK_FORMAT;
  readonly version: typeof WATERMARK_VERSION;
  readonly project_id: string;
  readonly last_completed_day: string;
  readonly last_run_id: string;
  readonly updated_at: string;
}

export interface PostHogImportWatermark extends WatermarkBase {
  readonly source: "posthog";
  readonly posthog_project_id: string;
  readonly posthog_host: string;
}

export interface MixpanelImportWatermark extends WatermarkBase {
  readonly source: "mixpanel";
  readonly mixpanel_project_id: string;
  readonly mixpanel_region: MixpanelRegion;
}

export type ImportWatermark = PostHogImportWatermark | MixpanelImportWatermark;

export interface WatermarkSnapshot {
  readonly watermark: ImportWatermark;
  readonly etag: string;
}

export type WatermarkScope = ImportScope;

/** Collision-free watermark key for one scope. */
export function watermarkKey(scope: WatermarkScope): string {
  const digest = scopeHash(scope);
  const source = scope.source ?? "posthog";
  const project = scope.source === "mixpanel" ? scope.mixpanelProjectId : scope.posthogProjectId;
  const safeProject = project.replace(/[^A-Za-z0-9]/g, "_").slice(0, 24);
  const safeHapsu = scope.hapsuProjectId.replace(/[^A-Za-z0-9]/g, "_").slice(0, 24);
  return `${sourceKeyPrefix(source)}watermarks/${source}-${safeProject}-${safeHapsu}-${digest}.json`;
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
  const base = {
    project_id: String(obj.project_id ?? ""),
    last_completed_day: obj.last_completed_day,
    last_run_id: String(obj.last_run_id ?? ""),
    updated_at: String(obj.updated_at ?? ""),
  };
  const source = obj.source ?? "posthog";
  let wm: ImportWatermark;
  if (source === "mixpanel") {
    const region = MIXPANEL_REGIONS.find((r) => r === obj.mixpanel_region);
    if (!region) {
      throw new StoreError(
        `${where}: unknown mixpanel_region ${JSON.stringify(obj.mixpanel_region)}`,
      );
    }
    wm = {
      format: WATERMARK_FORMAT,
      version: WATERMARK_VERSION,
      source: "mixpanel",
      mixpanel_project_id: String(obj.mixpanel_project_id ?? ""),
      mixpanel_region: region,
      ...base,
    };
  } else if (source !== "posthog") {
    throw new StoreError(`${where}: unknown import source ${JSON.stringify(source)}`);
  } else {
    wm = {
      format: WATERMARK_FORMAT,
      version: WATERMARK_VERSION,
      source,
      posthog_project_id: String(obj.posthog_project_id ?? ""),
      posthog_host: String(obj.posthog_host ?? ""),
      ...base,
    };
  }
  if (expected && !matchesScope(wm, expected)) {
    const origin =
      wm.source === "mixpanel"
        ? `${wm.mixpanel_region}, ${wm.mixpanel_project_id}`
        : `${wm.posthog_host}, ${wm.posthog_project_id}`;
    throw new StoreError(
      `${where}: watermark scope (${origin}, ${wm.project_id}) does not match requested target`,
    );
  }
  return wm;
}

function matchesScope(wm: ImportWatermark, scope: WatermarkScope): boolean {
  if (wm.project_id !== scope.hapsuProjectId) return false;
  if (wm.source === "mixpanel") {
    return (
      scope.source === "mixpanel" &&
      wm.mixpanel_region === scope.mixpanelRegion &&
      wm.mixpanel_project_id === scope.mixpanelProjectId
    );
  }
  return (
    scope.source !== "mixpanel" &&
    wm.posthog_host === scope.posthogHost &&
    wm.posthog_project_id === scope.posthogProjectId
  );
}

function sourceFields(
  scope: WatermarkScope,
):
  | Pick<MixpanelImportWatermark, "source" | "mixpanel_project_id" | "mixpanel_region">
  | Pick<PostHogImportWatermark, "source" | "posthog_project_id" | "posthog_host"> {
  return scope.source === "mixpanel"
    ? {
        source: "mixpanel",
        mixpanel_project_id: scope.mixpanelProjectId,
        mixpanel_region: scope.mixpanelRegion,
      }
    : {
        source: "posthog",
        posthog_project_id: scope.posthogProjectId,
        posthog_host: scope.posthogHost,
      };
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

export type AdvanceWatermarkInput = WatermarkScope & {
  /** Inclusive start UTC day covered by this run (used to prevent jumping over gaps). */
  readonly coveredFromDay: string;
  /** Inclusive end UTC day covered by this run. */
  readonly completedThroughDay: string;
  readonly runId: string;
  readonly now: Date;
};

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
  const key = watermarkKey(input);
  for (let attempt = 1; attempt <= 4; attempt++) {
    const existing = await readWatermark(store, input);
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
      ...sourceFields(input),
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
