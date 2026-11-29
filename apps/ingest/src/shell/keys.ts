import { ConfigError } from "./config.ts";

/**
 * Write key → project lookup.
 *
 * v0 keeps the mapping in the Worker secret `INGEST_WRITE_KEYS` (brief 6.1: no KV and no
 * Durable Objects in `hapsu-ingest`; work plan 8-2). Worker secrets are Cloudflare's
 * per-Worker mechanism for sensitive configuration; Secrets Store is account-wide and still
 * in open beta, and nothing else needs these keys, so a Worker secret fits.
 *
 * Secret format: one JSON object, write key → project ID.
 *
 *   {"<write key>": "<project id>", "<another key>": "<project id>"}
 *
 * Several keys may map to one project (rotation: add the new key, ship the app, remove the
 * old one). A Worker secret holds at most 5 KB, which is roughly 50 keys of 40 characters.
 *
 * - Add, rotate or revoke: edit the JSON and run
 *   `wrangler secret put INGEST_WRITE_KEYS [--env staging]`. That uploads and deploys a new
 *   Worker version immediately; new isolates read the new value (with gradual deployments use
 *   `wrangler versions secret put` and deploy the version).
 * - A revoked key is answered 401 like any unknown key.
 *
 * Keys are never logged. The resolver compares SHA-256 digests in constant time against every
 * entry, so the answer time does not depend on which key matched or how much of it did.
 */
export interface ResolvedKey {
  readonly projectId: string;
  /** Non-secret, stable identifier of the key for the rate limiter (hex SHA-256 prefix). */
  readonly limiterKey: string;
}

export interface KeyResolver {
  /** The project for a write key, or null when the key is unknown. */
  resolve(writeKey: string): Promise<ResolvedKey | null>;
}

interface Entry {
  readonly digest: Uint8Array;
  readonly resolved: ResolvedKey;
}

const encoder = new TextEncoder();

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves keys from the JSON mapping held in a Worker secret. */
export class SecretKeyResolver implements KeyResolver {
  private constructor(private readonly entries: readonly Entry[]) {}

  /** Parses and validates the secret. Throws ConfigError without echoing its content. */
  static async fromSecret(raw: string | undefined): Promise<SecretKeyResolver> {
    if (raw === undefined || raw.trim() === "") {
      throw new ConfigError("secret INGEST_WRITE_KEYS is not set");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConfigError("secret INGEST_WRITE_KEYS is not valid JSON");
    }
    if (!isRecord(parsed)) {
      throw new ConfigError("secret INGEST_WRITE_KEYS must be a JSON object");
    }
    const entries: Entry[] = [];
    for (const [key, projectId] of Object.entries(parsed)) {
      if (key.trim() === "" || typeof projectId !== "string" || projectId.trim() === "") {
        // The position, never the key, identifies the bad entry.
        throw new ConfigError(
          `secret INGEST_WRITE_KEYS entry ${entries.length + 1} needs a non-empty key and project ID`,
        );
      }
      const digest = await sha256(key);
      entries.push({ digest, resolved: { projectId, limiterKey: hex(digest.slice(0, 16)) } });
    }
    if (entries.length === 0) {
      throw new ConfigError("secret INGEST_WRITE_KEYS has no keys");
    }
    return new SecretKeyResolver(entries);
  }

  async resolve(writeKey: string): Promise<ResolvedKey | null> {
    const digest = await sha256(writeKey);
    let match: ResolvedKey | null = null;
    // No early exit: every entry is compared whatever matched.
    for (const entry of this.entries) {
      if (crypto.subtle.timingSafeEqual(digest, entry.digest)) match = entry.resolved;
    }
    return match;
  }
}

let cached: { raw: string | undefined; resolver: Promise<SecretKeyResolver> } | null = null;

/** The resolver for the current secret value, built once per isolate. */
export function keyResolverFromSecret(raw: string | undefined): Promise<KeyResolver> {
  if (cached === null || cached.raw !== raw) {
    const resolver = SecretKeyResolver.fromSecret(raw);
    cached = { raw, resolver };
    // A bad secret is retried on the next request rather than cached as a failure.
    resolver.catch(() => {
      if (cached?.resolver === resolver) cached = null;
    });
  }
  return cached.resolver;
}
