/**
 * Mixpanel Raw Data Export client (spec `6.9.mixpanel`, design §3.1 and §3.6).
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

/** Longest silence, before or between bytes, that counts as a stalled export. */
export const EXPORT_IDLE_TIMEOUT_MS = 5 * 60_000;
const ERROR_BODY_MAX_BYTES = 4_096;
const ERROR_DETAIL_MAX_CHARS = 300;

/**
 * - `transient`: the same request can succeed later (network, 408, 5xx, incomplete body).
 * - `rate_limited`: HTTP 429. Wait much longer than for a transient failure.
 * - `auth`: HTTP 401 or 403.
 * - `unreachable`: TLS or certificate failure.
 * - `failed`: anything else. The same request will fail again.
 */
export type MixpanelErrorKind = "transient" | "rate_limited" | "auth" | "unreachable" | "failed";

export class MixpanelExportError extends Error {
  override name = "MixpanelExportError";
  readonly kind: MixpanelErrorKind;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    kind: MixpanelErrorKind,
    options: {
      readonly status?: number;
      readonly retryAfterMs?: number | undefined;
      readonly cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.kind = kind;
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
  private readonly host: string;
  private readonly projectId: string;
  private readonly authorization: string;
  private readonly secrets: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: MixpanelClientOptions) {
    this.host = MIXPANEL_EXPORT_HOSTS[options.region];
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
   * `MixpanelExportError`. `limit` is never sent: it would cut the export silently.
   */
  async *exportEvents(fromDay: string, toDay: string): AsyncGenerator<Uint8Array> {
    const query = new URLSearchParams({
      project_id: this.projectId,
      from_date: fromDay,
      to_date: toDay,
      time_in_ms: "true",
    });
    const url = `https://${this.host}/api/2.0/export?${query}`;
    const what = `Mixpanel export ${fromDay}..${toDay}`;
    const controller = new AbortController();
    try {
      const res = await this.withIdleTimeout(
        this.fetchImpl(url, {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
          headers: {
            authorization: this.authorization,
            accept: "application/x-ndjson, text/plain, application/json",
            "accept-encoding": "gzip",
          },
        }),
      );
      if (!res.ok) throw await this.httpError(res, what);
      yield* this.decodeBody(res);
    } catch (err) {
      throw this.wrap(err, what);
    } finally {
      // Also runs when the consumer stops early, so a failed batch does not keep downloading.
      controller.abort();
    }
  }

  private async *decodeBody(res: Response): AsyncGenerator<Uint8Array> {
    const reader = res.body?.getReader();
    try {
      yield* this.decode(res, this.readBody(reader));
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
  ): AsyncGenerator<Uint8Array> {
    if (!reader) return;
    while (true) {
      const { done, value } = await this.withIdleTimeout(reader.read());
      if (done) return;
      yield value;
    }
  }

  /** Counts only time spent waiting for Mixpanel, not time the consumer spends on a chunk. */
  private async withIdleTimeout<T>(pending: Promise<T>): Promise<T> {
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
      return await Promise.race([pending, idle]);
    } finally {
      clearTimeout(timer);
      // The loser of the race is settled later by `controller.abort()`.
      pending.catch(() => {});
    }
  }

  private async httpError(res: Response, what: string): Promise<MixpanelExportError> {
    const status = res.status;
    const detail = await this.errorDetail(res);
    const message = `${what}: HTTP ${status}${detail ? ` (${detail})` : ""}`;
    if (status === 429) {
      return new MixpanelExportError(message, "rate_limited", {
        status,
        retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after"), this.now()),
      });
    }
    if (status === 401 || status === 403) {
      return new MixpanelExportError(
        `${message}; check the region, the project ID and the service account's role`,
        "auth",
        { status },
      );
    }
    const transient = status === 408 || status >= 500;
    return new MixpanelExportError(message, transient ? "transient" : "failed", { status });
  }

  /** The status decides what happens next, so a body that cannot be read only loses the detail. */
  private async errorDetail(res: Response): Promise<string> {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for await (const chunk of this.decodeBody(res)) {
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
        : new MixpanelExportError(`${what}: ${err.message}`, err.kind, { cause: err });
    }
    if (err instanceof RedirectRefusedError) {
      return new MixpanelExportError(`${what}: ${err.message}`, "failed");
    }
    const detail = describeNetworkError(err, this.secrets);
    const kind = classifyFetchError(err) === "fatal" ? "unreachable" : "transient";
    return new MixpanelExportError(`${what}: ${detail}`, kind);
  }
}
