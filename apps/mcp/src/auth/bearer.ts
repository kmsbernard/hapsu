/**
 * Static Bearer tokens (RFC 6750 header form only) for header-capable MCP clients such as
 * Claude Code and Cursor. Tokens come from the MCP_AUTH_TOKENS secret. Tokens in the query
 * string or the body are never read (MCP authorization spec: tokens MUST NOT be in the URI).
 */

import type { Env } from "../env.ts";
import { type AuthMethod, type AuthOutcome, FULL_DATA_SCOPE } from "./types.ts";

/** Shortest token accepted from configuration: 32 characters (e.g. `openssl rand -hex 32` gives 64). */
export const MIN_TOKEN_LENGTH = 32;

/** RFC 6750 b64token / RFC 7235 token68 characters. */
const TOKEN68 = /^[A-Za-z0-9\-._~+/]+=*$/;
/** `Bearer <token>`; the scheme is case-insensitive (RFC 7235 2.1). */
const BEARER_HEADER = /^Bearer +(\S+) *$/i;

export interface ConfiguredTokens {
  /** Usable tokens, in configuration order. */
  readonly tokens: readonly string[];
  /** Entries dropped as too short or with characters outside token68. Values are never kept. */
  readonly ignored: number;
}

/** Splits MCP_AUTH_TOKENS on commas and whitespace and drops values unfit to be a token. */
export function configuredTokens(raw: string | undefined): ConfiguredTokens {
  const entries = (raw ?? "").split(/[\s,]+/).filter((t) => t.length > 0);
  const tokens = entries.filter((t) => t.length >= MIN_TOKEN_LENGTH && TOKEN68.test(t));
  return { tokens, ignored: entries.length - tokens.length };
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

/**
 * Position of `presented` in `tokens`, or -1. Compares SHA-256 digests with
 * crypto.subtle.timingSafeEqual, so neither the token length nor the position of the first
 * differing character leaks through timing; every configured token is compared, match or not.
 */
export async function matchToken(presented: string, tokens: readonly string[]): Promise<number> {
  const presentedDigest = await sha256(presented);
  let match = -1;
  for (let i = 0; i < tokens.length; i++) {
    const equal = crypto.subtle.timingSafeEqual(presentedDigest, await sha256(tokens[i] as string));
    if (equal && match === -1) match = i;
  }
  return match;
}

export const bearerAuth: AuthMethod = {
  name: "bearer",
  async authenticate(request: Request, env: Env): Promise<AuthOutcome> {
    const header = request.headers.get("Authorization");
    if (header === null) return { kind: "absent" };
    const parsed = BEARER_HEADER.exec(header);
    if (!parsed) {
      // Another scheme (Basic, Digest, ...) or a malformed Bearer header.
      return /^Bearer\b/i.test(header)
        ? { kind: "rejected", method: "bearer", reason: "malformed Bearer header" }
        : { kind: "absent" };
    }
    const { tokens } = configuredTokens(env.MCP_AUTH_TOKENS);
    const index = await matchToken(parsed[1] as string, tokens);
    if (index === -1) return { kind: "rejected", method: "bearer", reason: "unknown token" };
    return {
      kind: "authenticated",
      principal: { method: "bearer", id: `token#${index + 1}`, dataScope: FULL_DATA_SCOPE },
    };
  },
};
