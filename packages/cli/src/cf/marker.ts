/**
 * Explicit instance ownership markers (docs/designs/instance-naming.md §3.3).
 *
 * With single-form `hapsu-<label>` names, name shape alone cannot distinguish a Hapsu instance
 * from an unrelated bucket or Worker. Two markers prove ownership of the resources they protect:
 *   1. Bucket marker: `_hapsu/instance.json` in the instance's R2 bucket
 *   2. Worker marker: plain-text var `HAPSU_INSTANCE=<instance>` on each of the three Workers
 */

import type { WorkerBinding } from "./api.ts";

export const BUCKET_MARKER_KEY = "_hapsu/instance.json";
export const WORKER_MARKER_VAR = "HAPSU_INSTANCE";

export interface InstanceMarker {
  readonly hapsu: 1;
  readonly instance: string;
  readonly disposable: boolean;
  readonly created_at: string;
}

export type BucketMarkerState =
  | { readonly kind: "valid"; readonly marker: InstanceMarker }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "absent"; readonly empty: boolean }
  | { readonly kind: "unreadable"; readonly error: string };

/** Parses and validates `_hapsu/instance.json` content. Returns null on any schema violation. */
export function parseInstanceMarker(raw: string): InstanceMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.hapsu !== 1) return null;
  if (typeof obj.instance !== "string" || obj.instance.trim() === "") return null;
  if (typeof obj.disposable !== "boolean") return null;
  if (typeof obj.created_at !== "string" || obj.created_at.trim() === "") return null;
  return {
    hapsu: 1,
    instance: obj.instance.trim(),
    disposable: obj.disposable,
    created_at: obj.created_at.trim(),
  };
}

export function serializeInstanceMarker(marker: InstanceMarker): string {
  return `${JSON.stringify(marker)}\n`;
}

/** Reads the plain-text `HAPSU_INSTANCE` Worker variable from a `/settings` binding list. */
export function extractWorkerMarker(bindings: readonly WorkerBinding[] | null): string | null {
  if (!bindings) return null;
  const binding = bindings.find(
    (b) => b.type === "plain_text" && b.name === WORKER_MARKER_VAR && typeof b.text === "string",
  );
  return binding?.text?.trim() || null;
}

/**
 * Returns a human-readable refusal reason if a Worker does not carry the expected
 * `HAPSU_INSTANCE` marker, or `null` when ownership is verified.
 */
export function workerMarkerProblem(
  workerName: string,
  state: { readonly marker: string | null; readonly markerReadable: boolean },
  expectedInstance: string,
): string | null {
  if (!state.markerReadable) {
    return `Worker ${workerName} settings could not be read to verify its ${WORKER_MARKER_VAR} marker`;
  }
  if (!state.marker) {
    return `Worker ${workerName} has no ${WORKER_MARKER_VAR} marker (not managed by this Hapsu CLI)`;
  }
  if (state.marker !== expectedInstance) {
    return `Worker ${workerName} carries ${WORKER_MARKER_VAR}="${state.marker}" (expected "${expectedInstance}")`;
  }
  return null;
}
