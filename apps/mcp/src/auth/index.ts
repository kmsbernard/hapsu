/**
 * Runs the configured AuthMethods in order and either returns the Principal or the 401 to send.
 * Adding a method (OAuth resource server, mTLS, ...) means adding it to AUTH_METHODS; the MCP
 * transport and the tools stay unchanged.
 */

import type { Env } from "../env.ts";
import { accessAuth } from "./access.ts";
import { bearerAuth, configuredTokens } from "./bearer.ts";
import type { AuthMethod, Principal } from "./types.ts";

export { configuredTokens, MIN_TOKEN_LENGTH, matchToken } from "./bearer.ts";
export type { AuthMethod, AuthOutcome, Principal } from "./types.ts";

export const AUTH_METHODS: readonly AuthMethod[] = [bearerAuth, accessAuth];

const REALM = "hapsu-mcp";

export type AuthResult =
  | { readonly ok: true; readonly principal: Principal }
  | { readonly ok: false; readonly response: Response };

export async function authenticate(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  methods: readonly AuthMethod[] = AUTH_METHODS,
): Promise<AuthResult> {
  let rejected: { method: string; reason: string } | undefined;
  for (const method of methods) {
    const outcome = await method.authenticate(request, env, ctx);
    if (outcome.kind === "authenticated") return { ok: true, principal: outcome.principal };
    if (outcome.kind === "rejected") rejected ??= outcome;
  }

  // Never log the credential itself: only which method refused it and why.
  const { tokens, ignored } = configuredTokens(env.MCP_AUTH_TOKENS);
  if (tokens.length === 0 && !env.ACCESS_AUD?.trim()) {
    console.warn(
      JSON.stringify({
        msg: "auth: no credentials configured; every request is refused",
        ignored_tokens: ignored,
      }),
    );
  }
  if (rejected) console.warn(JSON.stringify({ msg: "auth: rejected", ...rejected }));
  return { ok: false, response: unauthorized(rejected !== undefined) };
}

/**
 * 401 with an RFC 6750 challenge. `invalid_token` only when a credential was presented. There is
 * no `resource_metadata` parameter: this server is not an OAuth resource server, so clients
 * must not start OAuth discovery against it.
 */
export function unauthorized(invalidToken: boolean): Response {
  const challenge = invalidToken
    ? `Bearer realm="${REALM}", error="invalid_token", error_description="The access token is not valid"`
    : `Bearer realm="${REALM}"`;
  return Response.json(
    {
      error: "unauthorized",
      message: invalidToken
        ? "The credential was not accepted."
        : 'Send "Authorization: Bearer <token>" with a token from the server operator.',
    },
    { status: 401, headers: { "WWW-Authenticate": challenge, "Cache-Control": "no-store" } },
  );
}
