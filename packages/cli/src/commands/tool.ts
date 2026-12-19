/**
 * `hapsu tool list` / `hapsu tool call`: the MCP tools from a terminal, through the same
 * ToolRegistry, SQL guard and EXPLAIN scan limit as the hapsu-mcp Worker (brief 6.5). Output is
 * the tool's envelope, unchanged, so this is also the harness golden tests drive.
 */

import { parseArgs } from "node:util";
import { BasinSqlClient } from "@hapsu/mcp/src/sql/basin.ts";
import type { QueryEngine, QueryError, QueryOptions, Result } from "@hapsu/mcp/src/sql/engine.ts";
import { maxScanBytesFromEnv } from "@hapsu/mcp/src/sql/guarded.ts";
import {
  createToolRegistry,
  type ToolContext,
  type ToolResponse,
} from "@hapsu/mcp/src/tools/index.ts";
import { checkTargetFlags, missingError, resolveTarget, resolveToken } from "../config.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, redacting, UsageError } from "../io.ts";
import {
  backoffDelayMs,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_ELAPSED_MS,
  describeNetworkError,
} from "../net.ts";
import { table } from "../text.ts";

export const TOOL_HELP = `Usage:
  hapsu tool list [--pretty]
  hapsu tool call <tool> [<json-args> | -] [options]

Runs the hapsu-mcp tools (get_schema, run_sql, list_events, list_property_keys,
resolve_identity, get_user_timeline, get_status, list_projects, render_chart,
metric_timeseries, funnel)
against your data with the Worker's registry, SQL guard and scan-byte limit. Prints the
tool's result envelope as JSON; --pretty prints it as text.

Arguments:
  <tool>                 Tool name (see: hapsu tool list).
  <json-args>            Tool input as a JSON object, e.g. '{"days": 7}'. "-" reads it from
                         stdin. Default {}.

Options:
      --pretty           Readable text instead of JSON.
      --project <id>     Default project_id for convenience tools (Worker: defaultProjectId).
      --namespace <ns>   Catalog namespace (or HAPSU_NAMESPACE; default hapsu).
      --max-scan-bytes <n>
                         EXPLAIN scan-byte ceiling (or MAX_SCAN_BYTES; default 200 GB, as the
                         Worker).
      --now <iso>        Fix the clock for time windows (reproducible output).
      --account-id <id>  Cloudflare account ID (or BASIN_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID /
                         CF_ACCOUNT_ID).
      --name <instance>  Hapsu instance (its bucket; or --bucket / BASIN_BUCKET / HAPSU_BUCKET;
                         or HAPSU_INSTANCE).
      --bucket <name>    R2 bucket with the catalog (or BASIN_BUCKET / HAPSU_BUCKET).
  -h, --help             Show this help.

Credentials (environment only): BASIN_SQL_TOKEN / CLOUDFLARE_API_TOKEN / CF_API_TOKEN, a
token with R2 SQL read access. get_schema and tool list need none.

Exit status: 0 the tool succeeded, 1 the tool returned an error envelope, 2 usage or
configuration error.
`;

const OPTIONS = {
  pretty: { type: "boolean" },
  project: { type: "string" },
  namespace: { type: "string" },
  "max-scan-bytes": { type: "string" },
  now: { type: "string" },
  "account-id": { type: "string" },
  bucket: { type: "string" },
  name: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** Tools that run no SQL, so they need no credentials. */
const OFFLINE_TOOLS = new Set(["get_schema"]);

const offlineEngine: QueryEngine = {
  explain: () => Promise.reject(new Error("no query engine configured")),
  query: () => Promise.reject(new Error("no query engine configured")),
};

export async function tool(args: readonly string[], rawIo: Io): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values: flags, positionals } = parsed;
  const [sub, ...rest] = positionals;
  if (flags.help || sub === undefined) {
    rawIo.stdout(TOOL_HELP);
    return flags.help ? EXIT_OK : EXIT_USAGE;
  }
  checkTargetFlags(flags);
  const registry = createToolRegistry();

  if (sub === "list") {
    if (rest.length > 0) throw new UsageError("tool list takes no arguments");
    const listing = registry.list();
    if (flags.pretty) {
      const rows = listing.map((t) => [
        t.name,
        t.cacheTtlSeconds === null ? "-" : `${t.cacheTtlSeconds}s`,
        firstSentence(t.description),
      ]);
      rawIo.stdout(`${table([["TOOL", "CACHE", "DESCRIPTION"], ...rows])}\n`);
    } else {
      rawIo.stdout(`${JSON.stringify(listing, null, 2)}\n`);
    }
    return EXIT_OK;
  }
  if (sub !== "call") throw new UsageError(`unknown tool subcommand "${sub}" (use list or call)`);

  const [name, rawInput, ...extra] = rest;
  if (name === undefined) throw new UsageError("missing <tool> (see: hapsu tool list)");
  if (extra.length > 0) throw new UsageError("pass the tool input as one JSON argument (quote it)");
  const input = parseInput(rawInput === "-" ? await rawIo.readStdin() : (rawInput ?? "{}"));

  const env = rawIo.env;
  const namespace = flags.namespace?.trim() || env.HAPSU_NAMESPACE?.trim() || "hapsu";
  const maxScanBytes = parseMaxScan(flags["max-scan-bytes"], env);
  const now = parseNow(flags.now);

  let engine = offlineEngine;
  let io = rawIo;
  if (!OFFLINE_TOOLS.has(name) && registry.get(name)) {
    const { target, missing } = resolveTarget(flags, env, {
      account: ["BASIN_ACCOUNT_ID"],
      bucket: ["BASIN_BUCKET"],
    });
    const token = resolveToken(env, ["BASIN_SQL_TOKEN"]);
    if (!token)
      missing.push(
        "token: BASIN_SQL_TOKEN / CLOUDFLARE_API_TOKEN / CF_API_TOKEN (environment only)",
      );
    if (!target || !token) throw missingError(missing);
    io = redacting(rawIo, { token, account: target.accountId });
    const config = { ...target, token };
    const baseEngine = rawIo.createEngine
      ? rawIo.createEngine(config)
      : new BasinSqlClient({
          ...config,
          fetch: enrichFetchError(rawIo.fetch, [token, target.accountId]),
        });
    engine = retryingEngine(baseEngine, rawIo);
  }

  const ctx: ToolContext = {
    engine,
    namespace,
    maxScanBytes,
    quarantineUnavailableReason:
      "not available from the CLI (the counters live in the ingest Worker); call get_status through the MCP server to see them",
    now: now ? () => now : () => rawIo.now(),
    ...(flags.project !== undefined ? { defaultProjectId: flags.project } : {}),
  };
  const response = await registry.call(name, input, ctx);
  io.stdout(flags.pretty ? formatPretty(response) : `${JSON.stringify(response, null, 2)}\n`);
  return response.ok ? EXIT_OK : EXIT_FAILED;
}

function parseInput(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new UsageError(
      `tool input is not JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UsageError("tool input must be a JSON object, e.g. '{}'");
  }
  return value;
}

function parseMaxScan(flag: string | undefined, env: Io["env"]): number {
  if (flag === undefined)
    return maxScanBytesFromEnv({
      ...(env.MAX_SCAN_BYTES ? { MAX_SCAN_BYTES: env.MAX_SCAN_BYTES } : {}),
    });
  const n = Number(flag.trim());
  if (!/^\d+$/.test(flag.trim()) || !Number.isSafeInteger(n) || n <= 0) {
    throw new UsageError("--max-scan-bytes must be a positive integer");
  }
  return n;
}

function parseNow(flag: string | undefined): Date | undefined {
  if (flag === undefined) return undefined;
  const d = new Date(flag);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(flag) || Number.isNaN(d.getTime())) {
    throw new UsageError("--now must be an ISO 8601 timestamp, e.g. 2026-11-29T00:00:00Z");
  }
  return d;
}

function firstSentence(text: string): string {
  const s = text.split(/(?<=\.)\s/)[0] ?? text;
  return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "string") return v.replace(/[\t\n\r]/g, " ");
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Text rendering of an envelope. Deterministic for a deterministic envelope. */
export function formatPretty(res: ToolResponse): string {
  const out: string[] = [];
  if (!res.ok) {
    out.push(`${res.tool}: error ${res.error.code}${res.error.retryable ? " (retryable)" : ""}`);
    out.push(`  ${res.error.message}`);
    out.push(`hint: ${res.error.hint}`);
    for (const issue of res.error.issues ?? []) out.push(`  - [${issue.code}] ${issue.message}`);
    if (res.error.details) out.push(`details: ${JSON.stringify(res.error.details)}`);
    if (res.query) out.push(`sql (${res.query.stage ?? "built"}):`, indent(res.query.sql));
    return `${out.join("\n")}\n`;
  }
  const rows = res.format === "tsv" ? null : (res.rows ?? []);
  if (rows) {
    out.push(
      res.columns.length > 0
        ? table([[...res.columns], ...rows.map((r) => r.map(cell))])
        : "(no columns)",
    );
  } else {
    out.push(res.tsv ?? "");
  }
  out.push(
    `(${res.row_count} row${res.row_count === 1 ? "" : "s"}${res.truncated ? ", truncated" : ""})`,
  );
  if (res.data) out.push(`data: ${JSON.stringify(res.data, null, 2)}`);
  for (const w of res.warnings) out.push(`warning [${w.code}]: ${w.message}`);
  for (const n of res.notes ?? []) out.push(`note: ${n}`);
  if (res.query) {
    const q = res.query;
    out.push(
      `query: ${q.elapsed_ms} ms, scanned ${q.bytes_scanned ?? "?"} bytes in ${q.files_scanned ?? "?"} files (estimate ${q.estimated_bytes ?? "?"} bytes)`,
      indent(q.sql),
    );
  }
  return `${out.join("\n")}\n`;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
}

/**
 * Enriches network exceptions thrown by `fetch` with root-cause details (`cause.code` and
 * per-address errors) before `BasinSqlClient` stringifies `err.message`, without altering
 * `AbortError` or leaking tokens/account IDs.
 */
function enrichFetchError(fetchImpl: typeof fetch, secrets: readonly string[]): typeof fetch {
  return async (input, init) => {
    try {
      return await fetchImpl(input, init);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      const detail = describeNetworkError(err, secrets);
      const wrapped = new TypeError(detail, { cause: err });
      if (err instanceof Error && err.name) wrapped.name = err.name;
      throw wrapped;
    }
  };
}

function isRetryableQueryError(error: QueryError): boolean {
  // Retry transient network errors (`status === undefined`) and retryable upstream HTTP responses
  // (429 / 5xx). Do not retry `kind: "timeout"` (30 s query timeout / 504) so an expensive query
  // is not re-scanned repeatedly.
  return error.retryable && error.kind === "upstream";
}

/**
 * Wraps a read-only `QueryEngine` to retry transient upstream/network errors (`retryable: true`)
 * inside the CLI without touching the query track's `BasinSqlClient`.
 */
function retryingEngine(engine: QueryEngine, io: Io): QueryEngine {
  const runWithRetry = async <T>(
    op: (options?: QueryOptions) => Promise<Result<T, QueryError>>,
    options?: QueryOptions,
  ): Promise<Result<T, QueryError>> => {
    const startedAt = io.now().getTime();
    for (let attempt = 1; ; attempt++) {
      const res = await op(options);
      if (
        res.ok ||
        options?.signal?.aborted ||
        !isRetryableQueryError(res.error) ||
        attempt >= DEFAULT_MAX_ATTEMPTS
      ) {
        if (!res.ok && attempt > 1) {
          return {
            ok: false,
            error: {
              ...res.error,
              message: `${res.error.message} (after ${attempt} attempts)`,
            },
          };
        }
        return res;
      }
      const delayMs = backoffDelayMs(attempt - 1);
      if (io.now().getTime() - startedAt + delayMs > DEFAULT_MAX_ELAPSED_MS) {
        return attempt > 1
          ? {
              ok: false,
              error: {
                ...res.error,
                message: `${res.error.message} (after ${attempt} attempts)`,
              },
            }
          : res;
      }
      await io.sleep(delayMs);
    }
  };

  return {
    explain: (sql, options) => runWithRetry((opts) => engine.explain(sql, opts), options),
    query: (sql, options) => runWithRetry((opts) => engine.query(sql, opts), options),
  };
}
