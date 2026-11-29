import { isMeaninglessId } from "@hapsu/core";
import type { IdentityEdgesRow } from "@hapsu/schema";
import { LruSet } from "./lru.ts";

/** Why a valid edge was not sent. Stable: these strings are log keys. */
export const EDGE_DROP_REASONS = [
  "parent_quarantined",
  /** `from_id` equals `to_id` (brief 6.3, identity_edges discard filter). */
  "self_reference",
  /** `from_id` or `to_id` is a meaningless placeholder such as "undefined" or "guest". */
  "placeholder_id",
  /** An `observed` edge already sent by this isolate, or repeated within the request. */
  "duplicate_observed",
] as const;

export type EdgeDropReason = (typeof EDGE_DROP_REASONS)[number];

/**
 * The discard filter, or `null` when the edge may be sent. `deriveIdentityEdge` in @hapsu/core
 * already applies it; this is the last check before `send()`, using the same ID list.
 */
export function edgeDiscardReason(edge: IdentityEdgesRow): EdgeDropReason | null {
  if (edge.from_id === edge.to_id) return "self_reference";
  if (isMeaninglessId(edge.from_id) || isMeaninglessId(edge.to_id)) return "placeholder_id";
  return null;
}

/** Key for suppressing repeated `observed` edges. JSON avoids separator collisions. */
export function observedEdgeKey(edge: IdentityEdgesRow): string {
  return JSON.stringify([edge.project_id, edge.from_id, edge.to_id]);
}

/**
 * Default capacity of the per-isolate `observed` edge cache. Keys are at most a few hundred
 * bytes, so 10,000 entries stay within a few MB of the 128 MB isolate.
 */
export const OBSERVED_EDGE_CACHE_SIZE = 10_000;

/**
 * Per-isolate cache of `observed` edges already sent. Lost whenever the isolate is recycled
 * and not shared between isolates: an optimization that only reduces duplicate edges.
 * Duplicates are harmless because readers take the first edge per `from_id`.
 */
export const observedEdgeCache = new LruSet(OBSERVED_EDGE_CACHE_SIZE);
