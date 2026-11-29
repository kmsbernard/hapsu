/**
 * Cloudflare Access, off unless ACCESS_AUD is set. When Access protects this Worker
 * (Worker-level Access, or an Access application on its hostname), the runtime sets
 * `ctx.access` on requests Access authenticated; Cloudflare recommends reading it rather than
 * validating the Cf-Access-Jwt-Assertion JWT by hand. Headers are never trusted here: a client
 * can send any Cf-Access-* header, but only the platform sets `ctx.access`.
 */

import type { Env } from "../env.ts";
import { type AuthMethod, type AuthOutcome, FULL_DATA_SCOPE } from "./types.ts";

export const accessAuth: AuthMethod = {
  name: "access",
  async authenticate(_request: Request, env: Env, ctx: ExecutionContext): Promise<AuthOutcome> {
    const expectedAud = env.ACCESS_AUD?.trim();
    if (!expectedAud) return { kind: "absent" };
    const access = ctx.access;
    if (!access) return { kind: "absent" };
    if (access.aud !== expectedAud) {
      return { kind: "rejected", method: "access", reason: "Access audience mismatch" };
    }
    return {
      kind: "authenticated",
      principal: { method: "access", id: "access", dataScope: FULL_DATA_SCOPE },
    };
  },
};
