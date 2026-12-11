/**
 * The GDPR queue's object store: an R2 bucket through R2's S3 API, the path that supports the
 * conditional writes the queue contract needs (PutObject with `If-Match` / `If-None-Match: *`,
 * 412 on a failed precondition). Requests are signed with aws4fetch, the client Cloudflare's
 * R2 docs give for JavaScript; the job (apps/jobs/container store.py) uses the same API.
 */

import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { describeNetworkError, fetchWithRetry, NetworkRetryError, type RetryDeps } from "../net.ts";

export interface StoredObject {
  readonly data: Uint8Array;
  /** Strong ETag exactly as R2 sent it, quotes included. */
  readonly etag: string;
}

export interface PutOptions {
  /** Write only if the object's current ETag is this one (sent unchanged in If-Match). */
  readonly ifMatch?: string;
  /** Write only if the object does not exist. */
  readonly ifNoneMatch?: true;
  /** MIME Content-Type (default: "application/json"). */
  readonly contentType?: string;
}

export interface ObjectStore {
  /** Where the objects live, for messages (`r2://bucket/prefix`). Never contains secrets. */
  describe(key: string): string;
  get(key: string): Promise<StoredObject | null>;
  /** Returns the new ETag. Throws PreconditionFailed on 412. */
  put(key: string, data: string | Uint8Array, options?: PutOptions): Promise<string>;
  /** Deletes an object; 404 is treated as already absent. */
  delete?(key: string): Promise<void>;
  /** Lists keys under `prefix + subPrefix` (returned relative to `prefix`). */
  list?(subPrefix?: string): Promise<string[]>;
}

export class StoreError extends Error {
  override name = "StoreError";
}

/** A conditional write lost: the object changed (If-Match) or exists (If-None-Match). */
export class PreconditionFailed extends StoreError {
  override name = "PreconditionFailed";
}

/**
 * Checks an ETag header and returns it unchanged (quoted strong form, `"<md5>"`), which is
 * what `If-Match` must carry back. R2 sends a weak ETag (`W/"..."`) on a read that accepted
 * gzip, and If-Match uses strong comparison, so a weak ETag never matches and every
 * conditional PUT would get 412. Reads therefore ask for identity encoding, and a weak or
 * missing ETag is an error rather than something to repair.
 */
export function strongEtag(header: string | null, what: string): string {
  const value = (header ?? "").trim();
  if (value.startsWith("W/")) {
    throw new StoreError(
      `${what}: R2 returned a weak ETag; cannot make a conditional write with it`,
    );
  }
  if (!/^"[^"]+"$/.test(value)) throw new StoreError(`${what}: R2 returned no usable ETag`);
  return value;
}

export interface R2Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface R2StoreConfig {
  readonly accountId: string;
  readonly bucket: string;
  readonly prefix: string;
  readonly credentials: R2Credentials;
  readonly fetch?: typeof fetch;
  /** Defaults to https://<account>.r2.cloudflarestorage.com. */
  readonly endpoint?: string;
  /** Optional retry configuration for transient network / 429 / 5xx R2 responses. */
  readonly retry?: RetryDeps & {
    readonly maxAttempts?: number;
    readonly maxElapsedMs?: number;
  };
}

export class R2Store implements ObjectStore {
  private readonly client: AwsClient;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;
  private readonly retryConfig: R2StoreConfig["retry"];

  constructor(private readonly config: R2StoreConfig) {
    this.client = new AwsClient({
      accessKeyId: config.credentials.accessKeyId,
      secretAccessKey: config.credentials.secretAccessKey,
      service: "s3",
      region: "auto",
      retries: 0,
    });
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.endpoint = config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`;
    this.retryConfig = config.retry;
  }

  describe(key: string): string {
    return `r2://${this.config.bucket}/${this.config.prefix}${key}`;
  }

  private url(key: string): string {
    const fullKey = `${this.config.prefix}${key}`;
    const path = fullKey.split("/").map(encodeURIComponent).join("/");
    return `${this.endpoint}/${encodeURIComponent(this.config.bucket)}/${path}`;
  }

  private async send(
    method: string,
    key: string,
    headers: Record<string, string>,
    body?: string | Uint8Array,
  ): Promise<Response> {
    const contentSha256 = createHash("sha256")
      .update(body ?? "")
      .digest("hex");
    const bodyPayload =
      body !== undefined ? (typeof body === "string" ? body : Buffer.from(body)) : undefined;
    const signRequest = async () =>
      this.client.sign(this.url(key), {
        method,
        headers: {
          ...headers,
          "x-amz-content-sha256": contentSha256,
        },
        ...(bodyPayload !== undefined ? { body: bodyPayload } : {}),
      });

    if (this.retryConfig) {
      try {
        const result = await fetchWithRetry(
          async (signal) => {
            const req = await signRequest();
            return this.fetchImpl(req, { signal });
          },
          {
            idempotent: true,
            maxElapsedMs: 60_000,
            secrets: [this.config.credentials.secretAccessKey, this.config.accountId],
            ...this.retryConfig,
          },
        );
        return result.response;
      } catch (err) {
        throw new StoreError(
          `R2 ${method} ${this.describe(key)}: ${err instanceof NetworkRetryError ? err.message : err instanceof Error ? err.name : "network error"}`,
        );
      }
    }

    const request = await signRequest();
    try {
      return await this.fetchImpl(request);
    } catch (err) {
      throw new StoreError(
        `R2 ${method} ${this.describe(key)}: ${err instanceof Error ? err.name : "network error"}`,
      );
    }
  }

  async get(key: string): Promise<StoredObject | null> {
    const res = await this.send("GET", key, { "accept-encoding": "identity" });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new StoreError(`R2 GET ${this.describe(key)}: HTTP ${res.status}${hint(res.status)}`);
    }
    const body = await readBody(`R2 GET ${this.describe(key)}`, () => res.arrayBuffer());
    return {
      data: new Uint8Array(body),
      etag: strongEtag(res.headers.get("etag"), `R2 GET ${this.describe(key)}`),
    };
  }

  async put(key: string, data: string | Uint8Array, options: PutOptions = {}): Promise<string> {
    const headers: Record<string, string> = {
      "content-type": options.contentType ?? "application/json",
    };
    if (options.ifMatch !== undefined) headers["if-match"] = options.ifMatch;
    if (options.ifNoneMatch) headers["if-none-match"] = "*";
    const res = await this.send("PUT", key, headers, data);
    await res.body?.cancel();
    if (res.status === 412)
      throw new PreconditionFailed(`${this.describe(key)}: precondition failed`);
    if (res.status !== 200) {
      throw new StoreError(`R2 PUT ${this.describe(key)}: HTTP ${res.status}${hint(res.status)}`);
    }
    // Not validated: the write has succeeded, and every update re-reads before writing.
    return res.headers.get("etag") ?? "";
  }

  async delete(key: string): Promise<void> {
    const res = await this.send("DELETE", key, {});
    await res.body?.cancel();
    if (res.status === 200 || res.status === 204 || res.status === 404) return;
    throw new StoreError(`R2 DELETE ${this.describe(key)}: HTTP ${res.status}${hint(res.status)}`);
  }

  async list(subPrefix = ""): Promise<string[]> {
    const fullPrefix = `${this.config.prefix}${subPrefix}`;
    const bucketUrl = `${this.endpoint}/${encodeURIComponent(this.config.bucket)}`;
    const keys: string[] = [];
    let token: string | undefined;
    for (let round = 0; round < 10_000; round++) {
      const q = new URLSearchParams({ "list-type": "2", "max-keys": "1000" });
      if (fullPrefix) q.set("prefix", fullPrefix);
      if (token) q.set("continuation-token", token);
      const url = `${bucketUrl}?${q}`;
      const signRequest = () => this.client.sign(url, { method: "GET" });
      let res: Response;
      if (this.retryConfig) {
        try {
          const result = await fetchWithRetry(
            async (signal) => {
              const req = await signRequest();
              return this.fetchImpl(req, { signal });
            },
            {
              idempotent: true,
              maxElapsedMs: 60_000,
              secrets: [this.config.credentials.secretAccessKey, this.config.accountId],
              ...this.retryConfig,
            },
          );
          res = result.response;
        } catch (err) {
          throw new StoreError(
            `R2 LIST ${this.describe(subPrefix)}: ${err instanceof NetworkRetryError ? err.message : err instanceof Error ? err.name : "network error"}`,
          );
        }
      } else {
        const req = await signRequest();
        try {
          res = await this.fetchImpl(req);
        } catch (err) {
          throw new StoreError(
            `R2 LIST ${this.describe(subPrefix)}: ${err instanceof Error ? err.name : "network error"}`,
          );
        }
      }
      const xml = await readBody(`R2 LIST ${this.describe(subPrefix)}`, () => res.text());
      if (res.status !== 200) {
        throw new StoreError(
          `R2 LIST ${this.describe(subPrefix)}: HTTP ${res.status}${hint(res.status)}`,
        );
      }
      const page = parseListObjectsV2Xml(xml);
      for (const rawKey of page.keys) {
        keys.push(
          this.config.prefix && rawKey.startsWith(this.config.prefix)
            ? rawKey.slice(this.config.prefix.length)
            : rawKey,
        );
      }
      if (!page.isTruncated || !page.nextContinuationToken) break;
      token = page.nextContinuationToken;
    }
    return keys;
  }
}

/** A connection lost mid-body is a network failure like any other, not an unknown error. */
async function readBody<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    throw new StoreError(
      `${what}: network error while reading the response: ${describeNetworkError(err)}`,
    );
  }
}

function decodeS3Xml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&");
}

/** Parses an S3 ListObjectsV2 XML response into keys and pagination state. */
export function parseListObjectsV2Xml(xml: string): {
  readonly keys: string[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken?: string;
} {
  const keys = [...xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => decodeS3Xml(m[1] as string));
  const truncatedMatch = /<IsTruncated>([\s\S]*?)<\/IsTruncated>/.exec(xml);
  const nextMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  const nextToken = nextMatch ? decodeS3Xml(nextMatch[1] as string) : undefined;
  return {
    keys,
    isTruncated: truncatedMatch?.[1]?.trim() === "true",
    ...(nextToken ? { nextContinuationToken: nextToken } : {}),
  };
}

function hint(status: number): string {
  if (status === 401 || status === 403) {
    return " (the token was refused: it needs R2 Object Read & Write on this bucket)";
  }
  if (status === 404) return " (no such bucket?)";
  return "";
}

export const CF_API = "https://api.cloudflare.com/client/v4";

/**
 * R2 S3 credentials from a Cloudflare API token, R2's documented rule: access key ID = the
 * token's ID, secret = SHA-256 hex of the token value. The ID comes from the verify endpoint
 * (user tokens first, then account-owned tokens), as in the job's store.py.
 */
export async function r2CredentialsFromToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  retry: RetryDeps = {},
): Promise<R2Credentials> {
  for (const url of [
    `${CF_API}/user/tokens/verify`,
    `${CF_API}/accounts/${accountId}/tokens/verify`,
  ]) {
    let res: Response;
    try {
      const result = await fetchWithRetry(
        (signal) => fetchImpl(url, { signal, headers: { authorization: `Bearer ${token}` } }),
        { idempotent: true, secrets: [token, accountId], ...retry },
      );
      res = result.response;
    } catch (err) {
      throw new StoreError(
        `token verify: ${err instanceof NetworkRetryError ? err.message : err instanceof Error ? err.name : "network error"}`,
      );
    }
    if (res.status === 200) {
      const body = (await res.json().catch(() => null)) as { result?: { id?: unknown } } | null;
      const id = body?.result?.id;
      if (typeof id === "string" && id) {
        return {
          accessKeyId: id,
          secretAccessKey: createHash("sha256").update(token).digest("hex"),
        };
      }
    } else {
      await res.body?.cancel();
    }
  }
  throw new StoreError("cannot derive R2 credentials: the API token could not be verified");
}
