/**
 * Where a command finds its Cloudflare target and credentials: flags for the account and the
 * bucket, the environment for everything. The API token is read only from the environment, never
 * from a flag (flags end up in shell history and process listings) or a file.
 */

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

export interface Target {
  readonly accountId: string;
  readonly bucket: string;
}

export interface TargetFlags {
  readonly "account-id"?: string | undefined;
  readonly bucket?: string | undefined;
}

/** Account and bucket; `extra` names checked first (e.g. the MCP Worker's BASIN_* names). */
export function resolveTarget(
  flags: TargetFlags,
  env: Env,
  extra: { account?: readonly string[]; bucket?: readonly string[] } = {},
): { target?: Target; missing: string[] } {
  const accountNames = [...(extra.account ?? []), ...ACCOUNT_ENV];
  const bucketNames = [...(extra.bucket ?? []), ...BUCKET_ENV];
  const accountId = flags["account-id"]?.trim() || first(env, accountNames);
  const bucket = flags.bucket?.trim() || first(env, bucketNames);
  const missing: string[] = [];
  if (!accountId) missing.push(`account: --account-id or ${accountNames.join(" / ")}`);
  if (!bucket) missing.push(`bucket: --bucket or ${bucketNames.join(" / ")}`);
  return accountId && bucket ? { target: { accountId, bucket }, missing } : { missing };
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
