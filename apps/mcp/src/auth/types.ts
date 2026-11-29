/**
 * Pluggable request authentication. Each AuthMethod looks at one kind of credential; the
 * authenticator (index.ts) runs them in order. The MCP transport never sees credentials: it
 * only runs after a method accepted the request, and receives the Principal.
 */

import type { Env } from "../env.ts";

/** Who made an authenticated request. Holds no secret: safe to log and to key caches on. */
export interface Principal {
  /** The method that accepted the request ("bearer", "access"). */
  readonly method: string;
  /** Non-secret label of the credential, e.g. "token#2" (its position in MCP_AUTH_TOKENS). */
  readonly id: string;
  /**
   * Which data the principal may read. Cached tool results are shared only within one scope.
   * Every v0 principal reads the whole dataset ("all"): project_id is a convenience label, not
   * a security boundary (brief 6.3). A method that grants narrower access must set its own.
   */
  readonly dataScope: string;
}

export type AuthOutcome =
  /** The method's credential was present and valid. */
  | { readonly kind: "authenticated"; readonly principal: Principal }
  /** The method's credential was present but wrong. */
  | { readonly kind: "rejected"; readonly method: string; readonly reason: string }
  /** The request carries no credential for this method, or the method is not configured. */
  | { readonly kind: "absent" };

export interface AuthMethod {
  readonly name: string;
  authenticate(request: Request, env: Env, ctx: ExecutionContext): Promise<AuthOutcome>;
}

/** Every v0 principal reads the whole dataset; see Principal.dataScope. */
export const FULL_DATA_SCOPE = "all";
