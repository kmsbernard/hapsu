/**
 * Names `hapsu teardown` and the CI fallback may delete, and names `hapsu init` and
 * `hapsu upgrade` may target. One list, one decision.
 *
 * Single instance name form (issue #57 / N1, docs/designs/instance-naming.md):
 *   hapsu-<label>    <label> = 1-18 lowercase letters or digits, no hyphen or underscore,
 *                    and not one of the reserved app names (ingest, mcp, jobs).
 *
 * Protected names belong to the operator, never to this source. They come from
 * HAPSU_PROTECTED_INSTANCES and `protected-instances.json` in the Hapsu config directory
 * (both apply). The file is separate from `config.json` because the CLI rewrites that one.
 * Protection that is configured but cannot be read refuses every name (fail closed).
 * teardownNameDecision is the only guard. Teardown, the CI fallback, init, and upgrade
 * all call it.
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readPrivateFileStrict, resolveConfigPaths } from "./config-store.ts";

/** Reserved labels matching fixed Worker configs (`hapsu-ingest`, `hapsu-mcp`, `hapsu-jobs`). */
export const RESERVED_LABELS = ["ingest", "mcp", "jobs"] as const;

/** Label part of `hapsu-<label>`: 1-18 lowercase letters or digits, no hyphen or underscore. */
export const LABEL_RE = /^[a-z0-9]{1,18}$/;

/** Tag part of `hapsu init --disposable --label <tag>`: 1-12 chars so `<tag><6chars>` <= 18. */
export const DISPOSABLE_TAG_RE = /^[a-z0-9]{1,12}$/;

/** Single instance name form: `hapsu-<label>`, excluding reserved labels (`ingest`, `mcp`, `jobs`). */
export const INSTANCE_RE = /^hapsu-(?!(?:ingest|mcp|jobs)$)[a-z0-9]{1,18}$/;

/** Comma-separated instance names the operator protects. */
export const PROTECTED_INSTANCES_ENV = "HAPSU_PROTECTED_INSTANCES";

/** File in the Hapsu config directory: `{ "protectedInstances": ["hapsu-<label>"] }`. */
export const PROTECTED_INSTANCES_FILE = "protected-instances.json";

/**
 * Entries that can be protected. Wider than INSTANCE_RE so that instances and Workers named
 * before the single name form, with more hyphens, can be listed too.
 */
const PROTECTED_ENTRY_RE = /^hapsu(?:-[a-z0-9]+)+$/;

/** Where protection is read from. A command passes its `Io`. */
export interface ProtectionContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cf?: { readonly configDir?: string; readonly platform?: NodeJS.Platform };
}

/** Nightly E2E only tears down the disposable instance it created (`hapsu-e2e<6 chars>`). */
export const E2E_FALLBACK_RE = /^hapsu-e2e[a-z0-9]{6}$/;

/** Check D only tears down the disposable import instance it created (`hapsu-import<6 chars>`). */
export const IMPORT_FALLBACK_RE = /^hapsu-import[a-z0-9]{6}$/;

export type TeardownNameDecision =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: "pattern"; readonly name: string }
  | {
      readonly ok: false;
      /** `protected`: the name is listed. `unverified`: a configured list could not be read. */
      readonly reason: "protected" | "unverified";
      readonly name: string;
      /** Why, naming the variable or the file the protection comes from. */
      readonly detail: string;
    };

function normalizeEntry(entry: unknown, source: string): string {
  const name = typeof entry === "string" ? entry.trim().toLowerCase() : "";
  if (!PROTECTED_ENTRY_RE.test(name)) {
    throw new Error(
      `${source} has an invalid entry ${JSON.stringify(entry)}: expected a full instance name such as hapsu-prod`,
    );
  }
  return name;
}

function namesFromEnv(env: ProtectionContext["env"]): string[] {
  return (env[PROTECTED_INSTANCES_ENV] ?? "")
    .split(",")
    .filter((token) => token.trim() !== "")
    .map((token) => normalizeEntry(token, PROTECTED_INSTANCES_ENV));
}

/** Only a file that does not exist means "nothing protected here". Every other failure throws. */
function namesFromFile(file: string, platform: NodeJS.Platform | undefined): string[] {
  // O_NOFOLLOW does not exist on Windows, where a dangling link would look like a missing file.
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`refusing to read ${file}: symbolic links are not allowed`);
  }
  const read = readPrivateFileStrict(file, platform);
  if (!read.exists) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    throw new Error(`${file} contains invalid JSON`);
  }
  const entries =
    parsed !== null && typeof parsed === "object" && Object.keys(parsed).length === 1
      ? (parsed as { protectedInstances?: unknown }).protectedInstances
      : undefined;
  if (!Array.isArray(entries)) {
    throw new Error(`${file} must be exactly {"protectedInstances": ["hapsu-<label>", ...]}`);
  }
  return entries.map((entry) => normalizeEntry(entry, file));
}

/**
 * Each protected name (lowercase) with the sources that list it. Throws when a configured
 * source cannot be read or has an invalid entry.
 */
export function loadProtectedInstances(
  context: ProtectionContext,
): ReadonlyMap<string, readonly string[]> {
  const { configDir, platform } = context.cf ?? {};
  const paths = resolveConfigPaths(context.env, {
    ...(configDir !== undefined ? { overrideDir: configDir } : {}),
    ...(platform !== undefined ? { platform } : {}),
  });
  const file = join(paths.configDir, PROTECTED_INSTANCES_FILE);
  const sources = new Map<string, string[]>();
  const add = (names: readonly string[], source: string) => {
    for (const name of new Set(names)) sources.set(name, [...(sources.get(name) ?? []), source]);
  };
  add(namesFromEnv(context.env), PROTECTED_INSTANCES_ENV);
  add(namesFromFile(file, platform), file);
  return sources;
}

/** Protected names are refused even when they also fail the instance pattern. */
export function teardownNameDecision(
  name: string,
  context: ProtectionContext,
): TeardownNameDecision {
  const trimmed = name.trim();
  let sources: readonly string[] | undefined;
  try {
    sources = loadProtectedInstances(context).get(trimmed.toLowerCase());
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: "unverified",
      name: trimmed,
      detail: `protected instances could not be checked (${why})`,
    };
  }
  if (sources) {
    return {
      ok: false,
      reason: "protected",
      name: trimmed,
      detail: `it is a protected instance, listed in ${sources.join(" and ")}`,
    };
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
 * Throws when the protection configuration cannot be read, so the reason reaches the job log.
 */
export function fallbackTeardownTarget(
  instance: unknown,
  kind: "e2e" | "import",
  context: ProtectionContext,
): string | null {
  if (typeof instance !== "string") return null;
  const decision = teardownNameDecision(instance, context);
  if (!decision.ok) {
    if (decision.reason === "unverified") throw new Error(decision.detail);
    return null;
  }
  const pattern = kind === "e2e" ? E2E_FALLBACK_RE : IMPORT_FALLBACK_RE;
  return pattern.test(decision.name) ? decision.name : null;
}
