/**
 * Shared scope hashing, R2 key layout, import profiles, per-day verification baselines,
 * and server-side conditional-PUT run lock for remote PostHog history imports (brief 6.9).
 *
 * Single source of truth imported by both `packages/cli` and `apps/jobs/container` (`stage.mjs`)
 * so R2 object keys and JSON contracts can never drift between CLI and container.
 */

import { createHash } from "node:crypto";
import { type ObjectStore, PreconditionFailed, StoreError } from "../gdpr/store.ts";

/** Subprefix under `import/` exclusively holding ephemeral staged chunks & manifests. */
export const IMPORT_STAGING_SUBPREFIX = "staging/";
export const IMPORT_PROFILE_FORMAT = "hapsu-import-profile";
export const IMPORT_PROFILE_VERSION = 1;
export const VERIFY_DAY_FORMAT = "hapsu-verify-day";
export const VERIFY_DAY_VERSION = 1;
export const ACTIVE_RUN_LOCK_FORMAT = "hapsu-import-lock";
export const ACTIVE_RUN_LOCK_VERSION = 1;
/** Default server-side run lock TTL (2 hours; refreshed on each batch step if needed). */
export const DEFAULT_RUN_LOCK_TTL_MS = 2 * 60 * 60 * 1000;

export interface ImportScope {
  readonly posthogHost: string;
  readonly posthogProjectId: string;
  readonly hapsuProjectId: string;
}

export interface ImportPrivacySnapshot {
  readonly collectIp: boolean;
  readonly collectUserAgent: boolean;
  readonly stripUrlQuery: boolean;
}

export interface ImportProfile {
  readonly format: typeof IMPORT_PROFILE_FORMAT;
  readonly version: typeof IMPORT_PROFILE_VERSION;
  readonly source: "posthog";
  readonly posthog_host: string;
  readonly posthog_project_id: string;
  readonly project_id: string;
  readonly privacy: ImportPrivacySnapshot;
  readonly batch_days: number;
  readonly export_lookback_days: number;
  readonly last_run_id: string;
  readonly updated_at: string;
}

export interface VerifyDayBaseline {
  readonly format: typeof VERIFY_DAY_FORMAT;
  readonly version: typeof VERIFY_DAY_VERSION;
  readonly day: string;
  readonly run_id: string;
  readonly staged_at: string;
  readonly normalizer_version: number;
  readonly privacy: ImportPrivacySnapshot;
  readonly source_counts: Readonly<Record<string, number>>;
  readonly explained_loss: Readonly<Record<string, number>>;
  readonly expected_distinct: Readonly<Record<string, number>>;
}

export interface ActiveRunLock {
  readonly format: typeof ACTIVE_RUN_LOCK_FORMAT;
  readonly version: typeof ACTIVE_RUN_LOCK_VERSION;
  readonly owner: string;
  readonly run_id: string;
  readonly started_at: string;
  readonly expires_at: string;
}

/** Deterministic 20-hex hash for `(posthogHost, posthogProjectId, hapsuProjectId)`. */
export function scopeHash(scope: ImportScope): string {
  return createHash("sha256")
    .update(`${scope.posthogHost}\0${scope.posthogProjectId}\0${scope.hapsuProjectId}`, "utf-8")
    .digest("hex")
    .slice(0, 20);
}

/** Per-day verification baseline key under `import/`. */
export function verifyDayKey(scope: ImportScope, day: string): string {
  return `verify/${scopeHash(scope)}/${day}.json`;
}

/** Non-secret import profile key under `import/`. */
export function profileKey(scope: ImportScope): string {
  return `profiles/${scopeHash(scope)}.json`;
}

/** Server-side concurrency run-lock key under `import/`. */
export function runLockKey(): string {
  return "locks/active-run.json";
}

/** Full `--verify` report key under `import/`. */
export function verifyReportKey(runId: string): string {
  return `reports/${runId}-verify.json`;
}

/** True when an event name matches RevenueCat's default PostHog integration event naming. */
export function isRevenueCatEventName(eventName: string): boolean {
  return /^rc_[a-z0-9_]+_event$/.test(eventName);
}

export function parseImportProfile(raw: Uint8Array, where: string): ImportProfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    throw new StoreError(
      `${where}: import profile is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new StoreError(`${where}: import profile must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== IMPORT_PROFILE_FORMAT || obj.version !== IMPORT_PROFILE_VERSION) {
    throw new StoreError(
      `${where}: unsupported import profile format/version (${String(obj.format)} v${String(obj.version)})`,
    );
  }
  const priv =
    typeof obj.privacy === "object" && obj.privacy !== null && !Array.isArray(obj.privacy)
      ? (obj.privacy as Record<string, unknown>)
      : {};
  return {
    format: IMPORT_PROFILE_FORMAT,
    version: IMPORT_PROFILE_VERSION,
    source: "posthog",
    posthog_host: String(obj.posthog_host ?? ""),
    posthog_project_id: String(obj.posthog_project_id ?? ""),
    project_id: String(obj.project_id ?? ""),
    privacy: {
      collectIp: priv.collectIp === true,
      collectUserAgent: priv.collectUserAgent !== false,
      stripUrlQuery: priv.stripUrlQuery === true,
    },
    batch_days:
      typeof obj.batch_days === "number" && Number.isInteger(obj.batch_days) && obj.batch_days >= 1
        ? obj.batch_days
        : 5,
    export_lookback_days:
      typeof obj.export_lookback_days === "number" &&
      Number.isInteger(obj.export_lookback_days) &&
      obj.export_lookback_days >= 0
        ? obj.export_lookback_days
        : 1,
    last_run_id: String(obj.last_run_id ?? ""),
    updated_at: String(obj.updated_at ?? ""),
  };
}

export async function readImportProfile(
  store: ObjectStore,
  scope: ImportScope,
): Promise<ImportProfile | null> {
  const key = profileKey(scope);
  const obj = await store.get(key);
  if (!obj) return null;
  return parseImportProfile(obj.data, store.describe(key));
}

export async function writeImportProfile(
  store: ObjectStore,
  scope: ImportScope,
  profile: Omit<
    ImportProfile,
    "format" | "version" | "source" | "posthog_host" | "posthog_project_id" | "project_id"
  >,
): Promise<ImportProfile> {
  const full: ImportProfile = {
    format: IMPORT_PROFILE_FORMAT,
    version: IMPORT_PROFILE_VERSION,
    source: "posthog",
    posthog_host: scope.posthogHost,
    posthog_project_id: scope.posthogProjectId,
    project_id: scope.hapsuProjectId,
    ...profile,
  };
  await store.put(profileKey(scope), `${JSON.stringify(full, null, 2)}\n`, {
    contentType: "application/json",
  });
  return full;
}

export async function listImportProfiles(store: ObjectStore): Promise<ImportProfile[]> {
  if (!store.list) return [];
  const keys = (await store.list("profiles/")).filter((k) => k.endsWith(".json")).sort();
  const out: ImportProfile[] = [];
  for (const key of keys) {
    const obj = await store.get(key);
    if (!obj) continue;
    try {
      out.push(parseImportProfile(obj.data, store.describe(key)));
    } catch {
      // Ignore corrupt profile files during discovery
    }
  }
  return out;
}

function parseCountMap(raw: unknown, field: string, where: string): Record<string, number> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StoreError(`${where}: ${field} must be an object`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new StoreError(
        `${where}: ${field}[${JSON.stringify(k)}] must be a non-negative number`,
      );
    }
    out[k] = v;
  }
  return out;
}

export function parseVerifyDayBaseline(raw: Uint8Array, where: string): VerifyDayBaseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    throw new StoreError(
      `${where}: verify baseline is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new StoreError(`${where}: verify baseline must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== VERIFY_DAY_FORMAT || obj.version !== VERIFY_DAY_VERSION) {
    throw new StoreError(
      `${where}: unsupported verify baseline format/version (${String(obj.format)} v${String(obj.version)})`,
    );
  }
  if (typeof obj.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(obj.day)) {
    throw new StoreError(`${where}: verify baseline missing valid day`);
  }
  const priv =
    typeof obj.privacy === "object" && obj.privacy !== null && !Array.isArray(obj.privacy)
      ? (obj.privacy as Record<string, unknown>)
      : {};
  return {
    format: VERIFY_DAY_FORMAT,
    version: VERIFY_DAY_VERSION,
    day: obj.day,
    run_id: String(obj.run_id ?? ""),
    staged_at: String(obj.staged_at ?? ""),
    normalizer_version:
      typeof obj.normalizer_version === "number" && Number.isInteger(obj.normalizer_version)
        ? obj.normalizer_version
        : 0,
    privacy: {
      collectIp: priv.collectIp === true,
      collectUserAgent: priv.collectUserAgent !== false,
      stripUrlQuery: priv.stripUrlQuery === true,
    },
    source_counts: parseCountMap(obj.source_counts ?? {}, "source_counts", where),
    explained_loss: parseCountMap(obj.explained_loss ?? {}, "explained_loss", where),
    expected_distinct: parseCountMap(obj.expected_distinct ?? {}, "expected_distinct", where),
  };
}

export async function readVerifyDayBaseline(
  store: ObjectStore,
  scope: ImportScope,
  day: string,
): Promise<VerifyDayBaseline | null> {
  const key = verifyDayKey(scope, day);
  const obj = await store.get(key);
  if (!obj) return null;
  return parseVerifyDayBaseline(obj.data, store.describe(key));
}

export async function writeVerifyDayBaseline(
  store: ObjectStore,
  scope: ImportScope,
  baseline: Omit<VerifyDayBaseline, "format" | "version">,
): Promise<string> {
  const key = verifyDayKey(scope, baseline.day);
  const payload: VerifyDayBaseline = {
    format: VERIFY_DAY_FORMAT,
    version: VERIFY_DAY_VERSION,
    ...baseline,
  };
  await store.put(key, `${JSON.stringify(payload, null, 2)}\n`, {
    contentType: "application/json",
  });
  return key;
}

export type AcquireRunLockResult =
  | { readonly acquired: true; readonly lock: ActiveRunLock }
  | { readonly acquired: false; readonly holder: ActiveRunLock };

function parseActiveRunLock(raw: Uint8Array, where: string): ActiveRunLock {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    throw new StoreError(
      `${where}: run lock is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new StoreError(`${where}: run lock must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== ACTIVE_RUN_LOCK_FORMAT || obj.version !== ACTIVE_RUN_LOCK_VERSION) {
    throw new StoreError(
      `${where}: unsupported run lock format/version (${String(obj.format)} v${String(obj.version)})`,
    );
  }
  return {
    format: ACTIVE_RUN_LOCK_FORMAT,
    version: ACTIVE_RUN_LOCK_VERSION,
    owner: String(obj.owner ?? ""),
    run_id: String(obj.run_id ?? ""),
    started_at: String(obj.started_at ?? ""),
    expires_at: String(obj.expires_at ?? ""),
  };
}

/**
 * Acquires (or refreshes if already owned by `owner`) the server-side import run lock using
 * conditional R2 writes (`If-None-Match: *` / `If-Match`). Takes over expired locks safely.
 */
export async function acquireRunLock(
  store: ObjectStore,
  input: {
    readonly owner: string;
    readonly runId: string;
    readonly now: Date;
    readonly ttlMs?: number;
  },
): Promise<AcquireRunLockResult> {
  const key = runLockKey();
  const ttlMs = input.ttlMs ?? DEFAULT_RUN_LOCK_TTL_MS;
  const nowMs = input.now.getTime();
  const nextLock: ActiveRunLock = {
    format: ACTIVE_RUN_LOCK_FORMAT,
    version: ACTIVE_RUN_LOCK_VERSION,
    owner: input.owner,
    run_id: input.runId,
    started_at: input.now.toISOString(),
    expires_at: new Date(nowMs + ttlMs).toISOString(),
  };
  const body = `${JSON.stringify(nextLock, null, 2)}\n`;

  for (let attempt = 1; attempt <= 4; attempt++) {
    const existing = await store.get(key);
    if (!existing) {
      try {
        await store.put(key, body, { ifNoneMatch: true, contentType: "application/json" });
        return { acquired: true, lock: nextLock };
      } catch (err) {
        if (err instanceof PreconditionFailed && attempt < 4) continue;
        throw err;
      }
    }

    let current: ActiveRunLock | null = null;
    try {
      current = parseActiveRunLock(existing.data, store.describe(key));
    } catch {
      // Treat corrupt lock object as expired so operators are never permanently wedged.
      current = null;
    }

    const expiresMs = current ? Date.parse(current.expires_at) : 0;
    const isExpired = !current || Number.isNaN(expiresMs) || expiresMs <= nowMs;
    const isSameOwner = current !== null && current.owner === input.owner;

    if (!isExpired && !isSameOwner && current) {
      return { acquired: false, holder: current };
    }

    const refreshed: ActiveRunLock =
      isSameOwner && current ? { ...nextLock, started_at: current.started_at } : nextLock;
    try {
      await store.put(key, `${JSON.stringify(refreshed, null, 2)}\n`, {
        ifMatch: existing.etag,
        contentType: "application/json",
      });
      return { acquired: true, lock: refreshed };
    } catch (err) {
      if (err instanceof PreconditionFailed && attempt < 4) continue;
      throw err;
    }
  }

  throw new StoreError(`failed to acquire import run lock ${store.describe(key)} after 4 attempts`);
}

/** Releases the server-side import run lock only if currently held by `owner`. */
export async function releaseRunLock(
  store: ObjectStore,
  owner: string,
): Promise<{ readonly released: boolean; readonly reason: "released" | "absent" | "not_owner" }> {
  const key = runLockKey();
  const existing = await store.get(key);
  if (!existing) return { released: false, reason: "absent" };

  let current: ActiveRunLock | null = null;
  try {
    current = parseActiveRunLock(existing.data, store.describe(key));
  } catch {
    return { released: false, reason: "not_owner" };
  }
  if (current.owner !== owner) {
    return { released: false, reason: "not_owner" };
  }

  // Expire atomically with If-Match before deleting so a concurrent takeover cannot have its
  // newly-written lock deleted unconditionally.
  const expired: ActiveRunLock = { ...current, expires_at: new Date(0).toISOString() };
  try {
    await store.put(key, `${JSON.stringify(expired, null, 2)}\n`, {
      ifMatch: existing.etag,
      contentType: "application/json",
    });
  } catch (err) {
    if (err instanceof PreconditionFailed) return { released: false, reason: "not_owner" };
    throw err;
  }
  if (store.delete) {
    await store.delete(key).catch(() => {});
  }
  return { released: true, reason: "released" };
}

export type RefreshRunLockResult =
  | { readonly refreshed: true; readonly lock: ActiveRunLock }
  | {
      readonly refreshed: false;
      readonly reason: "absent" | "not_owner" | "corrupt";
      readonly holder?: ActiveRunLock;
    };

/**
 * Verifies that `owner` still holds the active run lock and extends its `expires_at` using
 * wall-clock `now`. Never takes over another owner's lock.
 */
export async function refreshRunLock(
  store: ObjectStore,
  input: {
    readonly owner: string;
    readonly now: Date;
    readonly ttlMs?: number;
  },
): Promise<RefreshRunLockResult> {
  const key = runLockKey();
  const ttlMs = input.ttlMs ?? DEFAULT_RUN_LOCK_TTL_MS;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const existing = await store.get(key);
    if (!existing) return { refreshed: false, reason: "absent" };

    let current: ActiveRunLock;
    try {
      current = parseActiveRunLock(existing.data, store.describe(key));
    } catch {
      return { refreshed: false, reason: "corrupt" };
    }
    if (current.owner !== input.owner) {
      return { refreshed: false, reason: "not_owner", holder: current };
    }
    const next: ActiveRunLock = {
      ...current,
      expires_at: new Date(input.now.getTime() + ttlMs).toISOString(),
    };
    try {
      await store.put(key, `${JSON.stringify(next, null, 2)}\n`, {
        ifMatch: existing.etag,
        contentType: "application/json",
      });
      return { refreshed: true, lock: next };
    } catch (err) {
      if (err instanceof PreconditionFailed && attempt < 4) continue;
      throw err;
    }
  }
  throw new StoreError(`failed to refresh import run lock ${store.describe(key)} after 4 attempts`);
}
