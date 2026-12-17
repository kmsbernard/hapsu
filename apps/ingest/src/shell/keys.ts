import type { Env } from "../env.ts";
import { ConfigError } from "./config.ts";

/**
 * Write key → project lookup.
 *
 * v0 keeps the mapping in the plain-text Worker variable `INGEST_WRITE_KEYS` (brief 6.1: no KV
 * and no Durable Objects for the lookup; work plan 8-2; issue #320). A write key ships inside
 * client apps, so it is not a secret, and a variable can be read back: `hapsu keys` lists,
 * adds and removes keys through the Workers settings API. Instances created before 0.1.0-rc.6
 * hold the same JSON in a Worker secret of the same name until `hapsu keys migrate`; the Worker
 * reads `env.INGEST_WRITE_KEYS` either way.
 *
 * Format: one JSON object, write key → project ID.
 *
 *   {"<write key>": "<project id>", "<another key>": "<project id>"}
 *
 * Several keys may map to one project (rotation: add the new key, ship the app, remove the
 * old one). A Worker variable holds at most 5 KB, which is roughly 50 keys of 40 characters.
 *
 * - Add, rotate or revoke: `hapsu keys add` / `hapsu keys remove`. Each writes a new Worker
 *   version that is deployed immediately; new isolates read the new value.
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

/** Resolves keys from the JSON mapping in `INGEST_WRITE_KEYS` (variable, or legacy secret). */
export class SecretKeyResolver implements KeyResolver {
  private constructor(private readonly entries: readonly Entry[]) {}

  /** Parses and validates the map. Throws ConfigError without echoing its content. */
  static async fromSecret(raw: string | undefined): Promise<SecretKeyResolver> {
    if (raw === undefined || raw.trim() === "") {
      throw new ConfigError("INGEST_WRITE_KEYS is not set");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConfigError("INGEST_WRITE_KEYS is not valid JSON");
    }
    if (!isRecord(parsed)) {
      throw new ConfigError("INGEST_WRITE_KEYS must be a JSON object");
    }
    const entries: Entry[] = [];
    for (const [key, projectId] of Object.entries(parsed)) {
      if (key.trim() === "" || typeof projectId !== "string" || projectId.trim() === "") {
        // The position, never the key, identifies the bad entry.
        throw new ConfigError(
          `INGEST_WRITE_KEYS entry ${entries.length + 1} needs a non-empty key and project ID`,
        );
      }
      const digest = await sha256(key);
      entries.push({ digest, resolved: { projectId, limiterKey: hex(digest.slice(0, 16)) } });
    }
    if (entries.length === 0) {
      throw new ConfigError("INGEST_WRITE_KEYS has no keys");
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

/** The resolver for the current map value, built once per isolate. */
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

/**
 * Per-source webhook credential lookup (brief 6.2 Webhook Source Adapters, 6.7).
 *
 * Each webhook source has its own optional Worker secret `INGEST_WEBHOOK_<SOURCE>`, holding a
 * JSON array of `{project, token, signing_secret?}` entries. Absent or empty means no token
 * matches (webhook routes answer 401; SDK routes are unaffected). Malformed JSON or invalid
 * entries throw `ConfigError` (503) without echoing secret content.
 */
export interface ResolvedWebhookToken {
  readonly projectId: string;
  /**
   * Non-secret, stable identifier of the token for rate limiters and the quota DO
   * (32 hex chars of SHA-256 over `"webhook:<source>:<token>"`, domain-separated from write keys).
   */
  readonly limiterKey: string;
  /** Optional HMAC signing secret paired with this token entry. */
  readonly signingSecret?: string;
}

export interface WebhookTokenResolver {
  /** The project and optional signing secret for a webhook token, or null when unknown. */
  resolve(token: string): Promise<ResolvedWebhookToken | null>;
}

interface WebhookEntry {
  readonly digest: Uint8Array;
  readonly resolved: ResolvedWebhookToken;
}

/** Name of the Worker secret for a webhook source (e.g. `"revenuecat"` -> `"INGEST_WEBHOOK_REVENUECAT"`). */
export function webhookSecretName(source: string): string {
  return `INGEST_WEBHOOK_${source.toUpperCase()}`;
}

/** Reads `INGEST_WEBHOOK_<SOURCE>` from the Worker env. Throws ConfigError if bound as a non-string. */
export function webhookSecretFromEnv(env: Env, source: string): string | undefined {
  const name = webhookSecretName(source);
  const raw = (env as unknown as Record<string, unknown>)[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new ConfigError(`secret ${name} must be a string`);
  }
  return raw;
}

/**
 * Extracts the webhook token from the `Authorization` header, removing an optional `Bearer `
 * prefix (case-insensitive). Returns null when the header is missing or empty.
 */
export function extractWebhookToken(headers: Headers): string | null {
  const raw = headers.get("authorization");
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const stripped = trimmed.replace(/^bearer(?:\s+|$)/i, "").trim();
  return stripped === "" ? null : stripped;
}

/** Resolves webhook tokens from a per-source `INGEST_WEBHOOK_<SOURCE>` JSON array secret. */
export class SecretWebhookResolver implements WebhookTokenResolver {
  private constructor(private readonly entries: readonly WebhookEntry[]) {}

  static async fromSecret(source: string, raw: string | undefined): Promise<SecretWebhookResolver> {
    if (raw === undefined || raw.trim() === "") {
      return new SecretWebhookResolver([]);
    }
    const name = webhookSecretName(source);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConfigError(`secret ${name} is not valid JSON`);
    }
    if (!Array.isArray(parsed)) {
      throw new ConfigError(`secret ${name} must be a JSON array`);
    }
    const entries: WebhookEntry[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < parsed.length; i++) {
      const item: unknown = parsed[i];
      const pos = i + 1;
      if (!isRecord(item)) {
        throw new ConfigError(`secret ${name} entry ${pos} must be a JSON object`);
      }
      const { project, token, signing_secret: signingSecret } = item;
      if (typeof project !== "string" || project.trim() === "") {
        throw new ConfigError(`secret ${name} entry ${pos} needs a non-empty project`);
      }
      if (typeof token !== "string" || token.trim() === "") {
        throw new ConfigError(`secret ${name} entry ${pos} needs a non-empty token`);
      }
      if (token !== token.trim() || /^bearer(?:\s+|$)/i.test(token)) {
        throw new ConfigError(
          `secret ${name} entry ${pos} token must not have surrounding whitespace or a Bearer prefix`,
        );
      }
      if (
        signingSecret !== undefined &&
        (typeof signingSecret !== "string" || signingSecret.trim() === "")
      ) {
        throw new ConfigError(
          `secret ${name} entry ${pos} signing_secret must be a non-empty string`,
        );
      }
      const digest = await sha256(token);
      const digestHex = hex(digest);
      if (seen.has(digestHex)) {
        throw new ConfigError(`secret ${name} entry ${pos} duplicates an earlier token`);
      }
      seen.add(digestHex);
      const limiterDigest = await sha256(`webhook:${source}:${token}`);
      entries.push({
        digest,
        resolved: {
          projectId: project,
          limiterKey: hex(limiterDigest.slice(0, 16)),
          ...(signingSecret !== undefined ? { signingSecret } : {}),
        },
      });
    }
    return new SecretWebhookResolver(entries);
  }

  async resolve(token: string): Promise<ResolvedWebhookToken | null> {
    if (this.entries.length === 0) return null;
    const digest = await sha256(token);
    let match: ResolvedWebhookToken | null = null;
    // No early exit: every entry is compared whatever matched.
    for (const entry of this.entries) {
      if (crypto.subtle.timingSafeEqual(digest, entry.digest)) match = entry.resolved;
    }
    return match;
  }
}

const webhookCache = new Map<
  string,
  { raw: string | undefined; resolver: Promise<SecretWebhookResolver> }
>();

/** Per-source webhook resolver for the current secret value, built once per isolate. */
export function webhookResolverFromSecret(
  source: string,
  raw: string | undefined,
): Promise<WebhookTokenResolver> {
  const entry = webhookCache.get(source);
  if (entry === undefined || entry.raw !== raw) {
    const resolver = SecretWebhookResolver.fromSecret(source, raw);
    webhookCache.set(source, { raw, resolver });
    // A bad secret is retried on the next request rather than cached as a failure.
    resolver.catch(() => {
      if (webhookCache.get(source)?.resolver === resolver) webhookCache.delete(source);
    });
    return resolver;
  }
  return entry.resolver;
}
