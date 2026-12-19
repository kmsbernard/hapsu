/**
 * Credentials, account and the read-only preflight shared by `init`, `status` and
 * `teardown`.
 *
 * Three tokens, read from environment variables (or OS keychain / guided paste for the Deploy
 * token, never silently written to disk or passed as CLI flags):
 *
 *   CLOUDFLARE_API_TOKEN / CF_API_TOKEN   deploy token. Used by this CLI and Wrangler to create
 *                                         and delete resources. Never stored in a Worker.
 *   HAPSU_DATA_TOKEN                      R2 Storage + Data Catalog write, R2 SQL read. Stored in
 *                                         the two sinks, the catalog maintenance settings and
 *                                         the jobs Worker (HAPSU_CATALOG_TOKEN).
 *   HAPSU_SQL_TOKEN (optional)            Basin SQL read + Basin Catalog read + R2 storage, the
 *                                         narrowest token Basin SQL accepts. Stored in the MCP
 *                                         Worker (BASIN_SQL_TOKEN). Default: HAPSU_DATA_TOKEN.
 *
 * The ingest Worker receives none of them. `--single-token` reuses the deploy token as the
 * data and SQL token (what provision.py does); it is an explicit opt-in because the deploy
 * token can then be read by anyone who can run code in the MCP or jobs Worker.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { ACCOUNT_ENV, TOKEN_ENV } from "../config.ts";
import { isPrivateOrLocalHost } from "../import/posthog-client.ts";
import { type CfDeps, type Io, UsageError } from "../io.ts";
import { fetchWithRetry, type RetryDeps } from "../net.ts";
import {
  ApiError,
  CF_API,
  CloudflareApi,
  extractEnvelopeErrorCodes,
  formatEnvelopeErrors,
  hasWorkersPaidSubscription,
} from "./api.ts";
import {
  type BlockerCode,
  classifyProbeError,
  DATA_TOKEN_PERMISSIONS,
  dataTokenTemplateUrl,
  type TokenScope,
} from "./blockers.ts";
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
  /** Optional Account Analytics Read token for GraphQL metrics (`hapsu status`); defaults to deploy. */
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
      `missing deploy token: set ${TOKEN_ENV.join(" or ")} (an API token; see hapsu init --help for its permissions)`,
    );
  }
  const data = envValue(env, [DATA_TOKEN_ENV]);
  if (!data && options.needData && !options.singleToken) {
    throw new UsageError(
      `missing ${DATA_TOKEN_ENV}: the token the sinks and the jobs Worker use, an account API token with ` +
        "Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read (an existing R2 Admin " +
        "Read & Write token also works). To reuse the deploy token for everything (evaluation only), pass " +
        "--single-token (stores deploy token, including Billing Read and Access Edit if granted, in sinks, MCP and jobs Workers).",
    );
  }
  const dataToken = data ?? deploy;
  return {
    deploy,
    data: dataToken,
    sql: envValue(env, [SQL_TOKEN_ENV]) ?? dataToken,
    analytics: envValue(env, [ANALYTICS_TOKEN_ENV]) ?? deploy,
    single: !data || data === deploy,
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
    // The status travels as the cause, so a report can tell an outage from a rejected token (#295).
    const cause = new ApiError(`GET /accounts: HTTP ${status}`, status, [], "GET /accounts");
    if (status >= 500) {
      throw new UsageError(
        `Cloudflare could not list accounts (HTTP ${status}): retry later, or pass --account-id`,
        { cause },
      );
    }
    throw new UsageError(
      `Cloudflare rejected this token (HTTP ${status} listing accounts): check that you copied the full API token value, or pass --account-id if the token is scoped without account listing`,
      { cause },
    );
  }
  throw new UsageError(
    `cannot pick the Cloudflare account (${accounts.length} visible to the token): pass --account-id or set ${ACCOUNT_ENV.join(" / ")}`,
  );
}

export function deps(
  io: Io,
): Required<Omit<CfDeps, "s3Endpoint" | "keychain" | "configDir" | "platform">> &
  Pick<CfDeps, "s3Endpoint" | "keychain" | "configDir" | "platform"> {
  const d = io.cf ?? {};
  return {
    wrangler: d.wrangler ?? ((command, creds) => spawnWrangler(command, creds, io.env)),
    dockerAvailable: d.dockerAvailable ?? dockerInfo,
    randomBytes: d.randomBytes ?? ((n) => new Uint8Array(randomBytes(n))),
    cwd: d.cwd ?? process.cwd(),
    ui: d.ui ?? createPromptUi,
    openBrowser: d.openBrowser ?? openUrlInBrowser,
    ...(d.s3Endpoint ? { s3Endpoint: d.s3Endpoint } : {}),
    ...(d.keychain ? { keychain: d.keychain } : {}),
    ...(d.configDir !== undefined ? { configDir: d.configDir } : {}),
    ...(d.platform !== undefined ? { platform: d.platform } : {}),
  };
}

const ALLOWED_BROWSER_HOSTS = new Set([
  "dash.cloudflare.com",
  "us.posthog.com",
  "eu.posthog.com",
  "app.posthog.com",
]);

/**
 * Validates and normalizes URLs that `openUrlInBrowser` may pass to the OS launcher:
 * - Always rejects control characters/newlines, non-HTTPS schemes, embedded credentials, and
 *   loopback/RFC 1918/private/local/internal hosts.
 * - Always permits `https://dash.cloudflare.com` and PostHog Cloud (`us/eu/app.posthog.com`).
 * - Permits a self-hosted PostHog URL ONLY when its origin is explicitly listed in
 *   `options.allowedOrigins` AND its exact normalized pathname is `/settings/user-api-keys`.
 * Returns `parsed.href` when allowed, or `null` when rejected.
 */
export function normalizeAllowedBrowserUrl(
  url: string,
  options: { readonly allowedOrigins?: readonly string[] } = {},
): string | null {
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return null;
  if (ALLOWED_BROWSER_HOSTS.has(host)) return parsed.href;
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath !== "/settings/user-api-keys") return null;
  const allowed = options.allowedOrigins ?? [];
  for (const rawOrigin of allowed) {
    try {
      const originUrl = new URL(rawOrigin);
      if (
        originUrl.protocol === "https:" &&
        !originUrl.username &&
        !originUrl.password &&
        !isPrivateOrLocalHost(originUrl.hostname.toLowerCase()) &&
        originUrl.origin === parsed.origin
      ) {
        return parsed.href;
      }
    } catch {
      // ignore invalid origin entries
    }
  }
  return null;
}

export function isAllowedBrowserUrl(
  url: string,
  options: { readonly allowedOrigins?: readonly string[] } = {},
): boolean {
  return normalizeAllowedBrowserUrl(url, options) !== null;
}

export function openUrlInBrowser(
  url: string,
  options?: { readonly allowedOrigins?: readonly string[] },
): Promise<boolean> {
  const safeUrl = normalizeAllowedBrowserUrl(url, options);
  if (!safeUrl) return Promise.resolve(false);
  // Shell-free argv on all platforms (`rundll32` avoids cmd.exe splitting `&` in query strings).
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [safeUrl]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", safeUrl]]
        : ["xdg-open", [safeUrl]];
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
  /** Structured obstacle classification when a check fails or warns. */
  readonly blocker?: BlockerCode;
  /** True when the check could not be evaluated (e.g. token lacks Billing Read) and was skipped. */
  readonly skipped?: boolean;
  /** True when the check is an advisory warning (`ok: true`, non-blocking in non-interactive mode). */
  readonly advisory?: boolean;
  /** Parsed Cloudflare numeric error codes from the underlying probe, if any. */
  readonly errorCodes?: readonly number[];
  /** Relative Cloudflare API path probed, so polling can re-check only failing probes. */
  readonly probePath?: string;
}

export interface TokenVerification {
  /** `"active"`, `"invalid"`, `"unreachable"` (network failure), or another CF token status. */
  readonly status: string;
  /** Which Cloudflare verify endpoint succeeded: account-owned vs user-owned API token. */
  readonly scope?: TokenScope;
  /** ISO-8601 expiry timestamp if the token has a TTL (`result.expires_on`). */
  readonly expiresOn?: string;
}

export async function verifyTokenDetailed(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<TokenVerification> {
  const endpoints: readonly [string, TokenScope][] = [
    [`${CF_API}/accounts/${accountId}/tokens/verify`, "account"],
    [`${CF_API}/user/tokens/verify`, "user"],
  ];
  let sawAuthRejection = false;
  for (const [url, scope] of endpoints) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const result = await fetchWithRetry(
      (reqSignal) =>
        fetchImpl(url, { signal: reqSignal, headers: { authorization: `Bearer ${token}` } }),
      {
        idempotent: true,
        secrets: [token, accountId],
        ...(signal ? { signal } : {}),
        ...retry,
      },
    ).catch((err: unknown) => {
      if (signal?.aborted) throw err;
      return null;
    });
    const res = result?.response ?? null;
    if (!res) continue;
    const body = (await res.json().catch(() => null)) as {
      result?: { status?: string; expires_on?: string };
    } | null;
    if (res.status === 200) {
      const expiresOn =
        typeof body?.result?.expires_on === "string" && body.result.expires_on.trim()
          ? body.result.expires_on.trim()
          : undefined;
      return {
        status: body?.result?.status ?? "unknown",
        scope,
        ...(expiresOn ? { expiresOn } : {}),
      };
    }
    // B3: Only explicit auth rejections (401/403) prove a token is invalid; exhausted
    // 429/5xx upstream errors must map to "unreachable" so healthy tokens are never treated as revoked.
    if (res.status === 401 || res.status === 403) {
      sawAuthRejection = true;
    }
  }
  return { status: sawAuthRejection ? "invalid" : "unreachable" };
}

export async function verifyToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<string> {
  return (await verifyTokenDetailed(token, accountId, fetchImpl, retry)).status;
}

export interface DeployTokenCheckResult {
  readonly checks: Check[];
  readonly status: string;
  readonly scope?: TokenScope;
  readonly workersScriptsOk: boolean;
}

function buildProbeCheck(params: {
  readonly label: string;
  readonly path: string;
  readonly permission: string;
  readonly status: number;
  readonly body: {
    readonly success?: boolean;
    readonly errors?: { readonly code?: number; readonly message?: string }[];
  } | null;
  readonly secrets: readonly string[];
  readonly authBlocker: BlockerCode;
}): Check {
  const { label, path, permission, status: s, body, secrets, authBlocker } = params;
  const ok = s === 200;
  if (ok) {
    return {
      name: label,
      ok: true,
      fix: `grant ${permission}`,
      detail: `HTTP ${s}`,
      probePath: path,
    };
  }
  const codes = extractEnvelopeErrorCodes(body);
  const errText = formatEnvelopeErrors(body, secrets);
  const blocker = classifyProbeError({
    probePath: path,
    status: s,
    codes,
    message: errText,
    authBlocker,
  });
  const fix =
    blocker === "r2_not_enabled"
      ? "enable R2 Object Storage in the Cloudflare Dashboard (Storage & databases > R2 > Overview)"
      : blocker === "email_unverified"
        ? "verify your Cloudflare account email address"
        : blocker === "workers_paid_required"
          ? "upgrade to Cloudflare Workers Paid ($5/mo) in Dashboard > Workers & Pages > Plans"
          : `grant ${permission}`;
  return {
    name: label,
    ok: false,
    fix,
    detail: errText ? `HTTP ${s}: ${errText}` : `HTTP ${s}`,
    probePath: path,
    ...(blocker ? { blocker } : {}),
    ...(codes.length > 0 ? { errorCodes: codes } : {}),
  };
}

/**
 * Detailed read-only permission probes for the deploy token, returning token scope and whether
 * Workers Scripts probe passed so callers avoid string-name coupling.
 */
export async function checkDeployTokenDetailed(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<DeployTokenCheckResult> {
  const checks: Check[] = [];
  const deployApi = new CloudflareApi(token, accountId, fetchImpl, retry);
  const { status, scope } = await verifyTokenDetailed(token, accountId, fetchImpl, retry, signal);
  checks.push({
    name: "deploy token is valid",
    ok: status === "active",
    fix:
      status === "unreachable"
        ? "check your network connection to api.cloudflare.com and retry"
        : "use an active API token for this account (CLOUDFLARE_API_TOKEN)",
    detail: `status ${status}`,
    ...(status !== "active" && status !== "unreachable"
      ? { blocker: "deploy_token_invalid" as const }
      : {}),
  });
  let workersScriptsOk = false;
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
    const reqOpts = signal ? { signal } : {};
    const results = await Promise.all(
      probes.map(([, path]) => deployApi.raw("GET", path, undefined, reqOpts)),
    );
    probes.forEach(([name, path, permission], i) => {
      const res = results[i];
      const s = res?.status ?? 0;
      if (path === "/workers/scripts" && s === 200) workersScriptsOk = true;
      checks.push(
        buildProbeCheck({
          label: `deploy token: ${name}`,
          path,
          permission,
          status: s,
          body: res?.body ?? null,
          secrets: [token, accountId],
          authBlocker: "deploy_token_invalid",
        }),
      );
    });
  }
  return {
    checks,
    status,
    ...(scope ? { scope } : {}),
    workersScriptsOk,
  };
}

/**
 * Minimal read-only permission probes for `hapsu import posthog` (Workers Scripts Edit only —
 * covers Worker listing, ingest settings, Worker secrets, and Workflows without demanding R2,
 * Pipelines, Containers, Access, Billing, or Zone permissions).
 */
export async function checkImportTokenDetailed(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<DeployTokenCheckResult> {
  const checks: Check[] = [];
  const api = new CloudflareApi(token, accountId, fetchImpl, retry);
  const { status, scope } = await verifyTokenDetailed(token, accountId, fetchImpl, retry, signal);
  checks.push({
    name: "Cloudflare token is valid",
    ok: status === "active",
    fix:
      status === "unreachable"
        ? "check your network connection to api.cloudflare.com and retry"
        : "use an active API token for this account (CLOUDFLARE_API_TOKEN)",
    detail: `status ${status}`,
    ...(status !== "active" && status !== "unreachable"
      ? { blocker: "deploy_token_invalid" as const }
      : {}),
  });
  let workersScriptsOk = false;
  if (status === "active") {
    const probes: [string, string, string][] = [
      [
        "Workers scripts (read verified; Edit checked on secret write)",
        "/workers/scripts",
        "Account > Workers Scripts > Edit",
      ],
      [
        "Workflows (read verified; Edit checked on trigger)",
        "/workflows?per_page=1",
        "Account > Workers Scripts > Edit (covers Workflows)",
      ],
    ];
    const reqOpts = signal ? { signal } : {};
    const results = await Promise.all(
      probes.map(([, path]) => api.raw("GET", path, undefined, reqOpts)),
    );
    probes.forEach(([name, path, permission], i) => {
      const res = results[i];
      const s = res?.status ?? 0;
      if (path === "/workers/scripts" && s === 200) workersScriptsOk = true;
      checks.push(
        buildProbeCheck({
          label: `Cloudflare token: ${name}`,
          path,
          permission,
          status: s,
          body: res?.body ?? null,
          secrets: [token, accountId],
          authBlocker: "cf_token_missing_workers_edit",
        }),
      );
    });
  }
  return {
    checks,
    status,
    ...(scope ? { scope } : {}),
    workersScriptsOk,
  };
}

/**
 * Read-only permission probes for the deploy token. Shared by preflight and guided D8 verification.
 * Intentionally excludes account-state checks (Workers Paid plan, `workers.dev` subdomain) so
 * token validation never misdiagnoses missing account setup as a bad token.
 */
export async function checkDeployToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<Check[]> {
  return (await checkDeployTokenDetailed(token, accountId, fetchImpl, retry, signal)).checks;
}

export type PaidPlanProbeResult =
  | { readonly status: "paid" }
  | { readonly status: "not_detected" }
  | { readonly status: "unknown"; readonly httpStatus?: number; readonly rateLimited?: boolean };

/**
 * Tri-state probe for Workers Paid subscription status (`GET /subscriptions`).
 * Rethrows immediately when `signal` is aborted so wait controllers never see phantom outcomes.
 */
export async function probeWorkersPaidPlan(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<PaidPlanProbeResult> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  const api = new CloudflareApi(token, accountId, fetchImpl, retry);
  try {
    const subs = await api.listSubscriptions(signal ? { signal } : {});
    return hasWorkersPaidSubscription(subs) ? { status: "paid" } : { status: "not_detected" };
  } catch (err) {
    if (signal?.aborted) throw err;
    const httpStatus = err instanceof ApiError ? err.status : 0;
    return {
      status: "unknown",
      ...(httpStatus > 0 ? { httpStatus } : {}),
      ...(httpStatus === 429 ? { rateLimited: true } : {}),
    };
  }
}

/**
 * Checks whether the account has an active Workers Paid subscription (`GET /subscriptions`).
 *
 * - Any non-200 (`403`, `404`, `429`, `5xx`) or network error returns `{ ok: true, skipped: true }`
 *   so pre-existing tokens without `Billing Read` never break CI or non-interactive runs.
 * - A 200 response without a recognized Workers Paid plan returns `{ ok: true, advisory: true,
 *   blocker: "workers_paid_required" }` so non-interactive/Enterprise runs are warned rather than
 *   hard-blocked on an unverified plan ID heuristic, while guided mode offers an interactive
 *   upgrade + auto-poll (or "I already have Workers Paid — continue") prompt.
 */
export async function checkWorkersPaidPlan(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<Check> {
  const probed = await probeWorkersPaidPlan(token, accountId, fetchImpl, retry, signal);
  if (probed.status === "paid") {
    return {
      name: "Workers Paid plan",
      ok: true,
      detail: "active",
      fix: "upgrade to Cloudflare Workers Paid ($5/mo) in Dashboard > Workers & Pages > Plans",
    };
  }
  if (probed.status === "not_detected") {
    return {
      name: "Workers Paid plan",
      ok: true,
      advisory: true,
      blocker: "workers_paid_required",
      detail: "not detected in subscriptions (Free or contract plan)",
      fix: "upgrade to Cloudflare Workers Paid ($5/mo) in Dashboard > Workers & Pages > Plans (or continue if billed by Enterprise contract)",
    };
  }
  const detail =
    probed.httpStatus !== undefined && probed.httpStatus > 0
      ? `skipped (HTTP ${probed.httpStatus})`
      : "skipped (unavailable)";
  return {
    name: "Workers Paid plan",
    ok: true,
    skipped: true,
    detail,
    fix: "grant Account > Billing > Read on your deploy token to check Workers Paid status in preflight",
  };
}

export type SubdomainProbeResult =
  | { readonly status: "registered"; readonly subdomain: string }
  | { readonly status: "unregistered" }
  | {
      readonly status: "unknown";
      readonly httpStatus?: number;
      readonly rateLimited?: boolean;
      readonly detail: string;
    };

/**
 * Tri-state probe for `workers.dev` subdomain registration (`GET /workers/subdomain`).
 * Only a definite HTTP 404 yields `"unregistered"`; 403/5xx/network errors yield `"unknown"`
 * so repair loops never try to register over an already-claimed subdomain.
 */
export async function probeWorkersSubdomain(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<SubdomainProbeResult> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  const api = new CloudflareApi(token, accountId, fetchImpl, retry);
  try {
    const sub = await api.workersSubdomain(signal ? { signal } : {});
    return sub !== null ? { status: "registered", subdomain: sub } : { status: "unregistered" };
  } catch (err) {
    if (signal?.aborted) throw err;
    const httpStatus = err instanceof ApiError ? err.status : 0;
    const detail =
      httpStatus > 0 ? `HTTP ${httpStatus}` : err instanceof Error ? err.message : "network error";
    return {
      status: "unknown",
      ...(httpStatus > 0 ? { httpStatus } : {}),
      ...(httpStatus === 429 ? { rateLimited: true } : {}),
      detail,
    };
  }
}

/** Checks whether the account has registered a `workers.dev` subdomain. */
export async function checkWorkersSubdomain(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<Check> {
  const probed = await probeWorkersSubdomain(token, accountId, fetchImpl, retry, signal);
  if (probed.status === "registered") {
    return {
      name: "workers.dev subdomain registered",
      ok: true,
      detail: `${probed.subdomain}.workers.dev`,
      fix: "open Workers & Pages in the dashboard once to register the account's workers.dev subdomain (or register via `hapsu init`)",
    };
  }
  if (probed.status === "unregistered") {
    return {
      name: "workers.dev subdomain registered",
      ok: false,
      blocker: "workers_dev_unregistered",
      fix: "open Workers & Pages in the dashboard once to register the account's workers.dev subdomain (or register via `hapsu init`)",
    };
  }
  return {
    name: "workers.dev subdomain registered",
    ok: false,
    detail: probed.detail,
    fix: "check network/token permissions and verify your workers.dev subdomain in Cloudflare Dashboard > Workers & Pages",
  };
}

export type SingleProbeResult =
  | { readonly status: "ok" }
  | {
      readonly status: "blocked";
      readonly httpStatus: number;
      readonly blocker?: BlockerCode;
      readonly detail: string;
    }
  | {
      readonly status: "unknown";
      readonly httpStatus?: number;
      readonly rateLimited?: boolean;
      readonly detail: string;
    };

/**
 * Probes a single read-only Cloudflare API path so polling loops re-check only the failing probe
 * instead of firing all preflight probes every tick.
 */
export async function probeSinglePath(
  token: string,
  accountId: string,
  path: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<SingleProbeResult> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  const api = new CloudflareApi(token, accountId, fetchImpl, retry);
  try {
    const res = await api.raw("GET", path, undefined, signal ? { signal } : {});
    if (res.status === 200) return { status: "ok" };
    if (res.status === 429 || res.status >= 500 || res.status === 0) {
      return {
        status: "unknown",
        ...(res.status > 0 ? { httpStatus: res.status } : {}),
        ...(res.status === 429 ? { rateLimited: true } : {}),
        detail: `HTTP ${res.status}`,
      };
    }
    const codes = extractEnvelopeErrorCodes(res.body);
    const errText = formatEnvelopeErrors(res.body, [token, accountId]);
    const blocker = classifyProbeError({
      probePath: path,
      status: res.status,
      codes,
      message: errText,
    });
    return {
      status: "blocked",
      httpStatus: res.status,
      ...(blocker ? { blocker } : {}),
      detail: errText ? `HTTP ${res.status}: ${errText}` : `HTTP ${res.status}`,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    const httpStatus = err instanceof ApiError ? err.status : 0;
    return {
      status: "unknown",
      ...(httpStatus > 0 ? { httpStatus } : {}),
      ...(httpStatus === 429 ? { rateLimited: true } : {}),
      detail: err instanceof Error ? err.message : "network error",
    };
  }
}

/** Read-only permission probes for HAPSU_DATA_TOKEN. Shared by preflight and guided D8 verification. */
export async function checkDataToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
  signal?: AbortSignal,
): Promise<Check[]> {
  const checks: Check[] = [];
  const { status: dataStatus } = await verifyTokenDetailed(
    token,
    accountId,
    fetchImpl,
    retry,
    signal,
  );
  checks.push({
    name: `${DATA_TOKEN_ENV} is valid`,
    ok: dataStatus === "active",
    fix:
      dataStatus === "unreachable"
        ? "check your network connection to api.cloudflare.com and retry"
        : `set ${DATA_TOKEN_ENV} to an active account API token with ${DATA_TOKEN_PERMISSIONS} ` +
          `(create one at ${dataTokenTemplateUrl()}), or to an existing active R2 Admin Read & Write token`,
    detail: `status ${dataStatus}`,
    ...(dataStatus !== "active" && dataStatus !== "unreachable"
      ? { blocker: "data_token_invalid" as const }
      : {}),
  });
  if (dataStatus === "active") {
    const dataApi = new CloudflareApi(token, accountId, fetchImpl, retry);
    const reqOpts = signal ? { signal } : {};
    for (const [name, path, permission] of [
      ["R2 storage", "/r2/buckets?per_page=1", "Workers R2 Storage > Edit (R2 Admin Read & Write)"],
      ["Basin Catalog", "/r2-catalog", "Workers R2 Data Catalog (Basin Catalog) > Edit"],
    ] as const) {
      const res = await dataApi.raw("GET", path, undefined, reqOpts);
      checks.push(
        buildProbeCheck({
          label: `${DATA_TOKEN_ENV}: ${name}`,
          path,
          permission,
          status: res.status,
          body: res.body,
          secrets: [token, accountId],
          authBlocker: "data_token_invalid",
        }),
      );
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
  signal?: AbortSignal,
): Promise<Check[]> {
  const checks: Check[] = [];
  const { status: sqlStatus } = await verifyTokenDetailed(
    token,
    accountId,
    fetchImpl,
    retry,
    signal,
  );
  checks.push({
    name: `${SQL_TOKEN_ENV} is valid`,
    ok: sqlStatus === "active",
    fix:
      sqlStatus === "unreachable"
        ? "check your network connection to api.cloudflare.com and retry"
        : `set ${SQL_TOKEN_ENV} to an active token with Basin SQL Read, Basin Catalog Read and R2 storage access`,
    detail: `status ${sqlStatus}`,
    ...(sqlStatus !== "active" && sqlStatus !== "unreachable"
      ? { blocker: "sql_token_invalid" as const }
      : {}),
  });
  if (sqlStatus === "active") {
    const sqlApi = new CloudflareApi(token, accountId, fetchImpl, retry);
    const reqOpts = signal ? { signal } : {};
    for (const [name, path, permission] of [
      ["R2 storage", "/r2/buckets?per_page=1", "Workers R2 Storage > Read"],
      ["Basin Catalog", "/r2-catalog", "Workers R2 Data Catalog (Basin Catalog) > Read"],
    ] as const) {
      const res = await sqlApi.raw("GET", path, undefined, reqOpts);
      checks.push(
        buildProbeCheck({
          label: `${SQL_TOKEN_ENV}: ${name}`,
          path,
          permission,
          status: res.status,
          body: res.body,
          secrets: [token, accountId],
          authBlocker: "sql_token_invalid",
        }),
      );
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
  signal?: AbortSignal;
  /** Already-executed token checks (from guided D8 verification) to avoid redundant probes. */
  preverified?: PreflightTokenChecks;
}): Promise<{ ok: boolean; checks: Check[] }> {
  const { tokens, accountId, preverified, signal } = options;
  const retry = options.retry ?? {};
  const checks: Check[] = [];

  let deployChecks: readonly Check[];
  let deployValid: boolean;
  let workersScriptsOk: boolean;
  if (preverified?.deploy) {
    deployChecks = preverified.deploy;
    deployValid = deployChecks.some((c) => c.probePath === undefined && c.ok);
    workersScriptsOk = deployChecks.some((c) => c.probePath === "/workers/scripts" && c.ok);
  } else {
    const detailed = await checkDeployTokenDetailed(
      tokens.deploy,
      accountId,
      options.fetch,
      retry,
      signal,
    );
    deployChecks = detailed.checks;
    deployValid = detailed.status === "active";
    workersScriptsOk = detailed.workersScriptsOk;
  }
  checks.push(...deployChecks);

  // Account-state checks are never cached in `preverified` so repair loops always see fresh state.
  if (deployValid) {
    const [paidCheck, subdomainCheck] = await Promise.all([
      checkWorkersPaidPlan(tokens.deploy, accountId, options.fetch, retry, signal),
      workersScriptsOk
        ? checkWorkersSubdomain(tokens.deploy, accountId, options.fetch, retry, signal)
        : Promise.resolve<Check>({
            name: "workers.dev subdomain registered",
            ok: false,
            detail: "not checked (Workers scripts probe failed)",
            fix: "grant Account > Workers Scripts > Edit and verify your workers.dev subdomain",
          }),
    ]);
    checks.push(paidCheck, subdomainCheck);
  }
  if (!tokens.single) {
    checks.push(
      ...(preverified?.data ??
        (await checkDataToken(tokens.data, accountId, options.fetch, retry, signal))),
    );
  }
  if (tokens.sql !== tokens.data) {
    checks.push(
      ...(preverified?.sql ??
        (await checkSqlToken(tokens.sql, accountId, options.fetch, retry, signal))),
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
      const dockerOk = await options.dockerAvailable();
      checks.push({
        name: "Docker is running (builds the jobs container image)",
        ok: dockerOk,
        fix: "start Docker (or a Docker-compatible engine); `docker info` must succeed",
        ...(!dockerOk ? { blocker: "docker_not_running" as const } : {}),
      });
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export function formatChecks(checks: readonly Check[]): string {
  return checks
    .map((c) => {
      const badge = c.skipped ? "skip" : c.advisory ? "warn" : c.ok ? "ok  " : "FAIL";
      const showFix = !c.ok || c.advisory === true;
      return `  ${badge} ${c.name}${c.detail ? ` (${c.detail})` : ""}${showFix ? `\n       fix: ${c.fix}` : ""}`;
    })
    .join("\n");
}

export type { WranglerRunner };
