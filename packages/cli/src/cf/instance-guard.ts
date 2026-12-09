/**
 * Names `hapsu teardown` and the CI fallback may delete, and names `hapsu init` and
 * `hapsu upgrade` may target. One list, one decision.
 *
 * TODO(N1): issue N1 (#57) ("One instance name form, hapsu-<label>") replaces
 * INSTANCE_RE. Move this guard onto the single naming-rule source that row introduces
 * (docs/account-resources.md task N1, docs/designs/instance-naming.md). Until N1 lands, the
 * current rule stays in force: hapsu-<label>-<6 chars> (AGENTS.md).
 *
 * PROTECTED_INSTANCE_NAMES is the code copy of protected account resources. The check in
 * packages/checks fails when that section gains a name this list does not have.
 * teardownNameDecision is the only guard. Teardown, the CI fallback, init, and upgrade
 * all call it. Do not add a second list.
 */

/** hapsu-<label>-<6 chars>. Label is 1–12 lowercase letters or digits. */
export const INSTANCE_RE = /^hapsu-[a-z0-9]{1,12}-[a-z0-9]{6}$/;

/**
 * Account resources in protected account resources. Teardown must not delete them.
 * Order matches that section.
 */
export const PROTECTED_INSTANCE_NAMES: readonly string[] = [
  "hapsu-p6-q1upzm",
  "hapsu-p2-wejnc9",
  "hapsu-seg-rx-f62435",
];

/** Nightly E2E only tears down the instance it created. */
export const E2E_FALLBACK_RE = /^hapsu-e2e-[a-z0-9]{6}$/;

/** Check D only tears down the import instance it created. */
export const IMPORT_FALLBACK_RE = /^hapsu-import-[a-z0-9]{6}$/;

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
 * job did not create (nightly is `hapsu-e2e-*`, Check D is `hapsu-import-*`).
 */
export function fallbackTeardownTarget(instance: unknown, kind: "e2e" | "import"): string | null {
  if (typeof instance !== "string") return null;
  const decision = teardownNameDecision(instance);
  if (!decision.ok) return null;
  const pattern = kind === "e2e" ? E2E_FALLBACK_RE : IMPORT_FALLBACK_RE;
  return pattern.test(decision.name) ? decision.name : null;
}
