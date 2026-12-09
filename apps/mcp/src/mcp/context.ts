import type { Env } from "../env.ts";
import { quarantineStoreFromNamespace } from "../quarantine/index.ts";
import { basinSqlClientFromEnv } from "../sql/basin.ts";
import type { QueryEngine, QueryError, Result } from "../sql/engine.ts";
import { maxScanBytesFromEnv } from "../sql/guarded.ts";
import type { ToolContext } from "../tools/types.ts";

export const DEFAULT_NAMESPACE = "hapsu";

/**
 * Engine for a deployment whose Basin secrets are missing: every query fails as `auth`, which
 * the tools report as "tell the operator". get_schema runs no query, so it still answers.
 */
function unconfiguredEngine(message: string): QueryEngine {
  const fail = async (): Promise<Result<never, QueryError>> => ({
    ok: false,
    error: { kind: "auth", message, retryable: false },
  });
  return { explain: fail, query: fail };
}

/** ToolContext for one request, from Worker secrets and vars. */
export function toolContextFromEnv(env: Env, signal?: AbortSignal): ToolContext {
  let engine: QueryEngine;
  try {
    engine = basinSqlClientFromEnv(env);
  } catch (err) {
    // The message names the missing secrets, never their values.
    engine = unconfiguredEngine(err instanceof Error ? err.message : String(err));
  }
  const defaultProjectId = env.DEFAULT_PROJECT_ID?.trim();
  const quarantineStore = env.QUARANTINE_COUNTERS
    ? quarantineStoreFromNamespace(env.QUARANTINE_COUNTERS)
    : undefined;
  return {
    engine,
    namespace: env.HAPSU_NAMESPACE?.trim() || DEFAULT_NAMESPACE,
    ...(defaultProjectId ? { defaultProjectId } : {}),
    maxScanBytes: maxScanBytesFromEnv(env),
    now: () => new Date(),
    ...(signal ? { signal } : {}),
    ...(quarantineStore ? { quarantineStore } : {}),
  };
}
