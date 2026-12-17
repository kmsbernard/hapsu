/**
 * Where a command finds its Cloudflare target and credentials: flags for the account and the
 * bucket (or the instance, whose bucket has the instance's name), the environment for everything. The API token is read only from the environment, never
 * from a flag (flags end up in shell history and process listings) or a file.
 */

import { checkInstanceName } from "./cf/naming.ts";
import { UsageError } from "./io.ts";

type Env = Readonly<Record<string, string | undefined>>;

function first(env: Env, names: readonly string[]): string | undefined {
  for (const name of names) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return undefined;
}

export const ACCOUNT_ENV = ["CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID"] as const;
export const TOKEN_ENV = ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN"] as const;
export const BUCKET_ENV = ["HAPSU_BUCKET"] as const;
/** The instance name from the environment, as `hapsu import` reads it. */
export const INSTANCE_ENV = "HAPSU_INSTANCE";

export interface Target {
  readonly accountId: string;
  readonly bucket: string;
}

export interface TargetFlags {
  readonly "account-id"?: string | undefined;
  readonly bucket?: string | undefined;
  /** Hapsu instance: its bucket is the instance name (no API call). */
  readonly name?: string | undefined;
}

/**
 * Account and bucket; `extra` names checked first (e.g. the MCP Worker's BASIN_* names).
 *
 * Bucket order: `--name`, `--bucket`, the bucket variables, then `HAPSU_INSTANCE`.
 */
export function resolveTarget(
  flags: TargetFlags,
  env: Env,
  extra: { account?: readonly string[]; bucket?: readonly string[] } = {},
): { target?: Target; missing: string[] } {
  const accountNames = [...(extra.account ?? []), ...ACCOUNT_ENV];
  const bucketNames = [...(extra.bucket ?? []), ...BUCKET_ENV];
  const accountId = flags["account-id"]?.trim() || first(env, accountNames);
  const bucket = resolveBucket(flags, env, bucketNames);
  const missing: string[] = [];
  if (!accountId) missing.push(`account: --account-id or ${accountNames.join(" / ")}`);
  if (!bucket)
    missing.push(`bucket: --name, --bucket, ${bucketNames.join(" / ")} or ${INSTANCE_ENV}`);
  return accountId && bucket ? { target: { accountId, bucket }, missing } : { missing };
}

/**
 * `--name` with `--bucket` is a usage error. Checked on presence, not value, so an empty
 * `--name "$UNSET"` never falls back to another bucket. Commands that need no target (offline
 * tools) call this alone.
 */
export function checkTargetFlags(flags: TargetFlags): void {
  if (flags.name !== undefined && flags.bucket !== undefined)
    throw new UsageError("use --name or --bucket, not both");
}

function resolveBucket(
  flags: TargetFlags,
  env: Env,
  bucketNames: readonly string[],
): string | undefined {
  checkTargetFlags(flags);
  if (flags.name !== undefined) return checkInstanceName(flags.name);
  if (flags.bucket !== undefined) {
    const bucket = flags.bucket.trim();
    if (!bucket) throw new UsageError("--bucket needs a bucket name");
    return bucket;
  }
  // A bucket variable keeps its precedence; HAPSU_INSTANCE is only the fallback.
  const envBucket = first(env, bucketNames);
  if (envBucket) return envBucket;
  const envInstance = env[INSTANCE_ENV]?.trim();
  return envInstance ? checkInstanceName(envInstance) : undefined;
}

export function resolveToken(env: Env, extra: readonly string[] = []): string | undefined {
  return first(env, [...extra, ...TOKEN_ENV]);
}

export function missingError(missing: readonly string[]): UsageError {
  return new UsageError(
    `missing configuration:\n${missing.map((m) => `  - ${m}`).join("\n")}\n` +
      "Set them in the environment (never in a file committed to a repository).",
  );
}
