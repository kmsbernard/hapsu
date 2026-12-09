/**
 * Names `hapsu teardown` and the CI fallback may delete, and names `hapsu init` and
 * `hapsu upgrade` may target. One list, one decision.
 *
 * Single instance name form (issue #57 / N1, docs/designs/instance-naming.md):
 *   hapsu-<label>    <label> = 1-18 lowercase letters or digits, no hyphen or underscore,
 *                    and not one of the reserved app names (ingest, mcp, jobs).
 *
 * PROTECTED_INSTANCE_NAMES is the code copy of protected account resources. The check in
 * packages/checks fails when that section gains a name this list does not have.
 * teardownNameDecision is the only guard. Teardown, the CI fallback, init, and upgrade
 * all call it. Do not add a second list.
 */

/** Reserved labels matching fixed Worker configs (`hapsu-ingest`, `hapsu-mcp`, `hapsu-jobs`). */
export const RESERVED_LABELS = ["ingest", "mcp", "jobs"] as const;

/** Label part of `hapsu-<label>`: 1-18 lowercase letters or digits, no hyphen or underscore. */
export const LABEL_RE = /^[a-z0-9]{1,18}$/;

/** Tag part of `hapsu init --disposable --label <tag>`: 1-12 chars so `<tag><6chars>` <= 18. */
export const DISPOSABLE_TAG_RE = /^[a-z0-9]{1,12}$/;

/** Single instance name form: `hapsu-<label>`, excluding reserved labels (`ingest`, `mcp`, `jobs`). */
export const INSTANCE_RE = /^hapsu-(?!(?:ingest|mcp|jobs)$)[a-z0-9]{1,18}$/;

/**
 * Account resources in protected account resources. Teardown must not delete them.
 * Order matches that section.
 */
export const PROTECTED_INSTANCE_NAMES: readonly string[] = [
  "hapsu-p6-q1upzm",
  "hapsu-p2-wejnc9",
  "hapsu-seg-rx-f62435",
];

/** Nightly E2E only tears down the disposable instance it created (`hapsu-e2e<6 chars>`). */
export const E2E_FALLBACK_RE = /^hapsu-e2e[a-z0-9]{6}$/;

/** Check D only tears down the disposable import instance it created (`hapsu-import<6 chars>`). */
export const IMPORT_FALLBACK_RE = /^hapsu-import[a-z0-9]{6}$/;

export type TeardownNameDecision =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: "protected" | "pattern"; readonly name: string };

/** Protected names are refused even when they also fail the instance pattern. */
export function teardownNameDecision(name: string): TeardownNameDecision {
  const trimmed = name.trim();
  if (PROTECTED_INSTANCE_NAMES.includes(trimmed)) {
    return { ok: false, reason: "protected", name: trimmed };
  }
  if (!INSTANCE_RE.test(trimmed)) {
    return { ok: false, reason: "pattern", name: trimmed };
  }
  return { ok: true, name: trimmed };
}

/**
 * The instance name a CI fallback may pass to `hapsu teardown`, or null to skip.
 * Refuses a protected name, a name outside the instance pattern, and a name this
 * job did not create (nightly is `hapsu-e2e<6>`, Check D is `hapsu-import<6>`).
 */
export function fallbackTeardownTarget(instance: unknown, kind: "e2e" | "import"): string | null {
  if (typeof instance !== "string") return null;
  const decision = teardownNameDecision(instance);
  if (!decision.ok) return null;
  const pattern = kind === "e2e" ? E2E_FALLBACK_RE : IMPORT_FALLBACK_RE;
  return pattern.test(decision.name) ? decision.name : null;
}
