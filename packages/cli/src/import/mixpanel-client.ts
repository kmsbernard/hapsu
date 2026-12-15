/**
 * Mixpanel client: Raw Data Export (spec `6.9.mixpanel`, design §3.1 and §3.6) and user profiles
 * from the Query API (spec `6.9.mixpanel-profiles`, design §3.9).
 *
 * One call is one request. The Workflow owns retries and rate-limit waits, because Mixpanel allows
 * 60 exports per hour and a retry loop in here would spend that quota unseen.
 *
 * A broken export must never look complete: every read of the response sits inside the handler that
 * turns a failure into a `transient` error (REL-5), and gzip is checked strictly (`raw-http.ts`).
 */

import { pipeline, Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { UsageError } from "../io.ts";
import {
  classifyFetchError,
  describeNetworkError,
  parseRetryAfterMs,
  redactSecrets,
} from "../net.ts";
import {
  basicCredentials,
  mixpanelSecretForms,
  parseMixpanelServiceAccount,
} from "./mixpanel-secret.ts";
import { RedirectRefusedError, rawFetch } from "./raw-http.ts";
import type { MixpanelRegion } from "./scope.ts";

/** Fixed hosts per data residency region. An operator cannot supply another one. */
export const MIXPANEL_EXPORT_HOSTS: Readonly<Record<MixpanelRegion, string>> = {
  us: "data.mixpanel.com",
  eu: "data-eu.mixpanel.com",
  in: "data-in.mixpanel.com",
};

/** Query API hosts. Different from the export hosts. */
export const MIXPANEL_QUERY_HOSTS: Readonly<Record<MixpanelRegion, string>> = {
  us: "mixpanel.com",
  eu: "eu.mixpanel.com",
  in: "in.mixpanel.com",
};

/** Longest silence, before or between bytes, that counts as a stalled export. */
export const EXPORT_IDLE_TIMEOUT_MS = 5 * 60_000;
const ERROR_BODY_MAX_BYTES = 4_096;
const ERROR_DETAIL_MAX_CHARS = 300;

/** Mixpanel's documented page size, for an estimate without a usable one. */
const DEFAULT_PROFILE_PAGE_SIZE = 1_000;
/** Profile results up to this many pages are read without pacing. */
export const UNPACED_PROFILE_PAGES = 50;
/**
 * Pause before each request of a longer result: Hapsu's own pacing policy, under 60 requests an hour.
 * Stricter than Mixpanel's documented Query API limits (60 a minute, 200 an hour, 5 concurrent).
 */
export const PROFILE_REQUEST_INTERVAL_MS = 61_000;

/** Null before the first page: its size is not known yet. */
export function isProfileFetchPaced(total: number | null, pageSize: number | null): boolean {
  return total !== null && pageSize !== null && Math.ceil(total / pageSize) > UNPACED_PROFILE_PAGES;
}

/** Rough duration of a full profile fetch, for the plan shown before an import starts. */
export function estimateProfileFetchSeconds(total: number, pageSize: number): number {
  const size = pageSize > 0 ? pageSize : DEFAULT_PROFILE_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(total / size));
  const secondsPerPage = isProfileFetchPaced(total, size) ? PROFILE_REQUEST_INTERVAL_MS / 1_000 : 2;
  return pages * secondsPerPage;
}

/**
 * - `transient`: the same request can succeed later (network, 408, 5xx, incomplete body).
 * - `rate_limited`: HTTP 429. Wait much longer than for a transient failure.
 * - `auth`: HTTP 401 or 403.
 * - `unreachable`: TLS or certificate failure.
 * - `session_lost`: a paged profile query cannot be completed. Start it again at page 0.
 * - `failed`: anything else. The same request will fail again.
 */
export type MixpanelErrorKind =
  | "transient"
  | "rate_limited"
  | "auth"
  | "unreachable"
  | "session_lost"
  | "failed";

export class MixpanelExportError extends Error {
  override name = "MixpanelExportError";
  readonly kind: MixpanelErrorKind;
  readonly status?: number;
  readonly retryAfterMs?: number;
  /** The message without Mixpanel's response text, which can carry identifiers (#295). */
  readonly summary: string;

  constructor(
    message: string,
    kind: MixpanelErrorKind,
    options: {
      readonly status?: number;
      readonly retryAfterMs?: number | undefined;
      readonly cause?: unknown;
      readonly summary?: string;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.kind = kind;
    this.summary = options.summary ?? message;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

/** Mixpanel project IDs are numeric. */
export function validateMixpanelProjectId(raw: string): string {
  const id = raw.trim();
  if (!/^\d{1,20}$/.test(id)) {
    throw new UsageError(`invalid --mixpanel-project "${raw}": expected a numeric project ID`);
  }
  return id;
}

export interface ProfilePageRequest {
  /** 0-based. Every page but the first needs the `sessionId` of the first. */
  readonly page: number;
  readonly sessionId?: string | null;
  /** Only profiles whose `$last_seen` is on or after this day (YYYY-MM-DD). */
  readonly sinceDay?: string | null;
  /**
   * Gives up on the whole request after this long, as `transient`, however steadily its chunks
   * arrive. The idle timeout restarts with every chunk, so it cannot bound a response (#292).
   */
  readonly timeoutMs?: number;
}

export interface ProfilePage {
  readonly sessionId: string | null;
  /**
   * `total` and `page_size` come with page 0 only: Mixpanel leaves both out of later pages
   * (measured on scratch, design §3.8.1). Read them from page 0; null on a page without them.
   */
  readonly pageSize: number | null;
  /** Profiles in the whole result. */
  readonly total: number | null;
  readonly profiles: readonly unknown[];
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface MixpanelClientOptions {
  readonly region: MixpanelRegion;
  readonly projectId: string;
  /** `username:secret` of a Mixpanel service account. */
  readonly serviceAccount: string;
  /** Must not decompress the body, or a truncated export goes unnoticed. Default: `rawFetch`. */
  readonly fetch?: typeof fetch;
  readonly idleTimeoutMs?: number;
  readonly now?: () => number;
}

export class MixpanelClient {
  private readonly exportHost: string;
  private readonly queryHost: string;
  private readonly projectId: string;
  private readonly authorization: string;
  private readonly secrets: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: MixpanelClientOptions) {
    this.exportHost = MIXPANEL_EXPORT_HOSTS[options.region];
    this.queryHost = MIXPANEL_QUERY_HOSTS[options.region];
    this.projectId = validateMixpanelProjectId(options.projectId);
    const pair = parseMixpanelServiceAccount(options.serviceAccount);
    this.authorization = `Basic ${basicCredentials(pair)}`;
    this.secrets = mixpanelSecretForms(pair);
    this.fetchImpl = options.fetch ?? rawFetch;
    this.idleTimeoutMs = options.idleTimeoutMs ?? EXPORT_IDLE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Streams the decompressed NDJSON of `[fromDay, toDay]` (inclusive, project-timezone dates).
   * Ends normally only after the whole response arrived intact; otherwise throws
   * `MixpanelExportError`. `limit` is never sent: it would cut the export silently. `where`, when
   * given, is Mixpanel's server-side row filter (`mixpanel-filter.ts`).
   */
  async *exportEvents(fromDay: string, toDay: string, where?: string): AsyncGenerator<Uint8Array> {
    const query = new URLSearchParams({
      project_id: this.projectId,
      from_date: fromDay,
      to_date: toDay,
      time_in_ms: "true",
    });
    if (where !== undefined) query.set("where", where);
    const url = `https://${this.exportHost}/api/2.0/export?${query}`;
    yield* this.request(`Mixpanel export ${fromDay}..${toDay}`, url, {
      method: "GET",
      headers: { accept: "application/x-ndjson, text/plain, application/json" },
    });
  }

  /**
   * Reads one page of the current user profiles. Pages of one result share a `session_id`, whose
   * lifetime Mixpanel does not document, so any answer to a later page that does not continue the
   * same result is `session_lost`.
   */
  async fetchProfilePage(request: ProfilePageRequest): Promise<ProfilePage> {
    const { page, sessionId = null, sinceDay = null, timeoutMs } = request;
    const form = new URLSearchParams();
    if (sinceDay) form.set("where", `properties["$last_seen"] >= "${sinceDay}T00:00:00"`);
    if (page > 0) {
      if (sessionId === null) throw new TypeError("a later profile page needs a session ID");
      form.set("session_id", sessionId);
      form.set("page", String(page));
    }
    const what = `Mixpanel profiles page ${page}`;
    const query = new URLSearchParams({ project_id: this.projectId });
    const chunks: Uint8Array[] = [];
    try {
      const url = `https://${this.queryHost}/api/query/engage?${query}`;
      for await (const chunk of this.request(
        what,
        url,
        {
          method: "POST",
          body: form.toString(),
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
        },
        timeoutMs,
      )) {
        chunks.push(chunk);
      }
    } catch (err) {
      // The same query was accepted for page 0, so what Mixpanel refuses now is the session.
      if (page > 0 && err instanceof MixpanelExportError && err.kind === "failed") {
        throw new MixpanelExportError(err.message, "session_lost", {
          cause: err,
          summary: err.summary,
          ...(err.status !== undefined ? { status: err.status } : {}),
        });
      }
      throw err;
    }

    let answer: unknown;
    try {
      answer = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    } catch {
      // Without the parser's message, which can quote a profile.
      throw new MixpanelExportError(`${what}: the response is not complete JSON`, "transient");
    }
    const body = (typeof answer === "object" && answer !== null ? answer : {}) as Record<
      string,
      unknown
    >;
    const session = typeof body.session_id === "string" && body.session_id ? body.session_id : null;
    const pageSize = isCount(body.page_size) && body.page_size > 0 ? body.page_size : null;
    const problem =
      !Array.isArray(body.results) || (page === 0 && pageSize === null)
        ? "unexpected response"
        : page === 0 && !isCount(body.total)
          ? "the response has no total"
          : body.page !== undefined && body.page !== page
            ? "the response is for another page"
            : page > 0 && session !== null && session !== sessionId
              ? "the response belongs to another session"
              : null;
    if (problem !== null) {
      throw new MixpanelExportError(`${what}: ${problem}`, page === 0 ? "failed" : "session_lost");
    }
    return {
      sessionId: session ?? sessionId,
      pageSize,
      total: isCount(body.total) ? body.total : null,
      profiles: body.results as unknown[],
    };
  }

  /** How many profiles a full import would fetch. One request. */
  async countProfiles(): Promise<{ readonly total: number; readonly pageSize: number }> {
    const { total, pageSize } = await this.fetchProfilePage({ page: 0 });
    return { total: total as number, pageSize: pageSize as number };
  }

  /** Sends one request and streams its decompressed body. */
  private async *request(
    what: string,
    url: string,
    init: {
      readonly method: string;
      readonly body?: string;
      readonly headers: Readonly<Record<string, string>>;
    },
    timeoutMs?: number,
  ): AsyncGenerator<Uint8Array> {
    const controller = new AbortController();
    let overallTimer: NodeJS.Timeout | undefined;
    const overall =
      timeoutMs === undefined
        ? undefined
        : new Promise<never>((_, reject) => {
            overallTimer = setTimeout(
              () =>
                reject(
                  new MixpanelExportError(
                    `no complete answer within ${Math.round(timeoutMs / 1_000)}s`,
                    "transient",
                  ),
                ),
              Math.max(0, timeoutMs),
            );
          });
    overall?.catch(() => {});
    try {
      const res = await this.withIdleTimeout(
        this.fetchImpl(url, {
          ...init,
          redirect: "error",
          signal: controller.signal,
          headers: {
            authorization: this.authorization,
            "accept-encoding": "gzip",
            ...init.headers,
          },
        }),
        overall,
      );
      if (!res.ok) throw await this.httpError(res, what, overall);
      yield* this.decodeBody(res, overall);
    } catch (err) {
      throw this.wrap(err, what);
    } finally {
      clearTimeout(overallTimer);
      // Also runs when the consumer stops early, so a failed batch does not keep downloading.
      controller.abort();
    }
  }

  private async *decodeBody(res: Response, overall?: Promise<never>): AsyncGenerator<Uint8Array> {
    const reader = res.body?.getReader();
    try {
      yield* this.decode(res, this.readBody(reader, overall));
    } finally {
      // Releases the connection when reading stops early, also for a `fetch` that ignores the
      // abort signal. Here and not in `readBody`, which may not have started or may be waiting.
      reader?.cancel().catch(() => {});
    }
  }

  private async *decode(
    res: Response,
    chunks: AsyncGenerator<Uint8Array>,
  ): AsyncGenerator<Uint8Array> {
    // Two bytes decide whether this is gzip. The header alone cannot: an injected `fetch` may have
    // decompressed the body and left the header in place.
    let head = Buffer.alloc(0);
    while (head.length < 2) {
      const next = await chunks.next();
      if (next.done) break;
      head = Buffer.concat([head, next.value]);
    }
    async function* whole(): AsyncGenerator<Uint8Array> {
      if (head.length > 0) yield head;
      yield* { [Symbol.asyncIterator]: () => chunks };
    }
    if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
      const gunzip = createGunzip();
      // `pipeline` hands a body error on to `gunzip`, and the loop below throws it.
      pipeline(Readable.from(whole()), gunzip, () => {});
      for await (const chunk of gunzip) yield chunk as Buffer;
      return;
    }
    if (head.length === 0 && res.headers.get("content-length")?.trim() !== "0") {
      const encoding = res.headers.get("content-encoding") ?? "";
      // Even an empty gzip stream has a header, so this body was cut off before its first byte.
      if (/gzip/i.test(encoding)) {
        throw new MixpanelExportError("empty body declared as gzip", "transient");
      }
    }
    yield* whole();
  }

  private async *readBody(
    reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
    overall?: Promise<never>,
  ): AsyncGenerator<Uint8Array> {
    if (!reader) return;
    while (true) {
      const { done, value } = await this.withIdleTimeout(reader.read(), overall);
      if (done) return;
      yield value;
    }
  }

  /**
   * Counts only time spent waiting for Mixpanel, not time the consumer spends on a chunk. Also
   * settles when `overall`, the limit of the whole request, rejects.
   */
  private async withIdleTimeout<T>(pending: Promise<T>, overall?: Promise<never>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new MixpanelExportError(
              `no data for ${Math.round(this.idleTimeoutMs / 1_000)}s`,
              "transient",
            ),
          ),
        this.idleTimeoutMs,
      );
    });
    try {
      return await Promise.race(overall ? [pending, idle, overall] : [pending, idle]);
    } finally {
      clearTimeout(timer);
      // The loser of the race is settled later by `controller.abort()`.
      pending.catch(() => {});
    }
  }

  private async httpError(
    res: Response,
    what: string,
    overall?: Promise<never>,
  ): Promise<MixpanelExportError> {
    const status = res.status;
    const detail = await this.errorDetail(res, overall);
    const summary = `${what}: HTTP ${status}`;
    const message = `${summary}${detail ? ` (${detail})` : ""}`;
    if (status === 429) {
      return new MixpanelExportError(message, "rate_limited", {
        status,
        summary,
        retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after"), this.now()),
      });
    }
    if (status === 401 || status === 403) {
      const hint = "; check the region, the project ID and the service account's role";
      return new MixpanelExportError(`${message}${hint}`, "auth", {
        status,
        summary: `${summary}${hint}`,
      });
    }
    const transient = status === 408 || status >= 500;
    return new MixpanelExportError(message, transient ? "transient" : "failed", {
      status,
      summary,
    });
  }

  /** The status decides what happens next, so a body that cannot be read only loses the detail. */
  private async errorDetail(res: Response, overall?: Promise<never>): Promise<string> {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for await (const chunk of this.decodeBody(res, overall)) {
        chunks.push(chunk);
        bytes += chunk.byteLength;
        if (bytes >= ERROR_BODY_MAX_BYTES) break;
      }
    } catch {
      // Keep what arrived.
    }
    const body = Buffer.concat(chunks).toString("utf-8").replace(/\s+/g, " ").trim();
    // Redact before cutting, or a secret across the cut would leave half of itself behind.
    return redactSecrets(body, this.secrets).slice(0, ERROR_DETAIL_MAX_CHARS);
  }

  private wrap(err: unknown, what: string): MixpanelExportError {
    if (err instanceof MixpanelExportError) {
      return err.message.startsWith(what)
        ? err
        : new MixpanelExportError(`${what}: ${err.message}`, err.kind, {
            cause: err,
            summary: `${what}: ${err.summary}`,
            ...(err.status !== undefined ? { status: err.status } : {}),
          });
    }
    if (err instanceof RedirectRefusedError) {
      return new MixpanelExportError(`${what}: ${err.message}`, "failed");
    }
    const detail = describeNetworkError(err, this.secrets);
    const kind = classifyFetchError(err) === "fatal" ? "unreachable" : "transient";
    return new MixpanelExportError(`${what}: ${detail}`, kind);
  }
}
