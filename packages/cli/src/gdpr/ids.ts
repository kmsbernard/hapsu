/**
 * Validation of the IDs an operator types for a deletion request.
 *
 * The collector stores IDs exactly as sent (`normalizeId` in @hapsu/core: case, leading zeros
 * and surrounding whitespace kept; blank, over-long and NUL/lone-surrogate IDs quarantined).
 * A deletion request must name one stored ID exactly, so this applies the same rules and then
 * refuses everything that is valid for the collector but ambiguous when typed into a terminal:
 * surrounding whitespace (the job refuses it too), control and invisible format characters,
 * and the placeholder IDs the collector never links (`anonymous`, `null`, `0`, ...), which
 * would match many people's rows or none. It also refuses the shared IDs (`$posthog_cookieless`,
 * `$mp_exempt`; `distinct_id_kind = 'shared'`, #252): many visitors send them, so they name no
 * one, and the job refuses a queued shared ID too.
 */

import { ID_MAX_LENGTH, isMeaninglessId, isSharedDistinctId, normalizeId } from "@hapsu/core";
import { PY_WHITESPACE_CLASS } from "./queue.ts";

export type IdCheck =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

const CONTROL = /[\p{Cc}]/u;
// Zero-width and bidi controls, soft hyphen, BOM: a copy-paste can carry them invisibly.
const FORMAT = /[\p{Cf}]/u;
// Python str.strip() whitespace, shared with the queue reader (the job refuses it at the edges).
const PY_WS_EDGE = new RegExp(`^[${PY_WHITESPACE_CLASS}]|[${PY_WHITESPACE_CLASS}]$`, "u");

/**
 * Checks one ID (`what` names it in messages: "user ID", "project ID"). `person` (user IDs
 * only) also refuses an ID shared by many visitors: it names no one person (#252). A project
 * may be named anything, including a shared ID.
 */
export function checkId(raw: string, what: string, options: { person?: boolean } = {}): IdCheck {
  const normalized = normalizeId(raw);
  if (normalized.status === "absent") return { ok: false, reason: `${what} is empty` };
  if (normalized.status === "quarantine") {
    const reasons: Record<string, string> = {
      blank: `${what} is only whitespace`,
      too_long: `${what} is longer than ${ID_MAX_LENGTH} characters; the collector never stores such an ID`,
      invalid_characters: `${what} contains NUL or an unpaired surrogate; the collector never stores such an ID`,
    };
    return {
      ok: false,
      reason: reasons[normalized.reason] ?? `${what} is not a valid ID (${normalized.reason})`,
    };
  }
  const value = normalized.value;
  if (PY_WS_EDGE.test(value)) {
    return {
      ok: false,
      reason: `${what} has leading or trailing whitespace; quote it exactly as stored, without spaces`,
    };
  }
  if (CONTROL.test(value)) return { ok: false, reason: `${what} contains a control character` };
  if (FORMAT.test(value)) {
    return {
      ok: false,
      reason: `${what} contains an invisible formatting character (zero-width, bidi or BOM); retype it`,
    };
  }
  if (isMeaninglessId(value)) {
    return {
      ok: false,
      reason: `${what} ${JSON.stringify(value)} is a placeholder the collector treats as no ID; it does not name one person`,
    };
  }
  if (options.person && isSharedDistinctId(value)) {
    return {
      ok: false,
      reason: `${what} ${JSON.stringify(value)} is an ID shared by many visitors (distinct_id_kind 'shared'); it does not name one person, and erasing a user never deletes these rows`,
    };
  }
  return { ok: true, value };
}

/** How an ID is echoed back: JSON-quoted, so whitespace and look-alike characters show. */
export function showId(value: string): string {
  return JSON.stringify(value);
}
