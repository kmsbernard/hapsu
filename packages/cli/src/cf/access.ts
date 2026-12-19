/**
 * Cloudflare Access (Zero Trust) hardening for `<instance>-mcp` (work plan D10).
 *
 * Replaces manual Step 2 in `docs/guides/operations.md`:
 *   1. Creates a Self-hosted Cloudflare Access application (`type: "self_hosted"`) on the
 *      MCP Worker's Custom Domain (`name === names.worker.mcp`) with an optional human
 *      `allow` policy (emails / email domains) plus a `non_identity` Service Token policy
 *      (`any_valid_service_token`) for CLI/IDE MCP clients (Claude Code, Cursor, CI).
 *   2. Sets the plain Worker variable `ACCESS_AUD` on `<instance>-mcp` via multipart
 *      `PATCH /accounts/{id}/workers/scripts/{script}/settings` using Cloudflare's documented
 *      `inherit` bindings so all existing plain vars and secrets stay intact.
 *   3. Disables `workers.dev` on `<instance>-mcp` so callers cannot bypass hostname Access.
 *   4. Verifies an unauthenticated request to `https://<mcp-domain>/mcp` receives a
 *      Cloudflare Access edge challenge (HTTP 302 to Cloudflare Access login or HTTP 403).
 *
 * Hostname Self-hosted application is chosen over Worker-level Access so it aligns with
 * `docs/guides/operations.md` and keeps WebSocket / SSE / Streamable HTTP compatibility.
 */

import { type Io, UsageError } from "../io.ts";
import {
  type AccessApp,
  type AccessPolicyInput,
  ApiError,
  type CloudflareApi,
  isZeroTrustNotEnabledError,
  ZERO_TRUST_DASHBOARD_URL,
} from "./api.ts";
import { tokenEditLinks, zeroTrustLinks } from "./blockers.ts";
import { isAccessChallengeResponse, poll } from "./deploy.ts";
import { type StepProgressReporter, validateHostname } from "./domains.ts";
import { ACCESS_ENABLE } from "./init-args.ts";
import { discover, type Snapshot, workerDomains } from "./instance.ts";
import type { InstanceNames } from "./naming.ts";
import { isSshSession, launchDashboardUrl } from "./remediate.ts";
import type { InitSession } from "./session.ts";
import { validateTokenInput } from "./tokens-guide.ts";
import { type SpinnerHandle, type WizardUi, withSpinner } from "./ui.ts";

export { ZERO_TRUST_DASHBOARD_URL };
export const ACCESS_SERVICE_TOKENS_URL =
  "https://dash.cloudflare.com/?to=/:account/access/service-auth/service-tokens";

const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'+/=?^_`{|}~-]+$/i;

export type AccessAllowRule =
  | { readonly kind: "email"; readonly value: string }
  | { readonly kind: "email_domain"; readonly value: string };

export interface AccessConfig {
  readonly enabled: boolean;
  readonly allowRules: readonly AccessAllowRule[];
}

export interface PlannedAccessConfig {
  readonly domain: string;
  readonly allowRules: readonly AccessAllowRule[];
  readonly existingApp?: AccessApp;
}

/** Public JSON & summary shape for Cloudflare Access setup (snake_case for agent parity). */
export interface AccessOutcome {
  readonly app_id: string;
  readonly name: string;
  readonly domain: string;
  readonly aud: string;
  readonly status: "created" | "exists";
  readonly aud_set: boolean;
  readonly policies: readonly string[];
}

export interface AccessStepRecord {
  readonly id: string;
  readonly label: string;
  readonly status: "exists" | "created" | "verified" | "failed";
  readonly seconds: number;
  readonly detail?: string;
}

export interface AccessApplyResult {
  readonly outcome: AccessOutcome;
  readonly records: readonly AccessStepRecord[];
  readonly snapshot: Snapshot;
}

/** Thrown when Access setup fails mid-way, carrying any partial state and refreshed snapshot. */
export class AccessApplyError extends Error {
  override name = "AccessApplyError";
  readonly outcome?: AccessOutcome;
  readonly records: readonly AccessStepRecord[];
  readonly snapshot: Snapshot;

  constructor(
    message: string,
    partial: {
      readonly outcome?: AccessOutcome;
      readonly records: readonly AccessStepRecord[];
      readonly snapshot: Snapshot;
    },
  ) {
    super(message);
    if (partial.outcome) this.outcome = partial.outcome;
    this.records = partial.records;
    this.snapshot = partial.snapshot;
  }
}

function parseSingleAllowToken(raw: string): AccessAllowRule | string {
  const token = raw.trim().toLowerCase();
  if (!token) return "Empty entry in allow list";
  if (/\s/.test(token)) return `Invalid allow entry "${raw.trim()}": spaces are not allowed`;
  if (token.includes("*")) {
    return `Invalid allow entry "${raw.trim()}": wildcards are not supported (use @domain.com for an email domain)`;
  }

  if (token.startsWith("@")) {
    const domain = token.slice(1);
    const err = validateHostname(domain);
    if (err) return `Invalid email domain "${raw.trim()}": ${err}`;
    return { kind: "email_domain", value: domain };
  }

  const atIdx = token.indexOf("@");
  if (atIdx !== -1) {
    if (token.indexOf("@", atIdx + 1) !== -1) {
      return `Invalid email "${raw.trim()}": multiple "@" characters`;
    }
    const local = token.slice(0, atIdx);
    const domain = token.slice(atIdx + 1);
    if (!local || !EMAIL_LOCAL_RE.test(local)) {
      return `Invalid email "${raw.trim()}": malformed local part`;
    }
    const err = validateHostname(domain);
    if (err) return `Invalid email "${raw.trim()}": ${err}`;
    return { kind: "email", value: `${local}@${domain}` };
  }

  // Bare domain (e.g. "example.com") treated as email domain.
  const err = validateHostname(token);
  if (err) {
    return `Invalid entry "${raw.trim()}": enter an email (alice@example.com) or email domain (@example.com)`;
  }
  return { kind: "email_domain", value: token };
}

/** Validates a comma-separated allow list (empty string is valid: means Service Tokens only). */
export function validateAccessAllowInput(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  for (const part of trimmed.split(",")) {
    const parsed = parseSingleAllowToken(part);
    if (typeof parsed === "string") return parsed;
  }
  return undefined;
}

/** Parses and deduplicates a comma-separated `--access-allow` list, throwing `UsageError` on invalid entries. */
export function parseAccessAllowRules(raw: string, flagName = "access-allow"): AccessAllowRule[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UsageError(
      `--${flagName}: provide one or more emails or email domains (e.g. @example.com,alice@example.com)`,
    );
  }
  const seen = new Set<string>();
  const rules: AccessAllowRule[] = [];
  for (const part of trimmed.split(",")) {
    const parsed = parseSingleAllowToken(part);
    if (typeof parsed === "string") throw new UsageError(`--${flagName}: ${parsed}`);
    const key = `${parsed.kind}:${parsed.value}`;
    if (!seen.has(key)) {
      seen.add(key);
      rules.push(parsed);
    }
  }
  return rules;
}

/** Formats rules back into canonical CLI flag syntax (for reproduce/retry commands). */
export function formatAccessAllowFlag(rules: readonly AccessAllowRule[]): string {
  return rules.map((r) => (r.kind === "email_domain" ? `@${r.value}` : r.value)).join(",");
}

/** Converts an optional `AccessConfig` into `buildInitCommand` flag properties. */
export function accessCommandFlags(access: AccessConfig | undefined): {
  readonly access?: boolean;
  readonly accessAllow?: string;
} {
  if (!access?.enabled) return {};
  return access.allowRules.length > 0
    ? { accessAllow: formatAccessAllowFlag(access.allowRules) }
    : { access: true };
}

/** Builds Cloudflare Access inline policies: optional team Allow policy + Service Token policy. */
export function buildAccessPolicies(rules: readonly AccessAllowRule[]): AccessPolicyInput[] {
  const policies: AccessPolicyInput[] = [];
  if (rules.length > 0) {
    policies.push({
      name: "Allow team",
      decision: "allow",
      include: rules.map((r) =>
        r.kind === "email" ? { email: { email: r.value } } : { email_domain: { domain: r.value } },
      ),
    });
  }
  policies.push({
    name: "Allow Service Tokens",
    decision: "non_identity",
    include: [{ any_valid_service_token: {} }],
  });
  return policies;
}

/**
 * Checks whether an Access application domain/URI entry (`mcp.example.com`, `mcp.example.com/mcp`,
 * `*.example.com`, or `https://mcp.example.com/...`) overlaps `targetHostname`.
 */
function domainPatternCoversHost(pattern: string, targetHostname: string): boolean {
  const cleaned = pattern
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "");
  const hostOnly = (cleaned.split("/")[0] ?? "").replace(/:\d+$/, "");
  if (!hostOnly) return false;
  if (hostOnly === targetHostname) return true;
  if (hostOnly.startsWith("*.")) {
    const suffix = hostOnly.slice(1); // ".example.com"
    return targetHostname.endsWith(suffix) && targetHostname.length > suffix.length;
  }
  return false;
}

/** Finds any Access application whose primary domain or `selfHostedDomains` overlaps `targetHostname`. */
export function findConflictingAccessApp(
  allApps: readonly AccessApp[],
  targetHostname: string,
  ownedAppName: string,
): { readonly owned?: AccessApp; readonly foreign?: AccessApp } {
  const target = targetHostname.toLowerCase();
  let owned: AccessApp | undefined;
  let foreign: AccessApp | undefined;
  for (const app of allApps) {
    const patterns = [app.domain, ...app.selfHostedDomains];
    const matches = patterns.some((p) => domainPatternCoversHost(p, target));
    if (!matches) continue;
    if (app.name === ownedAppName && app.domain === target) {
      owned = app;
    } else if (!foreign) {
      foreign = app;
    }
  }
  return {
    ...(owned ? { owned } : {}),
    ...(foreign ? { foreign } : {}),
  };
}

/**
 * Read-only validation of explicit Cloudflare Access flags BEFORE creating any resources
 * (and in `--dry-run`). Verifies an MCP Custom Domain exists, the token can access Zero Trust
 * Access apps, no foreign Access application overlaps the hostname, and fails closed if
 * `--access-allow` is passed against an already-existing Access application.
 */
export async function preflightAccess(options: {
  readonly api: CloudflareApi;
  readonly names: InstanceNames;
  readonly snapshot: Snapshot;
  readonly mcpDomainFlag?: string;
  readonly config: AccessConfig;
}): Promise<PlannedAccessConfig> {
  const { api, names, snapshot, mcpDomainFlag, config } = options;
  const domain = mcpDomainFlag ?? workerDomains(snapshot, names.worker.mcp)[0]?.hostname;
  if (!domain) {
    throw new Error(
      `Cloudflare Access requires an MCP Custom Domain: pass --mcp-domain <host> (or attach one on ${names.worker.mcp} first with hapsu domains add --name ${names.instance} --mcp <host>)`,
    );
  }

  let allApps: AccessApp[];
  try {
    allApps = await api.listAccessApps();
  } catch (err) {
    if (err instanceof ApiError) {
      if (isZeroTrustNotEnabledError(err.status, err.message)) {
        throw new Error(
          `Cloudflare Zero Trust is not enabled on this account (${err.message}). Enable Zero Trust at ${ZERO_TRUST_DASHBOARD_URL} and retry.`,
        );
      }
      if (err.status === 403) {
        throw new Error(
          `permission denied reading Cloudflare Access applications (HTTP 403), so an existing application that covers "${domain}" cannot be ruled out: grant Account > Access: Apps and Policies > Edit on your deploy token.`,
        );
      }
    }
    throw err;
  }

  const { owned, foreign } = findConflictingAccessApp(allApps, domain, names.worker.mcp);
  if (foreign) {
    throw new Error(
      `Cloudflare Access application "${foreign.name}" (${foreign.domain}) already covers "${domain}". Remove or narrow it, or set ACCESS_AUD=${foreign.aud} on ${names.worker.mcp} manually.`,
    );
  }
  if (owned && config.allowRules.length > 0) {
    const currentPolicies = owned.policies.length > 0 ? owned.policies.join(", ") : "unknown";
    throw new Error(
      `Cloudflare Access application "${owned.name}" already exists for "${domain}" (policies: ${currentPolicies}). Hapsu does not overwrite existing Access policies — update policies in Zero Trust, or run \`${ACCESS_ENABLE} --name ${names.instance}\` without \`--allow\` to keep them and ensure ACCESS_AUD is set.`,
    );
  }

  return {
    domain,
    allowRules: config.allowRules,
    ...(owned ? { existingApp: owned } : {}),
  };
}

/**
 * Interactive prompt for optional Cloudflare Access setup after Custom Domains.
 * Only called when no explicit `--access` / `--access-allow` flags were passed.
 */
export async function promptAccess(options: {
  readonly api: CloudflareApi;
  readonly session?: InitSession;
  readonly openBrowser?: (url: string) => Promise<boolean>;
  readonly env?: Io["env"];
  readonly onInterrupt?: () => void;
  readonly ui: WizardUi;
  readonly names: InstanceNames;
  readonly snapshot: Snapshot;
  readonly keepWorkersDev?: boolean;
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
}): Promise<PlannedAccessConfig | null> {
  const { ui, names, snapshot, keepWorkersDev, onSpinner } = options;
  const currentApi = () => options.session?.api ?? options.api;
  const mcpDomain = workerDomains(snapshot, names.worker.mcp)[0]?.hostname;
  if (!mcpDomain) return null;

  if (keepWorkersDev) {
    ui.info(
      `Skipping Cloudflare Access on ${mcpDomain} because --keep-workers-dev is set (leaving workers.dev enabled would bypass hostname Access).`,
    );
    return null;
  }

  let allApps: AccessApp[] | null = null;
  let alreadyConfirmedAccess = false;
  try {
    allApps = await withSpinner(
      ui,
      "Checking Cloudflare Access (Zero Trust)...",
      (spin) => {
        onSpinner?.(spin);
        return currentApi()
          .listAccessApps()
          .finally(() => onSpinner?.(undefined));
      },
      {
        onSuccess: () => "Cloudflare Access ready",
        onError: () => "Cloudflare Access unavailable",
      },
    );
  } catch (err) {
    let needsAccess403Fix = err instanceof ApiError && err.status === 403;
    if (err instanceof ApiError && isZeroTrustNotEnabledError(err.status, err.message)) {
      if (options.session && options.openBrowser) {
        const wantEnable = await ui.confirm({
          message: `Protect ${mcpDomain} with Cloudflare Access? (Zero Trust is not enabled yet — setup can guide you through enabling it)`,
          initialValue: false,
        });
        if (wantEnable) {
          alreadyConfirmedAccess = true;
          const ztLinks = zeroTrustLinks(options.session.accountId);
          if (isSshSession(options.env ?? {})) {
            ui.link(ztLinks.displayUrl);
          } else {
            await launchDashboardUrl({
              ui,
              openBrowser: options.openBrowser,
              displayUrl: ztLinks.displayUrl,
              browserUrl: ztLinks.browserUrl,
              ...(options.session.accountName ? { accountName: options.session.accountName } : {}),
            });
          }
          let sawAccess403 = false;
          const waited = await ui.waitForCondition({
            message: "Waiting for Cloudflare Zero Trust initialization...",
            resolvedMessage: () =>
              sawAccess403
                ? "Cloudflare Zero Trust enabled (deploy token now needs Access Edit permission)"
                : "Cloudflare Zero Trust enabled",
            ...(onSpinner ? { onSpinner } : {}),
            ...(options.onInterrupt ? { onInterrupt: options.onInterrupt } : {}),
            probe: async (signal) => {
              try {
                allApps = await currentApi().listAccessApps({ signal });
                return { ok: true };
              } catch (probeErr) {
                if (probeErr instanceof ApiError && probeErr.status === 429) {
                  return { ok: false, rateLimited: true };
                }
                // P2 #3: Once Zero Trust is enabled, a token lacking Access Edit starts returning
                // 403 instead of Zero Trust not-enabled — break out into the 403 permission flow!
                if (
                  probeErr instanceof ApiError &&
                  probeErr.status === 403 &&
                  !isZeroTrustNotEnabledError(probeErr.status, probeErr.message)
                ) {
                  sawAccess403 = true;
                  return { ok: true };
                }
                return { ok: false };
              }
            },
          });
          if (sawAccess403) {
            needsAccess403Fix = true;
          } else if (waited.kind !== "resolved" || allApps === null) {
            ui.info(
              `Skipping Cloudflare Access (Zero Trust not yet enabled). Enable it at ${ZERO_TRUST_DASHBOARD_URL} and run \`${ACCESS_ENABLE} --name ${names.instance}\` later.`,
            );
            return null;
          }
        }
      }
      if (allApps === null && !needsAccess403Fix) {
        ui.info(
          `Skipping Cloudflare Access (Zero Trust is not enabled on this account). Enable it at ${ZERO_TRUST_DASHBOARD_URL} and run \`${ACCESS_ENABLE} --name ${names.instance}\` later.`,
        );
        return null;
      }
    }

    if (needsAccess403Fix) {
      if (options.session && options.openBrowser) {
        const wantFix = alreadyConfirmedAccess
          ? true
          : await ui.confirm({
              message: `Protect ${mcpDomain} with Cloudflare Access? (deploy token lacks Access: Apps and Policies Edit — setup can wait while you add it)`,
              initialValue: false,
            });
        if (wantFix) {
          alreadyConfirmedAccess = true;
          let defaultToSkip = false;
          for (;;) {
            const canSwap = options.session.canSwapDeployToken();
            const act = await ui.select<"edit" | "swap" | "skip">({
              message: "Grant Access: Apps and Policies Edit to configure Cloudflare Access",
              initialValue: defaultToSkip ? "skip" : "edit",
              options: [
                {
                  value: "edit",
                  label: isSshSession(options.env ?? {})
                    ? "Wait while I add Access Edit to the deploy token (auto-checks every 4s)"
                    : "Open API Tokens to add Access: Apps and Policies Edit & auto-detect",
                  hint: "Edit keeps the same token value",
                },
                ...(canSwap
                  ? [
                      {
                        value: "swap" as const,
                        label: "Paste a replacement deploy token with Access Edit",
                      },
                    ]
                  : []),
                { value: "skip", label: "Skip Cloudflare Access for now" },
              ],
            });
            if (act === "edit") {
              const links = tokenEditLinks(
                options.session.deployTokenScope,
                options.session.accountId,
              );
              if (isSshSession(options.env ?? {})) {
                ui.link(links.displayUrl);
              } else {
                await launchDashboardUrl({
                  ui,
                  openBrowser: options.openBrowser,
                  displayUrl: links.displayUrl,
                  browserUrl: links.browserUrl,
                  ...(options.session.accountName
                    ? { accountName: options.session.accountName }
                    : {}),
                });
              }
              const waited = await ui.waitForCondition({
                message: "Waiting for Access: Apps and Policies permission...",
                resolvedMessage: () => "Cloudflare Access permission detected",
                ...(onSpinner ? { onSpinner } : {}),
                ...(options.onInterrupt ? { onInterrupt: options.onInterrupt } : {}),
                probe: async (signal) => {
                  try {
                    allApps = await currentApi().listAccessApps({ signal });
                    return { ok: true };
                  } catch (probeErr) {
                    if (probeErr instanceof ApiError && probeErr.status === 429) {
                      return { ok: false, rateLimited: true };
                    }
                    return { ok: false };
                  }
                },
              });
              if (waited.kind === "resolved" && allApps !== null) break;
              if (waited.kind === "menu" || waited.kind === "timeout") {
                if (waited.kind === "timeout") defaultToSkip = true;
                continue;
              }
              allApps = null;
              break;
            }
            if (act === "swap") {
              const candidate = (
                await ui.password({
                  message: "Paste your replacement Cloudflare deploy token (hidden)",
                  validate: (v) => validateTokenInput(v, { kind: "deploy" }),
                })
              ).trim();
              const sessionRef = options.session;
              const committed = await withSpinner(
                ui,
                "Verifying replacement Cloudflare deploy token...",
                () => sessionRef.verifyAndCommitToken("deploy", candidate),
                {
                  onSuccess: (r) =>
                    r.ok
                      ? "Replacement deploy token verified"
                      : "Replacement deploy token rejected",
                  onError: () => "Verification failed for replacement deploy token",
                },
              );
              if (committed.ok) {
                allApps = await currentApi()
                  .listAccessApps()
                  .catch(() => null);
                if (allApps !== null) break;
                ui.error("Replacement deploy token still cannot list Cloudflare Access apps.");
              } else {
                ui.error(committed.error);
                const failedChecks = (committed.checks ?? []).filter((c) => !c.ok);
                if (failedChecks.length > 0) {
                  ui.note(
                    failedChecks.map((c) => `- ${c.name}: ${c.detail}`).join("\n"),
                    "Missing permissions",
                  );
                }
              }
              continue;
            }
            break;
          }
        }
      }
      if (allApps === null) {
        ui.info(
          `Skipping Cloudflare Access (deploy token lacks Access: Apps and Policies Edit). Grant that permission and run \`${ACCESS_ENABLE} --name ${names.instance}\` later if you want team Access protection.`,
        );
        return null;
      }
    } else if (allApps === null) {
      const detail = err instanceof Error ? err.message : String(err);
      ui.warn(`Skipping Cloudflare Access (${detail}).`);
      return null;
    }
  }

  const { owned, foreign } = findConflictingAccessApp(allApps, mcpDomain, names.worker.mcp);
  if (foreign) {
    ui.info(
      `Cloudflare Access app "${foreign.name}" (${foreign.domain}) already covers ${mcpDomain} — leaving it unchanged.`,
    );
    return null;
  }

  // If workers.dev state cannot be read, assume it may still be enabled so we offer to disable it.
  const mcpWorkersDevOn = snapshot.workers.mcp
    ? await currentApi()
        .workerSubdomainEnabled(names.worker.mcp)
        .catch(() => true)
    : false;

  if (owned && snapshot.mcpAccessAud === owned.aud && !mcpWorkersDevOn) {
    return null;
  }

  if (owned) {
    const reason =
      snapshot.mcpAccessAud !== owned.aud
        ? "ACCESS_AUD is not set on the MCP Worker"
        : `workers.dev is still enabled on ${names.worker.mcp}`;
    const finish = await ui.confirm({
      message: `Cloudflare Access app exists for ${mcpDomain} but ${reason}. Finish configuring Access${mcpWorkersDevOn ? ` (this disables workers.dev on ${names.worker.mcp})` : ""} now?`,
      initialValue: false,
    });
    return finish ? { domain: mcpDomain, allowRules: [], existingApp: owned } : null;
  }

  if (!alreadyConfirmedAccess) {
    const devNotice = mcpWorkersDevOn
      ? `this will disable workers.dev on ${names.worker.mcp}; `
      : "";
    const enable = await ui.confirm({
      message: `Protect ${mcpDomain} with Cloudflare Access? (${devNotice}recommended for teams; requires Zero Trust)`,
      initialValue: false,
    });
    if (!enable) return null;
  } else if (mcpWorkersDevOn) {
    ui.info(
      `Note: enabling Cloudflare Access will also disable workers.dev on ${names.worker.mcp}.`,
    );
  }

  const rawAllow = await ui.text({
    message:
      "Allowed emails or email domains for team login (comma-separated, e.g. @example.com — Enter for Service Tokens only)",
    placeholder: "@example.com, alice@example.com",
    defaultValue: "",
    validate: validateAccessAllowInput,
  });
  const allowRules = rawAllow.trim() ? parseAccessAllowRules(rawAllow) : [];

  return {
    domain: mcpDomain,
    allowRules,
  };
}

/**
 * Verifies that an unauthenticated request to `https://<domain>/mcp` receives a Cloudflare
 * Access edge challenge (HTTP 302 redirecting to Cloudflare Access login matching `expectedAud`
 * when `kid` is present, HTTP 403, or the Managed OAuth HTTP 401).
 */
async function verifyAccessProtected(
  io: Io,
  domain: string,
  expectedAud: string,
  timeoutSeconds: number,
): Promise<number> {
  return await poll(io, timeoutSeconds, async () => {
    const res = await io.fetch(`https://${domain}/mcp`, {
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutSeconds, 10)) * 1000),
      redirect: "manual",
    });
    await res.body?.cancel();
    if (isAccessChallengeResponse(res, expectedAud, domain)) {
      return { ok: true, value: res.status };
    }
    return {
      ok: false,
      why: `expected Cloudflare Access challenge (302/403, or 401 with Managed OAuth) on https://${domain}/mcp, got HTTP ${res.status}`,
    };
  });
}

async function runAccessStep<T>(opts: {
  readonly id: string;
  readonly label: string;
  readonly status: "created" | "verified";
  readonly reporter: StepProgressReporter;
  readonly elapsed: () => number;
  readonly records: AccessStepRecord[];
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
  readonly run: () => Promise<{ readonly value: T; readonly detail?: string }>;
}): Promise<T> {
  const { id, label, status, reporter, elapsed, records, onSpinner } = opts;
  const start = elapsed();
  const spin = reporter.stepStart(label);
  onSpinner?.(spin);
  try {
    const { value, detail } = await opts.run();
    const took = elapsed() - start;
    onSpinner?.(undefined);
    reporter.stepDone(spin, label, status, took, detail);
    records.push({
      id,
      label,
      status,
      seconds: took / 1000,
      ...(detail ? { detail } : {}),
    });
    return value;
  } catch (err) {
    onSpinner?.(undefined);
    const took = elapsed() - start;
    const message = err instanceof Error ? err.message : String(err);
    reporter.stepFail(spin, label, took, message);
    records.push({ id, label, status: "failed", seconds: took / 1000, detail: message });
    throw err;
  }
}

/**
 * Creates (or reuses) the Self-hosted Cloudflare Access app for `<instance>-mcp`, sets
 * `ACCESS_AUD` on `<instance>-mcp` using `inherit` bindings, disables `workers.dev`, and
 * verifies Access enforcement at the edge. If `ACCESS_AUD` patching fails after creating a new
 * app, rolls back the newly created app so the MCP endpoint is not left unreachable.
 */
export async function applyAccess(options: {
  readonly api: CloudflareApi;
  readonly io: Io;
  readonly names: InstanceNames;
  readonly snapshot: Snapshot;
  readonly planned: PlannedAccessConfig;
  readonly verifyTimeoutSeconds: number;
  readonly reporter: StepProgressReporter;
  readonly elapsed: () => number;
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
  /** Called once the Access application exists on Cloudflare (so resume hints switch to `--access`). */
  readonly onAppReady?: () => void;
}): Promise<AccessApplyResult> {
  const {
    api,
    io,
    names,
    planned,
    verifyTimeoutSeconds,
    reporter,
    elapsed,
    onSpinner,
    onAppReady,
  } = options;
  const records: AccessStepRecord[] = [];
  const desiredPolicies = buildAccessPolicies(planned.allowRules);

  let app: AccessApp;
  let appStatus: "created" | "exists";
  const appLabel = `Cloudflare Access app (${planned.domain})`;

  // Step 1: Create or reuse Self-hosted Access application.
  if (planned.existingApp) {
    app = planned.existingApp;
    appStatus = "exists";
    reporter.stepSkipped(appLabel);
    records.push({ id: "access_app", label: appLabel, status: "exists", seconds: 0 });
  } else {
    try {
      app = await runAccessStep({
        id: "access_app",
        label: appLabel,
        status: "created",
        reporter,
        elapsed,
        records,
        ...(onSpinner ? { onSpinner } : {}),
        run: async () => {
          const created = await api.createAccessApp({
            name: names.worker.mcp,
            domain: planned.domain,
            policies: desiredPolicies,
          });
          return { value: created, detail: created.policies.join(", ") };
        },
      });
      appStatus = "created";
      onAppReady?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const fresh = await discover(api, names).catch(() => options.snapshot);
      throw new AccessApplyError(message, { records, snapshot: fresh });
    }
  }

  let outcome: AccessOutcome = {
    app_id: app.id,
    name: app.name,
    domain: app.domain,
    aud: app.aud,
    status: appStatus,
    aud_set: options.snapshot.mcpAccessAud === app.aud,
    policies: app.policies,
  };

  // Step 2: Set ACCESS_AUD on `<instance>-mcp` (via inherit bindings) & ensure workers.dev is off.
  const audLabel = `set ACCESS_AUD on ${names.worker.mcp}`;
  const audAlreadySet = options.snapshot.mcpAccessAud === app.aud;
  const mcpDevAlreadyOff =
    audAlreadySet &&
    (await api.workerSubdomainEnabled(names.worker.mcp).catch(() => true)) === false;

  if (audAlreadySet && mcpDevAlreadyOff) {
    reporter.stepSkipped(audLabel);
    records.push({ id: "access_aud", label: audLabel, status: "exists", seconds: 0 });
    outcome = { ...outcome, aud_set: true };
  } else {
    try {
      await runAccessStep({
        id: "access_aud",
        label: audLabel,
        status: "created",
        reporter,
        elapsed,
        records,
        ...(onSpinner ? { onSpinner } : {}),
        run: async () => {
          if (!audAlreadySet) {
            await api.setWorkerPlainVar(names.worker.mcp, "ACCESS_AUD", app.aud);
          }
          // Always call idempotent disable rather than trusting a swallowed GET error (P2-1).
          await api.setWorkerSubdomainEnabled(names.worker.mcp, false, false);
          return {
            value: null,
            detail: audAlreadySet
              ? "ACCESS_AUD matched, workers.dev disabled"
              : "ACCESS_AUD set, workers.dev disabled",
          };
        },
      });
      outcome = { ...outcome, aud_set: true };
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err);
      let rolledBack = false;
      // Avoid leaving a brand-new Access app blocking MCP when ACCESS_AUD failed to apply (P2-4).
      if (appStatus === "created") {
        rolledBack = await api
          .deleteAccessApp(app.id)
          .then(() => true)
          .catch(() => false);
        if (rolledBack) {
          message = `${message} (rolled back newly created Access app ${app.id} so MCP remains reachable)`;
        } else {
          message = `${message} (Access app ${app.id} remains active; set ACCESS_AUD=${app.aud} on ${names.worker.mcp} or delete the app in Zero Trust)`;
        }
      }
      const fresh = await discover(api, names).catch(() => options.snapshot);
      throw new AccessApplyError(message, {
        ...(rolledBack ? {} : { outcome }),
        records,
        snapshot: fresh,
      });
    }
  }

  // Step 3: Verify Cloudflare Access enforces auth at the edge on `https://<domain>/mcp`.
  const verifyLabel = `verify Access on https://${app.domain}/mcp`;
  try {
    await runAccessStep({
      id: "access_verify",
      label: verifyLabel,
      status: "verified",
      reporter,
      elapsed,
      records,
      ...(onSpinner ? { onSpinner } : {}),
      run: async () => {
        const status = await verifyAccessProtected(io, app.domain, app.aud, verifyTimeoutSeconds);
        return { value: status, detail: `HTTP ${status} Access challenge` };
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fresh = await discover(api, names).catch(() => options.snapshot);
    throw new AccessApplyError(message, { outcome, records, snapshot: fresh });
  }

  const snapshot = await discover(api, names).catch(() => options.snapshot);
  return { outcome, records, snapshot };
}
