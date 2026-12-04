/**
 * Single mutable session state for `hapsu init` (P0-2, P0-3).
 *
 * Owns tokens, `CloudflareApi`, `WranglerRunner`, both redactors (`progressRedactor` and
 * `outRedactor`), token scope (`account` | `user`), and derived resume/reproduce commands so
 * no caller holds stale destructured clients or credentials after a mid-flow token swap.
 *
 * Security & consistency guarantees:
 *   1. Verify-before-commit: every replacement token is added to BOTH redactors immediately
 *      (never leaked on failure), then verified against the SAME `accountId` before updating
 *      the session. `accountId` never changes mid-session.
 *   2. Data-token swap guard (P0-2 Option A): inline swap of `HAPSU_DATA_TOKEN` (and deploy
 *      token in `--single-token` mode) is permitted ONLY before any token-bearing step
 *      (`compaction`, `snapshot_expiration`, `sink_*`, `deploy_mcp`, `deploy_cleanup`) has
 *      succeeded. Once a resource already holds the old token, callers must tear down and
 *      restart rather than leaving mixed tokens across sinks/catalog/Workers.
 */

import type { Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import { CloudflareApi } from "./api.ts";
import type { TokenScope } from "./blockers.ts";
import {
  type Check,
  checkDataToken,
  checkDeployTokenDetailed,
  checkSqlToken,
  DATA_TOKEN_ENV,
  SQL_TOKEN_ENV,
  type Tokens,
} from "./context.ts";
import type { Snapshot } from "./instance.ts";
import type { WranglerEnv, WranglerRunner } from "./wrangler.ts";

/** Step IDs that persist `HAPSU_DATA_TOKEN` (or `HAPSU_SQL_TOKEN`) inside Cloudflare resources. */
export const TOKEN_BEARING_STEPS: ReadonlySet<string> = new Set([
  "compaction",
  "snapshot_expiration",
  "sink_events",
  "sink_identity_edges",
  "deploy_mcp",
  "deploy_cleanup",
]);

export type TokenKind = "deploy" | "data" | "sql";

export type TokenCommitResult =
  | { readonly ok: true; readonly checks: readonly Check[] }
  | { readonly ok: false; readonly checks?: readonly Check[]; readonly error: string };

export interface InitSessionOptions {
  readonly accountId: string;
  readonly accountName?: string;
  readonly tokens: Tokens;
  readonly deployTokenScope?: TokenScope;
  readonly rawIo: Io;
  readonly progressRedactor: Redactor;
  readonly outRedactor: Redactor;
  readonly retry: RetryDeps;
  readonly wranglerFactory: (creds: WranglerEnv) => WranglerRunner;
  /** Env var names that were originally provided via environment (for stale-env warnings). */
  readonly initialEnvTokens?: ReadonlySet<string>;
  /** Initial account discovery snapshot (seeds P0-2 Option A swap guards on resume). */
  readonly initialSnapshot?: Snapshot;
}

export class InitSession {
  readonly accountId: string;
  readonly accountName?: string;
  private readonly rawIo: Io;
  readonly progressRedactor: Redactor;
  readonly outRedactor: Redactor;
  readonly progressIo: Io;
  readonly outIo: Io;
  private readonly retry: RetryDeps;
  private readonly wranglerFactory: (creds: WranglerEnv) => WranglerRunner;
  private readonly initialEnvTokens: ReadonlySet<string>;

  private _tokens: Tokens;
  private _deployTokenScope: TokenScope;
  private _api: CloudflareApi;
  private _wrangler: WranglerRunner;
  private _tokenBearingStepCompleted = false;
  private _mcpDeployed = false;
  private _upgradedPaidInSession = false;
  private _registeredSubdomainInSession = false;
  private readonly _replacedEnvTokens = new Set<string>();
  private readonly _pastedTokens = new Set<string>();

  constructor(options: InitSessionOptions) {
    this.accountId = options.accountId;
    if (options.accountName !== undefined) this.accountName = options.accountName;
    this.rawIo = options.rawIo;
    this.progressRedactor = options.progressRedactor;
    this.outRedactor = options.outRedactor;
    this.retry = options.retry;
    this.wranglerFactory = options.wranglerFactory;
    this.initialEnvTokens = options.initialEnvTokens ?? new Set();

    this._tokens = { ...options.tokens };
    this._deployTokenScope = options.deployTokenScope ?? "account";
    this.registerAllTokens(this._tokens);
    this.progressIo = this.progressRedactor.wrap(this.rawIo);
    this.outIo = this.outRedactor.wrap(this.rawIo);
    this._api = new CloudflareApi(
      this._tokens.deploy,
      this.accountId,
      this.rawIo.fetch,
      this.retry,
    );
    this._wrangler = this.wranglerFactory({
      token: this._tokens.deploy,
      accountId: this.accountId,
    });
    if (options.initialSnapshot) {
      this.syncFromSnapshot(options.initialSnapshot);
    }
  }

  get tokens(): Readonly<Tokens> {
    return this._tokens;
  }

  get deployTokenScope(): TokenScope {
    return this._deployTokenScope;
  }

  get api(): CloudflareApi {
    return this._api;
  }

  get wrangler(): WranglerRunner {
    return this._wrangler;
  }

  get tokenBearingStepCompleted(): boolean {
    return this._tokenBearingStepCompleted;
  }

  get upgradedPaidInSession(): boolean {
    return this._upgradedPaidInSession;
  }

  get registeredSubdomainInSession(): boolean {
    return this._registeredSubdomainInSession;
  }

  get replacedEnvTokens(): readonly string[] {
    return [...this._replacedEnvTokens];
  }

  get pastedTokens(): readonly string[] {
    return [...this._pastedTokens];
  }

  markStepCompleted(stepId: string): void {
    if (TOKEN_BEARING_STEPS.has(stepId)) {
      this._tokenBearingStepCompleted = true;
    }
    if (stepId === "deploy_mcp") {
      this._mcpDeployed = true;
    }
  }

  /**
   * Seeds P0-2 Option A swap guards from a `discover()` snapshot so resuming an instance (or
   * retrying after a client-side timeout where a sink/catalog write succeeded server-side)
   * never permits swapping a token after earlier resources already stored the previous value.
   */
  syncFromSnapshot(snapshot: Snapshot): void {
    if (
      snapshot.catalog?.credentialStatus === "present" ||
      snapshot.sinks.events !== undefined ||
      snapshot.sinks.identity_edges !== undefined ||
      snapshot.workers.mcp !== undefined ||
      snapshot.workers.cleanup !== undefined
    ) {
      this._tokenBearingStepCompleted = true;
    }
    if (snapshot.workers.mcp !== undefined) {
      this._mcpDeployed = true;
    }
  }

  markUpgradedPaid(): void {
    this._upgradedPaidInSession = true;
  }

  markRegisteredSubdomain(): void {
    this._registeredSubdomainInSession = true;
  }

  /** P0-2 Option A: data token swap is allowed only before any token-bearing step has succeeded. */
  canSwapDataToken(): boolean {
    return !this._tokenBearingStepCompleted;
  }

  /** P0-2 Option A: in `--single-token` mode, deploy token is also stored in resources. */
  canSwapDeployToken(): boolean {
    return !this._tokens.single || !this._tokenBearingStepCompleted;
  }

  /** SQL token swap is allowed only before `deploy_mcp` has uploaded `BASIN_SQL_TOKEN`. */
  canSwapSqlToken(): boolean {
    return !this._mcpDeployed;
  }

  private registerSecret(label: string, value: string): void {
    this.progressRedactor.add(label, value);
    this.outRedactor.add(label, value);
  }

  private registerAllTokens(tokens: Tokens): void {
    this.registerSecret("account", this.accountId);
    this.registerSecret("deploy", tokens.deploy);
    this.registerSecret("data", tokens.data);
    this.registerSecret("sql", tokens.sql);
    this.registerSecret("analytics", tokens.analytics);
  }

  /**
   * Verifies a candidate replacement token against the SAME `accountId` before committing it to
   * session state, rebuilding `api` and `wrangler` when the deploy token changes.
   */
  async verifyAndCommitToken(kind: TokenKind, rawCandidate: string): Promise<TokenCommitResult> {
    const candidate = rawCandidate.trim();
    this.registerSecret(kind, candidate);

    if (kind === "data" && !this.canSwapDataToken()) {
      return {
        ok: false,
        error:
          "Cannot swap HAPSU_DATA_TOKEN after earlier catalog or sink steps already stored the previous token. Tear down this partial instance and restart to avoid mixed credentials.",
      };
    }
    if (kind === "deploy" && !this.canSwapDeployToken()) {
      return {
        ok: false,
        error:
          "Cannot swap the deploy token in --single-token mode after earlier steps already stored the previous token. Tear down this partial instance and restart.",
      };
    }
    if (kind === "sql" && !this.canSwapSqlToken()) {
      return {
        ok: false,
        error:
          "Cannot swap HAPSU_SQL_TOKEN after the MCP Worker has already been deployed with the previous token. Tear down and restart or rotate BASIN_SQL_TOKEN after setup.",
      };
    }
    if ((kind === "data" || kind === "sql") && candidate === this._tokens.deploy) {
      return {
        ok: false,
        error:
          "This is the same value as your deploy token. Paste a dedicated token so your deploy token stays out of Workers.",
      };
    }

    if (kind === "deploy") {
      const detailed = await checkDeployTokenDetailed(
        candidate,
        this.accountId,
        this.rawIo.fetch,
        this.retry,
      );
      // Accept a valid deploy token even if account-state blockers (R2 10042, email 10034) exist.
      const nonAccountFails = detailed.checks.filter(
        (c) => !c.ok && c.blocker !== "r2_not_enabled" && c.blocker !== "email_unverified",
      );
      if (detailed.status !== "active" || nonAccountFails.length > 0) {
        return {
          ok: false,
          checks: detailed.checks,
          error:
            detailed.status === "unreachable"
              ? "Could not reach api.cloudflare.com to verify the replacement token."
              : "Replacement deploy token is invalid for this account or missing required permissions.",
        };
      }
      const prevDeploy = this._tokens.deploy;
      const single = this._tokens.single;
      const nextData = single ? candidate : this._tokens.data;
      const nextSql = single && this._tokens.sql === prevDeploy ? candidate : this._tokens.sql;
      const nextAnalytics =
        this._tokens.analytics === prevDeploy ? candidate : this._tokens.analytics;

      this._tokens = {
        deploy: candidate,
        data: nextData,
        sql: nextSql,
        analytics: nextAnalytics,
        single,
      };
      if (detailed.scope) this._deployTokenScope = detailed.scope;
      this._api = new CloudflareApi(candidate, this.accountId, this.rawIo.fetch, this.retry);
      this._wrangler = this.wranglerFactory({ token: candidate, accountId: this.accountId });
      this._pastedTokens.add("CLOUDFLARE_API_TOKEN");
      if (
        this.initialEnvTokens.has("CLOUDFLARE_API_TOKEN") ||
        this.initialEnvTokens.has("CF_API_TOKEN")
      ) {
        this._replacedEnvTokens.add("CLOUDFLARE_API_TOKEN");
      }
      return { ok: true, checks: detailed.checks };
    }

    if (kind === "data") {
      const checks = await checkDataToken(candidate, this.accountId, this.rawIo.fetch, this.retry);
      if (!checks.every((c) => c.ok)) {
        return {
          ok: false,
          checks,
          error: `Replacement ${DATA_TOKEN_ENV} is invalid for this account or missing R2 / Basin Catalog permissions.`,
        };
      }
      const prevData = this._tokens.data;
      this._tokens = {
        ...this._tokens,
        data: candidate,
        sql: this._tokens.sql === prevData ? candidate : this._tokens.sql,
        single: false,
      };
      this._pastedTokens.add(DATA_TOKEN_ENV);
      if (this.initialEnvTokens.has(DATA_TOKEN_ENV)) {
        this._replacedEnvTokens.add(DATA_TOKEN_ENV);
      }
      return { ok: true, checks };
    }

    const checks = await checkSqlToken(candidate, this.accountId, this.rawIo.fetch, this.retry);
    if (!checks.every((c) => c.ok)) {
      return {
        ok: false,
        checks,
        error: `Replacement ${SQL_TOKEN_ENV} is invalid for this account or missing read permissions.`,
      };
    }
    this._tokens = {
      ...this._tokens,
      sql: candidate,
    };
    this._pastedTokens.add(SQL_TOKEN_ENV);
    if (this.initialEnvTokens.has(SQL_TOKEN_ENV)) {
      this._replacedEnvTokens.add(SQL_TOKEN_ENV);
    }
    return { ok: true, checks };
  }
}
