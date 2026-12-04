/**
 * Credentials, account and the read-only preflight shared by `cf init`, `status` and
 * `teardown`.
 *
 * Three tokens, read from environment variables (or pasted without echo during guided
 * `hapsu cf init`, never stored on disk or passed as CLI flags):
 *
 *   CLOUDFLARE_API_TOKEN / CF_API_TOKEN   deploy token. Used by this CLI and Wrangler to create
 *                                         and delete resources. Never stored in a Worker.
 *   HAPSU_DATA_TOKEN                      R2 Admin Read & Write + Basin Catalog write. Stored in
 *                                         the two sinks, the catalog maintenance settings and
 *                                         the cleanup Worker (HAPSU_CATALOG_TOKEN).
 *   HAPSU_SQL_TOKEN (optional)            Basin SQL read + Basin Catalog read + R2 storage, the
 *                                         narrowest token Basin SQL accepts. Stored in the MCP
 *                                         Worker (BASIN_SQL_TOKEN). Default: HAPSU_DATA_TOKEN.
 *
 * The ingest Worker receives none of them. `--single-token` reuses the deploy token as the
 * data and SQL token (what provision.py does); it is an explicit opt-in because the deploy
 * token can then be read by anyone who can run code in the MCP or cleanup Worker.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { ACCOUNT_ENV, TOKEN_ENV } from "../config.ts";
import { type CfDeps, type Io, UsageError } from "../io.ts";
import { fetchWithRetry, type RetryDeps } from "../net.ts";
import { CF_API, CloudflareApi } from "./api.ts";
import { TABLES } from "./naming.ts";
import type { DeploySource } from "./source.ts";
import { createPromptUi } from "./ui.ts";
import { spawnWrangler, type WranglerRunner } from "./wrangler.ts";

export const DATA_TOKEN_ENV = "HAPSU_DATA_TOKEN";
export const SQL_TOKEN_ENV = "HAPSU_SQL_TOKEN";
export const ANALYTICS_TOKEN_ENV = "HAPSU_ANALYTICS_TOKEN";

export interface Tokens {
  readonly deploy: string;
  readonly data: string;
  readonly sql: string;
  /** Optional Account Analytics Read token for GraphQL metrics (`cf status`); defaults to deploy. */
  readonly analytics: string;
  readonly single: boolean;
}

export function envValue(env: Io["env"], names: readonly string[]): string | undefined {
  for (const n of names) {
    const v = env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

export function resolveTokens(
  env: Io["env"],
  options: { singleToken: boolean; needData: boolean },
): Tokens {
  const deploy = envValue(env, TOKEN_ENV);
  if (!deploy) {
    throw new UsageError(
      `missing deploy token: set ${TOKEN_ENV.join(" or ")} (an API token; see hapsu cf --help for its permissions)`,
    );
  }
  const data = envValue(env, [DATA_TOKEN_ENV]);
  if (!data && options.needData && !options.singleToken) {
    throw new UsageError(
      `missing ${DATA_TOKEN_ENV}: the R2 Admin Read & Write token the sinks and the cleanup Worker use ` +
        "(dashboard: R2 > Manage API tokens). To reuse the deploy token for everything, pass " +
        "--single-token (it is then stored in the MCP and cleanup Workers).",
    );
  }
  const dataToken = data ?? deploy;
  return {
    deploy,
    data: dataToken,
    sql: envValue(env, [SQL_TOKEN_ENV]) ?? dataToken,
    analytics: envValue(env, [ANALYTICS_TOKEN_ENV]) ?? deploy,
    single: !data,
  };
}

export interface CloudflareAccount {
  readonly id: string;
  readonly name?: string;
}

export function explicitAccountId(flag: string | undefined, env: Io["env"]): string | undefined {
  return flag?.trim() || envValue(env, ACCOUNT_ENV);
}

async function listAccountsWithStatus(
  token: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<{ readonly status: number; readonly accounts: CloudflareAccount[] }> {
  const result = await fetchWithRetry(
    (signal) =>
      fetchImpl(`${CF_API}/accounts?per_page=50`, {
        signal,
        headers: { authorization: `Bearer ${token}` },
      }),
    { idempotent: true, secrets: [token], ...retry },
  ).catch(() => null);
  const res = result?.response ?? null;
  const status = res?.status ?? 0;
  const body =
    res && status === 200
      ? ((await res.json().catch(() => null)) as {
          result?: { id?: string; name?: string }[];
        } | null)
      : null;
  const accounts = (body?.result ?? [])
    .filter((a): a is { id: string; name?: string } => typeof a.id === "string" && a.id.length > 0)
    .map((a) => ({
      id: a.id,
      ...(typeof a.name === "string" && a.name.trim() ? { name: a.name.trim() } : {}),
    }));
  return { status, accounts };
}

export async function listAccounts(
  token: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<CloudflareAccount[]> {
  return (await listAccountsWithStatus(token, fetchImpl, retry)).accounts;
}

export interface ResolveAccountOptions extends RetryDeps {
  /** Interactive picker invoked when the token sees multiple accounts. */
  readonly pick?: (accounts: readonly CloudflareAccount[]) => Promise<string>;
}

export async function resolveAccount(
  flag: string | undefined,
  env: Io["env"],
  token: string,
  fetchImpl: typeof fetch,
  options: ResolveAccountOptions = {},
): Promise<string> {
  const given = explicitAccountId(flag, env);
  if (given) return given;
  const { status, accounts } = await listAccountsWithStatus(token, fetchImpl, options);
  if (accounts.length === 1) return (accounts[0] as CloudflareAccount).id;
  if (accounts.length > 1 && options.pick) return await options.pick(accounts);
  if (status > 0 && status !== 200) {
    throw new UsageError(
      `Cloudflare rejected this token (HTTP ${status} listing accounts): check that you copied the full API token value, or pass --account-id if the token is scoped without account listing`,
    );
  }
  throw new UsageError(
    `cannot pick the Cloudflare account (${accounts.length} visible to the token): pass --account-id or set ${ACCOUNT_ENV.join(" / ")}`,
  );
}

export function deps(io: Io): Required<Omit<CfDeps, "s3Endpoint">> & Pick<CfDeps, "s3Endpoint"> {
  const d = io.cf ?? {};
  return {
    wrangler: d.wrangler ?? ((command, creds) => spawnWrangler(command, creds, io.env)),
    dockerAvailable: d.dockerAvailable ?? dockerInfo,
    randomBytes: d.randomBytes ?? ((n) => new Uint8Array(randomBytes(n))),
    cwd: d.cwd ?? process.cwd(),
    ui: d.ui ?? createPromptUi,
    openBrowser: d.openBrowser ?? openUrlInBrowser,
    ...(d.s3Endpoint ? { s3Endpoint: d.s3Endpoint } : {}),
  };
}

function isAllowedDashboardUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "dash.cloudflare.com";
  } catch {
    return false;
  }
}

function openUrlInBrowser(url: string): Promise<boolean> {
  if (!isAllowedDashboardUrl(url)) return Promise.resolve(false);
  // Shell-free argv on all platforms (`rundll32` avoids cmd.exe splitting `&` in query strings).
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (ok) child.unref();
        resolve(ok);
      };
      child.once("error", () => done(false));
      // Catch immediate launcher failures (e.g. xdg-open with no DISPLAY on headless Linux).
      child.once("exit", (code) => done(code === 0));
      child.once("spawn", () => {
        timer = setTimeout(() => done(true), 300);
        timer.unref();
      });
    } catch {
      resolve(false);
    }
  });
}

function dockerInfo(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("docker", ["info"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  /** What to grant or do when the check fails. */
  readonly fix: string;
  readonly detail?: string;
}

export async function verifyToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<string> {
  for (const url of [
    `${CF_API}/accounts/${accountId}/tokens/verify`,
    `${CF_API}/user/tokens/verify`,
  ]) {
    const result = await fetchWithRetry(
      (signal) => fetchImpl(url, { signal, headers: { authorization: `Bearer ${token}` } }),
      { idempotent: true, secrets: [token, accountId], ...retry },
    ).catch(() => null);
    const res = result?.response ?? null;
    if (!res) continue;
    const body = (await res.json().catch(() => null)) as { result?: { status?: string } } | null;
    if (res.status === 200) return body?.result?.status ?? "unknown";
  }
  return "invalid";
}

/** Read-only permission probes for the deploy token. Shared by preflight and guided D8 verification. */
export async function checkDeployToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<Check[]> {
  const checks: Check[] = [];
  const deployApi = new CloudflareApi(token, accountId, fetchImpl, retry);
  const status = await verifyToken(token, accountId, fetchImpl, retry);
  checks.push({
    name: "deploy token is valid",
    ok: status === "active",
    fix: "use an active API token for this account (CLOUDFLARE_API_TOKEN)",
    detail: `status ${status}`,
  });
  if (status === "active") {
    const probes: [string, string, string][] = [
      ["R2 buckets", "/r2/buckets?per_page=1", "Account > Workers R2 Storage > Edit"],
      ["Basin Catalog", "/r2-catalog", "Account > Workers R2 Data Catalog (Basin Catalog) > Edit"],
      ["Pipelines", "/pipelines/v1/streams?per_page=1", "Account > Pipelines > Edit"],
      ["Workers scripts", "/workers/scripts", "Account > Workers Scripts > Edit"],
      ["Workflows", "/workflows?per_page=1", "Account > Workers Scripts > Edit (covers Workflows)"],
      [
        "Durable Objects",
        "/workers/durable_objects/namespaces?per_page=1",
        "Account > Workers Scripts > Edit (covers Durable Objects)",
      ],
      ["Containers", "/containers/applications", "Account > Containers > Edit"],
    ];
    const results = await Promise.all(probes.map(([, path]) => deployApi.raw("GET", path)));
    probes.forEach(([name, , permission], i) => {
      const s = results[i]?.status ?? 0;
      checks.push({
        name: `deploy token: ${name}`,
        ok: s === 200,
        fix: `grant ${permission}`,
        detail: `HTTP ${s}`,
      });
    });
    const sub =
      results[3]?.status === 200 ? await deployApi.workersSubdomain().catch(() => null) : null;
    checks.push({
      name: "workers.dev subdomain registered",
      ok: sub !== null,
      fix: "open Workers & Pages in the dashboard once to register the account's workers.dev subdomain",
    });
  }
  return checks;
}

/** Read-only permission probes for HAPSU_DATA_TOKEN. Shared by preflight and guided D8 verification. */
export async function checkDataToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<Check[]> {
  const checks: Check[] = [];
  const dataStatus = await verifyToken(token, accountId, fetchImpl, retry);
  checks.push({
    name: `${DATA_TOKEN_ENV} is valid`,
    ok: dataStatus === "active",
    fix: `set ${DATA_TOKEN_ENV} to an active R2 Admin Read & Write token`,
    detail: `status ${dataStatus}`,
  });
  if (dataStatus === "active") {
    const dataApi = new CloudflareApi(token, accountId, fetchImpl, retry);
    for (const [name, path, permission] of [
      ["R2 storage", "/r2/buckets?per_page=1", "Workers R2 Storage > Edit (R2 Admin Read & Write)"],
      ["Basin Catalog", "/r2-catalog", "Workers R2 Data Catalog (Basin Catalog) > Edit"],
    ] as const) {
      const s = (await dataApi.raw("GET", path)).status;
      checks.push({
        name: `${DATA_TOKEN_ENV}: ${name}`,
        ok: s === 200,
        fix: `grant ${permission}`,
        detail: `HTTP ${s}`,
      });
    }
  }
  return checks;
}

/** Read-only verification for HAPSU_SQL_TOKEN. Shared by preflight and guided D8 verification. */
export async function checkSqlToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<Check[]> {
  const checks: Check[] = [];
  const sqlStatus = await verifyToken(token, accountId, fetchImpl, retry);
  checks.push({
    name: `${SQL_TOKEN_ENV} is valid`,
    ok: sqlStatus === "active",
    fix: `set ${SQL_TOKEN_ENV} to an active token with Basin SQL Read, Basin Catalog Read and R2 storage access`,
    detail: `status ${sqlStatus}`,
  });
  if (sqlStatus === "active") {
    const sqlApi = new CloudflareApi(token, accountId, fetchImpl, retry);
    for (const [name, path, permission] of [
      ["R2 storage", "/r2/buckets?per_page=1", "Workers R2 Storage > Read"],
      ["Basin Catalog", "/r2-catalog", "Workers R2 Data Catalog (Basin Catalog) > Read"],
    ] as const) {
      const s = (await sqlApi.raw("GET", path)).status;
      checks.push({
        name: `${SQL_TOKEN_ENV}: ${name}`,
        ok: s === 200,
        fix: `grant ${permission}`,
        detail: `HTTP ${s}`,
      });
    }
  }
  return checks;
}

export interface PreflightTokenChecks {
  readonly deploy?: readonly Check[];
  readonly data?: readonly Check[];
  readonly sql?: readonly Check[];
}

/**
 * Read-only checks before anything is created. Each probe is a GET that needs the same
 * permission group as the writes init makes; Cloudflare offers no way to test a write
 * permission without writing, so a token with only Read on a group passes here and fails at
 * that group's first create, with Wrangler's message.
 */
export async function preflight(options: {
  tokens: Tokens;
  accountId: string;
  fetch: typeof fetch;
  source?: DeploySource;
  dockerAvailable?: () => Promise<boolean>;
  retry?: RetryDeps;
  /** Already-executed token checks (from guided D8 verification) to avoid redundant probes. */
  preverified?: PreflightTokenChecks;
}): Promise<{ ok: boolean; checks: Check[] }> {
  const { tokens, accountId, preverified } = options;
  const retry = options.retry ?? {};
  const checks: Check[] = [];

  checks.push(
    ...(preverified?.deploy ??
      (await checkDeployToken(tokens.deploy, accountId, options.fetch, retry))),
  );
  if (!tokens.single) {
    checks.push(
      ...(preverified?.data ??
        (await checkDataToken(tokens.data, accountId, options.fetch, retry))),
    );
  }
  if (tokens.sql !== tokens.data) {
    checks.push(
      ...(preverified?.sql ?? (await checkSqlToken(tokens.sql, accountId, options.fetch, retry))),
    );
  }

  if (options.source) {
    const source = options.source;
    const schemas = TABLES.filter((t) => !existsSync(source.schemaFile(t)));
    checks.push({
      name: "stream schema files present",
      ok: schemas.length === 0,
      fix: "run `pnpm generate` in the checkout",
      ...(schemas.length ? { detail: `missing ${schemas.join(", ")}` } : {}),
    });
    if (source.needsDocker && options.dockerAvailable) {
      checks.push({
        name: "Docker is running (builds the cleanup container image)",
        ok: await options.dockerAvailable(),
        fix: "start Docker (or a Docker-compatible engine); `docker info` must succeed",
      });
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export function formatChecks(checks: readonly Check[]): string {
  return checks
    .map(
      (c) =>
        `  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? ` (${c.detail})` : ""}${c.ok ? "" : `\n       fix: ${c.fix}`}`,
    )
    .join("\n");
}

export type { WranglerRunner };
