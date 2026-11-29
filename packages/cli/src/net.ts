/**
 * Network defaults, transient-failure classification, retry backoff and error diagnostics shared
 * by the CLI's Cloudflare REST, GraphQL, R2, Basin SQL and Wrangler paths.
 *
 * Node.js Happy Eyeballs (RFC 8305) note:
 *   `net.setDefaultAutoSelectFamilyAttemptTimeout` was added in Node v18.18.0 / v19.8.0 and
 *   `--network-family-autoselection-attempt-timeout` in Node v20.13.0 / v22.1.0 (this package
 *   requires Node >= 22.12.0). In Node v22.x and v24.x the initial default is 250 ms, which
 *   causes `ETIMEDOUT` on networks where IPv6 is unreachable (`EHOSTUNREACH`) and IPv4 TCP
 *   connect latency exceeds 250 ms. Raising the default to 2000 ms fixes that while preserving
 *   any value the user explicitly passed via `NODE_OPTIONS` or `process.execArgv`.
 */

import net from "node:net";

/** Default per-address Happy Eyeballs connect timeout (ms) when the user did not set one. */
export const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2000;

/** Default retry policy for transient network / Cloudflare API failures. */
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_DELAY_MS = 8_000;
export const DEFAULT_MAX_ELAPSED_MS = 30_000;

/**
 * HTTP status codes considered transient for idempotent requests:
 * - 408 Request Timeout
 * - 429 Too Many Requests (rate limit; Cloudflare returns `Retry-After`)
 * - 500, 502, 503, 504 standard transient server/gateway errors
 * - 520-524 Cloudflare edge-to-origin transient errors
 * Excludes permanent server errors (501, 505, 507, 508, 510, 511) and TLS config errors (525, 526),
 * and excludes 409 Conflict (which callers like R2 bucket deletion handle explicitly).
 */
export const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524,
]);

/** Error codes that prove no TCP connection was established (zero HTTP bytes sent to server). */
const PRE_CONNECT_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_NODATA",
  "EAI_FAIL",
  "EAI_FAMILY",
  "EAI_MEMORY",
  "EAI_OVERFLOW",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Non-transient client/TLS/abort errors that must never be retried. */
const FATAL_CODES: ReadonlySet<string> = new Set([
  "ABORT_ERR",
  "ERR_INVALID_URL",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export type FetchErrorKind = "pre_connect" | "ambiguous" | "fatal";

export interface RetryDeps {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly random?: () => number;
}

export interface RetryOptions extends RetryDeps {
  /** Whether the request may safely be replayed even if the server may have already processed it. */
  readonly idempotent: boolean;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxElapsedMs?: number;
  /** Secret values (tokens, account IDs) that must never appear in error messages. */
  readonly secrets?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface FetchRetryResponse {
  readonly response: Response;
  readonly attempts: number;
  /** Set when a retryable response carried a Retry-After header longer than the retry budget. */
  readonly retryAfterExceededSec?: number;
}

export class NetworkRetryError extends Error {
  override name = "NetworkRetryError";
  readonly attempts: number;
  readonly retried: boolean;
  readonly kind: FetchErrorKind;
  readonly detail: string;
  readonly notRetriedReason?: string;

  constructor(options: {
    detail: string;
    attempts: number;
    kind: FetchErrorKind;
    cause: unknown;
    notRetriedReason?: string;
  }) {
    const suffix =
      options.attempts > 1
        ? `after ${options.attempts} attempts`
        : options.notRetriedReason
          ? `attempt 1, not retried: ${options.notRetriedReason}`
          : "attempt 1";
    super(`${options.detail} (${suffix})`, { cause: options.cause });
    this.attempts = options.attempts;
    this.retried = options.attempts > 1;
    this.kind = options.kind;
    this.detail = options.detail;
    if (options.notRetriedReason !== undefined) {
      this.notRetriedReason = options.notRetriedReason;
    }
  }
}

// --- Auto-select family timeout (Happy Eyeballs) ---------------------------------------------

/** Tokenizes a `NODE_OPTIONS` string roughly as Node's `ParseNodeOptionsEnvVar` does. */
export function parseNodeOptionsTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        current += raw[++i] as string;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function flagName(token: string): string {
  const eq = token.indexOf("=");
  const name = eq >= 0 ? token.slice(0, eq) : token;
  return name.replaceAll("_", "-");
}

/**
 * True when `NODE_OPTIONS` or `process.execArgv` already configures network-family autoselection
 * timeout (or disables autoselection altogether).
 */
export function hasAutoSelectFamilyOption(
  nodeOptions: string | undefined,
  execArgv: readonly string[] = [],
): boolean {
  const all = [...parseNodeOptionsTokens(nodeOptions), ...execArgv];
  return all.some((token) => {
    const name = flagName(token);
    return (
      name === "--network-family-autoselection-attempt-timeout" ||
      name === "--no-network-family-autoselection"
    );
  });
}

/**
 * Raises Node's default Happy Eyeballs per-address attempt timeout unless the user explicitly
 * set `--network-family-autoselection-attempt-timeout` or `--no-network-family-autoselection`
 * via `NODE_OPTIONS` or `process.execArgv`, or the current default is already >= `timeoutMs`.
 *
 * Returns true if the default was updated.
 */
export function configureNetworkDefaults(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly execArgv?: readonly string[];
    readonly timeoutMs?: number;
    readonly getTimeout?: () => number;
    readonly setTimeout?: (ms: number) => void;
  } = {},
): boolean {
  const env = options.env ?? process.env;
  const execArgv = options.execArgv ?? process.execArgv;
  const timeoutMs = options.timeoutMs ?? AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS;
  const setTimeoutFn = options.setTimeout ?? net.setDefaultAutoSelectFamilyAttemptTimeout;
  const getTimeoutFn = options.getTimeout ?? net.getDefaultAutoSelectFamilyAttemptTimeout;

  if (typeof setTimeoutFn !== "function") return false;
  if (hasAutoSelectFamilyOption(env.NODE_OPTIONS, execArgv)) return false;
  if (typeof getTimeoutFn === "function" && getTimeoutFn() >= timeoutMs) return false;
  setTimeoutFn(timeoutMs);
  return true;
}

/**
 * Appends `--network-family-autoselection-attempt-timeout=<timeoutMs>` to a `NODE_OPTIONS` value
 * for child processes (e.g. Wrangler) unless the user already configured it in `NODE_OPTIONS`.
 */
export function withAutoSelectFamilyNodeOptions(
  existing: string | undefined,
  timeoutMs = AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
): string | undefined {
  if (hasAutoSelectFamilyOption(existing)) return existing;
  const flag = `--network-family-autoselection-attempt-timeout=${timeoutMs}`;
  const trimmed = existing?.trim();
  return trimmed ? `${trimmed} ${flag}` : flag;
}

// --- Secret redaction & error diagnostics ----------------------------------------------------

/** Scrubs tokens, account IDs, Bearer headers and `/accounts/<32-hex>` paths from text. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/accounts\/[0-9a-f]{32}/gi, "accounts/<account>");
  const unique = [...new Set(secrets.filter((s) => s.length >= 8))].sort(
    (a, b) => b.length - a.length,
  );
  for (const s of unique) out = out.split(s).join("<redacted>");
  return out;
}

interface ErrorLike {
  readonly name?: unknown;
  readonly message?: unknown;
  readonly code?: unknown;
  readonly syscall?: unknown;
  readonly address?: unknown;
  readonly port?: unknown;
  readonly hostname?: unknown;
  readonly cause?: unknown;
  readonly errors?: unknown;
}

function asErrorLike(value: unknown): ErrorLike | null {
  return value !== null && typeof value === "object" ? (value as ErrorLike) : null;
}

function errorCode(e: ErrorLike): string | undefined {
  return typeof e.code === "string" && e.code ? e.code : undefined;
}

function isFatalErrorLike(e: ErrorLike): boolean {
  if (e.name === "AbortError") return true;
  const code = errorCode(e);
  if (!code) return false;
  return FATAL_CODES.has(code) || code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_");
}

function classifySingle(e: ErrorLike, insideConnectAggregate: boolean): FetchErrorKind {
  if (isFatalErrorLike(e)) return "fatal";
  if (Array.isArray(e.errors) && e.errors.length > 0) {
    let allPreConnect = true;
    for (const item of e.errors) {
      const sub = asErrorLike(item);
      if (!sub) {
        allPreConnect = false;
        continue;
      }
      const k = classifySingle(sub, true);
      if (k === "fatal") return "fatal";
      if (k !== "pre_connect") allPreConnect = false;
    }
    return allPreConnect ? "pre_connect" : "ambiguous";
  }
  const code = errorCode(e);
  if (code) {
    if (PRE_CONNECT_CODES.has(code)) return "pre_connect";
    if (code === "ETIMEDOUT") {
      if (e.syscall === "connect") return "pre_connect";
      // Node's Happy Eyeballs AggregateError sub-errors may carry address+port on connect timeouts.
      if (
        insideConnectAggregate &&
        typeof e.address === "string" &&
        e.port !== undefined &&
        (e.syscall === undefined || e.syscall === "connect")
      ) {
        return "pre_connect";
      }
    }
  }
  return "ambiguous";
}

/**
 * Classifies a `fetch` exception into:
 * - `"fatal"`: caller abort or TLS/URL config error (never retry)
 * - `"pre_connect"`: DNS/TCP connect failure before any HTTP bytes were sent (safe even for POST)
 * - `"ambiguous"`: connection reset, socket closed, header/body timeout, or unknown cause
 *   (retry only for idempotent requests)
 */
export function classifyFetchError(err: unknown): FetchErrorKind {
  const chain: ErrorLike[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur) && chain.length < 6) {
    seen.add(cur);
    const e = asErrorLike(cur);
    if (!e) break;
    chain.push(e);
    cur = e.cause;
  }
  if (chain.length === 0) return "ambiguous";
  for (const e of chain) {
    if (isFatalErrorLike(e)) return "fatal";
  }
  // Inspect from deepest cause outward: the root network error lives at the bottom of `cause`.
  for (let i = chain.length - 1; i >= 0; i--) {
    const e = chain[i] as ErrorLike;
    if (Array.isArray(e.errors) && e.errors.length > 0) {
      return classifySingle(e, false);
    }
    if (errorCode(e)) {
      return classifySingle(e, false);
    }
  }
  return "ambiguous";
}

function formatEndpoint(e: ErrorLike): string | undefined {
  if (typeof e.address === "string" && e.address) {
    const host = e.address.includes(":") ? `[${e.address}]` : e.address;
    return typeof e.port === "number" || typeof e.port === "string" ? `${host}:${e.port}` : host;
  }
  if (typeof e.hostname === "string" && e.hostname) return e.hostname;
  return undefined;
}

function summarizeSubError(item: unknown): string {
  const e = asErrorLike(item);
  if (!e) return String(item);
  const code = errorCode(e);
  const endpoint = formatEndpoint(e);
  if (code && endpoint) return `${code} ${endpoint}`;
  if (code) return code;
  if (typeof e.message === "string" && e.message) return e.message;
  return String(item);
}

/**
 * Formats a `fetch` exception with its root cause code and per-address summary (for
 * `AggregateError`), scrubbing any secrets.
 */
export function describeNetworkError(err: unknown, secrets: readonly string[] = []): string {
  const topMsg =
    err instanceof Error && err.message
      ? err.message
      : typeof err === "string" && err
        ? err
        : "network error";
  const chain: ErrorLike[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur) && chain.length < 6) {
    seen.add(cur);
    const e = asErrorLike(cur);
    if (!e) break;
    chain.push(e);
    cur = e.cause;
  }

  // Pick the most informative cause (prefer deepest cause with `errors` or `code` or distinct message).
  let detail = "";
  for (let i = chain.length - 1; i >= 0; i--) {
    const e = chain[i] as ErrorLike;
    const code = errorCode(e);
    const endpoint = formatEndpoint(e);
    if (Array.isArray(e.errors) && e.errors.length > 0) {
      const subs = e.errors.map(summarizeSubError);
      const uniqueSubs = [...new Set(subs)];
      const shown = uniqueSubs.slice(0, 6);
      const more = uniqueSubs.length > 6 ? `; +${uniqueSubs.length - 6} more` : "";
      const list = `${shown.join("; ")}${more}`;
      detail = code ? `${code}: ${list}` : list;
      break;
    }
    if (code) {
      const msg = typeof e.message === "string" ? e.message.trim() : "";
      if (endpoint) {
        detail = `${code} ${endpoint}`;
      } else if (msg && msg !== topMsg && !msg.includes(code)) {
        detail = `${code}: ${msg}`;
      } else {
        detail = code;
      }
      break;
    }
    if (i > 0 && typeof e.message === "string" && e.message.trim() && e.message.trim() !== topMsg) {
      detail = e.message.trim();
      break;
    }
  }

  const combined = detail && !topMsg.includes(detail) ? `${topMsg} (${detail})` : topMsg;
  return redactSecrets(combined, secrets);
}

// --- Retry-After & exponential backoff -------------------------------------------------------

/**
 * Parses an HTTP `Retry-After` header (delay-seconds or HTTP-date, RFC 9110 §10.2.3) into
 * milliseconds. Returns `undefined` when missing or unparseable.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) ? Math.max(0, Math.ceil(sec * 1000)) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return undefined;
}

/**
 * Exponential backoff with equal jitter (`[cap/2, cap]`): guarantees spacing while spreading
 * concurrent retries (e.g. `Promise.all` in `discover()` / `preflight()`).
 */
export function backoffDelayMs(
  retryIndex: number,
  options: {
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly random?: () => number;
  } = {},
): number {
  const base = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const max = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const rand = options.random ?? Math.random;
  const cap = Math.min(max, base * 2 ** retryIndex);
  return Math.round(cap * (0.5 + 0.5 * rand()));
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isRetryableHttpStatus(status: number, idempotent: boolean): boolean {
  // HTTP 429 means Cloudflare's rate limiter rejected the request before execution.
  if (status === 429) return true;
  if (!idempotent) return false;
  return TRANSIENT_HTTP_STATUSES.has(status);
}

/**
 * Executes `doFetch` with retries on transient network errors, HTTP 429 (honouring `Retry-After`),
 * and transient 5xx responses (for idempotent requests). Respects `maxAttempts` and `maxElapsedMs`.
 * The callback must forward its signal to fetch; that signal also bounds response body reads.
 */
export async function fetchWithRetry(
  doFetch: (signal: AbortSignal) => Promise<Response>,
  options: RetryOptions,
): Promise<FetchRetryResponse> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const maxElapsedMs = options.maxElapsedMs ?? DEFAULT_MAX_ELAPSED_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const secrets = options.secrets ?? [];
  const startedAt = now();

  for (let attempt = 1; ; attempt++) {
    let res: Response;
    const deadlineSignal = AbortSignal.timeout(
      Math.max(0, Math.ceil(maxElapsedMs - (now() - startedAt))),
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadlineSignal])
      : deadlineSignal;
    try {
      signal.throwIfAborted();
      res = await doFetch(signal);
    } catch (err) {
      const kind = signal.aborted ? "fatal" : classifyFetchError(err);
      const canRetry =
        kind === "pre_connect" || (kind === "ambiguous" && options.idempotent === true);
      if (canRetry && attempt < maxAttempts) {
        const delayMs = backoffDelayMs(attempt - 1, { baseDelayMs, maxDelayMs, random });
        const elapsed = now() - startedAt;
        if (elapsed + delayMs <= maxElapsedMs) {
          await sleep(delayMs);
          if (!options.signal?.aborted) continue;
        }
      }
      const notRetriedReason = !canRetry
        ? kind === "fatal"
          ? "non-transient error"
          : "non-idempotent request after connection"
        : undefined;
      throw new NetworkRetryError({
        detail: describeNetworkError(err, secrets),
        attempts: attempt,
        kind,
        cause: err,
        ...(notRetriedReason !== undefined ? { notRetriedReason } : {}),
      });
    }

    if (!isRetryableHttpStatus(res.status, options.idempotent) || attempt >= maxAttempts) {
      return { response: res, attempts: attempt };
    }

    const currentNow = now();
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), currentNow);
    const delayMs =
      retryAfterMs !== undefined
        ? retryAfterMs
        : backoffDelayMs(attempt - 1, { baseDelayMs, maxDelayMs, random });
    const elapsed = currentNow - startedAt;
    if (elapsed + delayMs > maxElapsedMs) {
      return {
        response: res,
        attempts: attempt,
        ...(retryAfterMs !== undefined
          ? { retryAfterExceededSec: Math.ceil(retryAfterMs / 1000) }
          : {}),
      };
    }

    await res.body?.cancel().catch(() => {});
    await sleep(delayMs);
    if (options.signal?.aborted) {
      throw new NetworkRetryError({
        detail: "request aborted",
        attempts: attempt,
        kind: "fatal",
        cause: options.signal.reason,
        notRetriedReason: "aborted",
      });
    }
  }
}
