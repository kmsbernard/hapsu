/**
 * Unified inline obstacle remediation for guided `hapsu init` (Stage 2: Preflight Repair Loop
 * + `workers.dev` CLI direct registration + Wrangler bootstrap warm-up).
 *
 * Non-interactive runs never enter this module. `--dry-run` never performs mutating remedies.
 */

import { existsSync } from "node:fs";
import type { Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import { ApiError, CloudflareApi } from "./api.ts";
import {
  type Blocker,
  buildPreflightBlocker,
  type TokenScope,
  tokenEditLinks,
} from "./blockers.ts";
import {
  type Check,
  checkDeployTokenDetailed,
  checkWorkersPaidPlan,
  checkWorkersSubdomain,
  probeSinglePath,
  probeWorkersPaidPlan,
  probeWorkersSubdomain,
} from "./context.ts";
import { TABLES } from "./naming.ts";
import type { DeploySource } from "./source.ts";
import { deployTokenTemplateUrl, validateTokenInput } from "./tokens-guide.ts";
import { CancelledError, paint, type SpinnerHandle, type WizardUi, withSpinner } from "./ui.ts";
import { tail, type WranglerEnv, type WranglerRunner } from "./wrangler.ts";

/** True when running inside an SSH session where auto-launching a local browser may fail or open remotely. */
export function isSshSession(env: Io["env"]): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_TTY);
}

/** Validates a Cloudflare `workers.dev` subdomain name (`1-63` lowercase alphanumeric/hyphen chars). */
export function validateSubdomainName(raw: string): string | undefined {
  const s = raw.trim().toLowerCase();
  if (!s) return "Enter a subdomain name (for example acme-analytics)";
  if (s.length > 63) return "Subdomain must be at most 63 characters";
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) {
    return "Use lowercase letters, digits, and hyphens only (cannot start or end with a hyphen)";
  }
  return undefined;
}

/**
 * Prints the redactor-safe `:account` URL unwrapped via `ui.link()`, then launches the
 * account-targeted `browserUrl` via `openBrowser()` (never printing the raw account ID).
 */
export async function launchDashboardUrl(options: {
  readonly ui: WizardUi;
  readonly openBrowser: (url: string) => Promise<boolean>;
  readonly displayUrl: string;
  readonly browserUrl: string;
  readonly accountName?: string;
}): Promise<boolean> {
  const { ui, openBrowser, displayUrl, browserUrl, accountName } = options;
  const acctNote = accountName ? ` for "${accountName}"` : "";
  ui.link(displayUrl);
  const opened = await openBrowser(browserUrl);
  if (opened) {
    ui.info(`Opened in your browser${acctNote}.`);
  } else {
    ui.warn(`Could not launch a browser automatically — open the URL above manually${acctNote}.`);
  }
  return opened;
}

export function renderBlockerNote(ui: WizardUi, blocker: Blocker, stepPrefix?: string): void {
  const heading = stepPrefix ? `${stepPrefix} ${blocker.title}` : blocker.title;
  const body = [blocker.explanation, "", ...blocker.steps.map((s, i) => `${i + 1}. ${s}`)].join(
    "\n",
  );
  ui.note(body, heading);
  if (blocker.displayUrl) {
    ui.link(blocker.displayUrl);
  }
}

export interface RegisterSubdomainOptions {
  readonly ui: WizardUi;
  readonly api: CloudflareApi;
  readonly openBrowser: (url: string) => Promise<boolean>;
  readonly env: Io["env"];
  readonly fetch: typeof fetch;
  readonly retry: RetryDeps;
  readonly token: string;
  readonly accountId: string;
  readonly accountName?: string;
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
}

/**
 * Resolves a missing `workers.dev` subdomain directly via `PUT /accounts/{id}/workers/subdomain`
 * (using the deploy token's `Workers Scripts Write` permission) or via dashboard auto-poll.
 */
export async function registerSubdomainInline(
  options: RegisterSubdomainOptions,
): Promise<{ readonly resolved: boolean; readonly registeredFresh: boolean }> {
  const {
    ui,
    api,
    openBrowser,
    env,
    fetch: fetchImpl,
    retry,
    token,
    accountId,
    accountName,
  } = options;
  const blocker = buildPreflightBlocker("workers_dev_unregistered", {
    accountId,
    ...(accountName ? { accountName } : {}),
  });
  renderBlockerNote(ui, blocker);

  for (;;) {
    const choice = await ui.select<"cli" | "browser" | "recheck" | "stop">({
      message: "How would you like to register a workers.dev subdomain?",
      initialValue: "cli",
      options: [
        {
          value: "cli",
          label: "Register right here in the CLI (Recommended)",
          hint: "no browser needed; account-wide public subdomain",
        },
        {
          value: "browser",
          label: isSshSession(env)
            ? "Wait for dashboard registration (SSH: open link manually)"
            : "Open Workers & Pages in browser & auto-detect",
          hint: "auto-checks every 4s",
        },
        {
          value: "recheck",
          label: "Check again now",
        },
        {
          value: "stop",
          label: "Stop setup here",
        },
      ],
    });

    if (choice === "stop") return { resolved: false, registeredFresh: false };

    if (choice === "recheck") {
      const probed = await probeWorkersSubdomain(token, accountId, fetchImpl, retry);
      if (probed.status === "registered") {
        ui.success(`workers.dev subdomain ready (${probed.subdomain}.workers.dev)`);
        return { resolved: true, registeredFresh: true };
      }
      ui.warn("No workers.dev subdomain detected yet.");
      continue;
    }

    if (choice === "browser") {
      if (!isSshSession(env) && blocker.displayUrl && blocker.browserUrl) {
        await launchDashboardUrl({
          ui,
          openBrowser,
          displayUrl: blocker.displayUrl,
          browserUrl: blocker.browserUrl,
          ...(accountName ? { accountName } : {}),
        });
      }
      const waited = await ui.waitForCondition({
        message: "Waiting for workers.dev subdomain registration...",
        resolvedMessage: (d) =>
          d ? `workers.dev subdomain registered (${d})` : "workers.dev subdomain registered",
        ...(options.onSpinner ? { onSpinner: options.onSpinner } : {}),
        probe: async (signal) => {
          const p = await probeWorkersSubdomain(token, accountId, fetchImpl, retry, signal);
          if (p.status === "registered") {
            return { ok: true, detail: `${p.subdomain}.workers.dev` };
          }
          if (p.status === "unknown" && p.rateLimited) {
            return { ok: false, rateLimited: true };
          }
          return { ok: false };
        },
      });
      if (waited.kind === "resolved") return { resolved: true, registeredFresh: true };
      continue;
    }

    // choice === "cli": prompt for subdomain (never defaulting from account name / email)
    for (;;) {
      const chosen = (
        await ui.text({
          message: "Choose a workers.dev subdomain (public, account-wide, not deleted by teardown)",
          placeholder: "my-analytics",
          validate: validateSubdomainName,
        })
      )
        .trim()
        .toLowerCase();

      try {
        const registered = await withSpinner(
          ui,
          `Registering ${chosen}.workers.dev...`,
          () => api.registerWorkersSubdomain(chosen),
          {
            onSuccess: (sub) => `Registered ${sub}.workers.dev`,
            onError: () => `Could not register ${chosen}.workers.dev`,
          },
        );
        ui.info(
          `Note: newly registered ${registered}.workers.dev can take a few minutes to propagate; verification timeout will be raised automatically.`,
        );
        return { resolved: true, registeredFresh: true };
      } catch (err) {
        if (err instanceof CancelledError) throw err;
        if (err instanceof ApiError && (err.status === 409 || err.codes.includes(10036))) {
          ui.warn(`"${chosen}.workers.dev" is already taken — try another name.`);
          const tryAnother = await ui.confirm({
            message: "Try a different subdomain name?",
            initialValue: true,
          });
          if (tryAnother) continue;
          break;
        }
        ui.error(err instanceof Error ? err.message : String(err));
        const tryAnother = await ui.confirm({
          message: "Try a different subdomain name?",
          initialValue: true,
        });
        if (tryAnother) continue;
        break;
      }
    }
  }
}

export interface AccountPreflightOptions {
  readonly ui: WizardUi;
  readonly io: Io;
  readonly env: Io["env"];
  readonly openBrowser: (url: string) => Promise<boolean>;
  readonly fetch: typeof fetch;
  readonly retry: RetryDeps;
  readonly redactor: Redactor;
  readonly accountId: string;
  readonly accountName?: string;
  readonly deployToken: string;
  readonly deployScope: TokenScope;
  readonly deployTokenFromEnv: boolean;
  /** Already-run deploy token checks from Phase 1A (avoids duplicate initial probes). */
  readonly initialDeployChecks?: readonly Check[];
  readonly source: DeploySource;
  readonly dockerAvailable: () => Promise<boolean>;
  readonly wranglerFactory: (creds: WranglerEnv) => WranglerRunner;
  readonly dryRun: boolean;
  /** Called immediately when any account-level state changes (Paid, R2, workers.dev). */
  readonly onMutatedAccount?: () => void;
}

export interface AccountPreflightResult {
  readonly ok: boolean;
  readonly deployToken: string;
  readonly deployScope: TokenScope;
  readonly deployChecks: readonly Check[];
  readonly checks: Check[];
  readonly replacedEnvDeployToken: boolean;
  readonly pastedDeployToken: boolean;
  readonly upgradedPaidInSession: boolean;
  readonly registeredSubdomainInSession: boolean;
  /** True when any account-level state changed during repair (Paid, R2, workers.dev). */
  readonly mutatedAccount: boolean;
}

function formatCheckLine(io: Io, check: Check): string {
  const badge = check.skipped
    ? paint(io, "dim", "–")
    : check.advisory
      ? paint(io, "yellow", "!")
      : check.ok
        ? paint(io, "green", "✓")
        : paint(io, "red", "✗");
  const detail = check.detail ? paint(io, "dim", ` (${check.detail})`) : "";
  const fix =
    !check.ok || check.advisory ? `\n    ${paint(io, "yellow", `fix: ${check.fix}`)}` : "";
  return `${badge} ${check.name}${detail}${fix}`;
}

/**
 * Runs Phase 1B account-state & local-environment preflight checks (deploy permissions, Workers
 * Paid advisory, R2 enablement, `workers.dev` subdomain, Docker, Wrangler warm-up) and walks the
 * user through clearing every resolvable blocker in-place without exiting.
 *
 * Under `--dry-run`, no mutating remedies run: checks are evaluated once and reported.
 */
export async function runAccountPreflightWithRepair(
  options: AccountPreflightOptions,
): Promise<AccountPreflightResult> {
  const {
    ui,
    io,
    env,
    openBrowser,
    fetch: fetchImpl,
    retry,
    redactor,
    accountId,
    accountName,
  } = options;

  let deployToken = options.deployToken;
  let deployScope: TokenScope = options.deployScope;
  let cachedDeployChecks: readonly Check[] | undefined = options.initialDeployChecks;
  let replacedEnvDeployToken = false;
  let pastedDeployToken = false;
  let upgradedPaidInSession = false;
  let registeredSubdomainInSession = false;
  let mutatedAccount = false;
  const markAccountMutated = () => {
    mutatedAccount = true;
    options.onMutatedAccount?.();
  };
  let dismissedPaidAdvisory = false;
  let wranglerWarmed = false;

  const evaluateAll = async (): Promise<{
    deployChecks: readonly Check[];
    checks: Check[];
    ok: boolean;
  }> => {
    const checks: Check[] = [];
    let deployChecks: readonly Check[];
    let deployValid: boolean;
    let workersScriptsOk: boolean;

    if (cachedDeployChecks) {
      deployChecks = cachedDeployChecks;
      deployValid = deployChecks.some((c) => c.probePath === undefined && c.ok);
      workersScriptsOk = deployChecks.some((c) => c.probePath === "/workers/scripts" && c.ok);
    } else {
      const detailed = await checkDeployTokenDetailed(deployToken, accountId, fetchImpl, retry);
      deployChecks = detailed.checks;
      if (detailed.scope) deployScope = detailed.scope;
      deployValid = detailed.status === "active";
      workersScriptsOk = detailed.workersScriptsOk;
    }
    checks.push(...deployChecks);

    if (deployValid) {
      const [paidCheck, subdomainCheck] = await Promise.all([
        checkWorkersPaidPlan(deployToken, accountId, fetchImpl, retry),
        workersScriptsOk
          ? checkWorkersSubdomain(deployToken, accountId, fetchImpl, retry)
          : Promise.resolve<Check>({
              name: "workers.dev subdomain registered",
              ok: false,
              detail: "not checked (Workers scripts probe failed)",
              fix: "grant Account > Workers Scripts > Edit and verify your workers.dev subdomain",
            }),
      ]);
      checks.push(paidCheck, subdomainCheck);
    }

    const missingSchemas = TABLES.filter((t) => !existsSync(options.source.schemaFile(t)));
    checks.push({
      name: "stream schema files present",
      ok: missingSchemas.length === 0,
      fix: "run `pnpm generate` in the checkout",
      ...(missingSchemas.length ? { detail: `missing ${missingSchemas.join(", ")}` } : {}),
    });

    if (options.source.needsDocker) {
      const dockerOk = await options.dockerAvailable();
      checks.push({
        name: "Docker is running (builds the cleanup container image)",
        ok: dockerOk,
        fix: "start Docker (or a Docker-compatible engine); `docker info` must succeed",
        ...(!dockerOk ? { blocker: "docker_not_running" as const } : {}),
      });
    }

    if (options.source.kind === "package" && !wranglerWarmed) {
      const wr = options.wranglerFactory({ token: deployToken, accountId });
      const res = await wr.run(["--version"], { timeoutMs: 60_000 });
      const ok = res.code === 0;
      if (ok) wranglerWarmed = true;
      const detail = ok ? (res.output.trim().split("\n")[0] ?? "ok") : tail(res.output, 4);
      checks.push({
        name: "Wrangler CLI ready",
        ok,
        ...(detail ? { detail } : {}),
        fix: "check network/npm connectivity and Node.js >= 22.12 so Wrangler can start",
        ...(!ok ? { blocker: "wrangler_bootstrap_failed" as const } : {}),
      });
    }

    return { deployChecks, checks, ok: checks.every((c) => c.ok) };
  };

  for (let pass = 0; ; pass++) {
    const evaluated = await withSpinner(
      ui,
      pass === 0 ? "Running read-only preflight checks..." : "Re-checking account prerequisites...",
      async (spin) => {
        const res = await evaluateAll();
        const passed = res.checks.filter((c) => c.ok && !c.skipped && !c.advisory).length;
        const failed = res.checks.filter((c) => !c.ok).length;
        const advisory = res.checks.filter((c) => c.advisory).length;
        const skipped = res.checks.filter((c) => c.skipped).length;
        if (res.ok && advisory === 0) {
          const skipNote = skipped > 0 ? `, ${skipped} skipped` : "";
          spin.stop(`Preflight passed (${passed}/${res.checks.length} checks ok${skipNote})`);
        } else if (res.ok) {
          spin.stop(`Preflight checked (${passed}/${res.checks.length} ok, ${advisory} advisory)`);
        } else {
          spin.error(`Preflight found ${failed} item${failed === 1 ? "" : "s"} to resolve`);
        }
        return res;
      },
      { onError: () => "Preflight check failed" },
    );

    const hasPaidAdvisory =
      !dismissedPaidAdvisory &&
      evaluated.checks.some((c) => c.advisory && c.blocker === "workers_paid_required");

    // In --dry-run mode, never mutate account state; show checks and return immediately.
    if (options.dryRun || (evaluated.ok && !hasPaidAdvisory)) {
      if (pass === 0 || !evaluated.ok) {
        ui.note(evaluated.checks.map((c) => formatCheckLine(io, c)).join("\n"), "Preflight checks");
      }
      return {
        ok: evaluated.ok,
        deployToken,
        deployScope,
        deployChecks: evaluated.deployChecks,
        checks: evaluated.checks,
        replacedEnvDeployToken,
        pastedDeployToken,
        upgradedPaidInSession,
        registeredSubdomainInSession,
        mutatedAccount,
      };
    }

    // Show summary on first pass when blockers exist.
    if (pass === 0) {
      ui.note(evaluated.checks.map((c) => formatCheckLine(io, c)).join("\n"), "Preflight checks");
      ui.info("Let's resolve the items above right here — your token stays loaded.");
    }

    // Resolve blockers in deterministic priority order:
    // 1. email_unverified
    const emailCheck = evaluated.checks.find((c) => !c.ok && c.blocker === "email_unverified");
    if (emailCheck) {
      const blocker = buildPreflightBlocker("email_unverified", {
        accountId,
        ...(accountName ? { accountName } : {}),
      });
      renderBlockerNote(ui, blocker);
      const act = await ui.select<"browser" | "recheck" | "stop">({
        message: "Verify your Cloudflare email address to continue",
        initialValue: isSshSession(env) ? "recheck" : "browser",
        options: [
          { value: "browser", label: "Open Cloudflare Profile in browser" },
          { value: "recheck", label: "I verified my email — re-check now" },
          { value: "stop", label: "Stop setup here" },
        ],
      });
      if (act === "stop") {
        return {
          ok: false,
          deployToken,
          deployScope,
          deployChecks: evaluated.deployChecks,
          checks: evaluated.checks,
          replacedEnvDeployToken,
          pastedDeployToken,
          upgradedPaidInSession,
          registeredSubdomainInSession,
          mutatedAccount,
        };
      }
      if (act === "browser" && blocker.displayUrl && blocker.browserUrl) {
        await launchDashboardUrl({
          ui,
          openBrowser,
          displayUrl: blocker.displayUrl,
          browserUrl: blocker.browserUrl,
        });
        await ui.confirm({ message: "Ready to re-check?", initialValue: true });
      }
      cachedDeployChecks = undefined;
      continue;
    }

    // 2. Deploy token invalid or missing permissions (excluding R2 10042!)
    const tokenFailChecks = evaluated.checks.filter(
      (c) => !c.ok && c.blocker === "deploy_token_invalid",
    );
    if (tokenFailChecks.length > 0) {
      const tokenInactive = tokenFailChecks.some((c) => c.probePath === undefined);
      const failingPaths = tokenFailChecks
        .map((c) => c.probePath)
        .filter((p): p is string => typeof p === "string");
      const missingPerms = tokenFailChecks
        .filter((c) => c.probePath !== undefined)
        .map((c) => c.name.replace(/^deploy token:\s*/, ""));
      const blocker = buildPreflightBlocker(
        options.deployTokenFromEnv ? "env_token_missing_perm" : "deploy_token_invalid",
        {
          accountId,
          ...(accountName ? { accountName } : {}),
          tokenScope: deployScope,
          missingPermissions: missingPerms,
          tokenInactive,
        },
      );
      renderBlockerNote(ui, blocker);

      const tokenChoices = [
        ...(!tokenInactive && failingPaths.length > 0
          ? [
              {
                value: "edit" as const,
                label: isSshSession(env)
                  ? "Wait while I edit this token's permissions (auto-checks every 4s)"
                  : "Open Cloudflare API Tokens to edit this token & auto-detect",
                hint: "Edit keeps the same token value (do not click Roll)",
              },
            ]
          : []),
        {
          value: "paste" as const,
          label: "Create or paste a replacement deploy token",
          hint: "opens pre-filled template link if needed",
        },
        {
          value: "recheck" as const,
          label: "Re-check current deploy token now",
        },
        {
          value: "stop" as const,
          label: "Stop setup here",
        },
      ];
      const act = await ui.select<"edit" | "paste" | "recheck" | "stop">({
        message: "How would you like to fix the deploy token?",
        initialValue: !tokenInactive && failingPaths.length > 0 ? "edit" : "paste",
        options: tokenChoices,
      });
      if (act === "stop") {
        return {
          ok: false,
          deployToken,
          deployScope,
          deployChecks: evaluated.deployChecks,
          checks: evaluated.checks,
          replacedEnvDeployToken,
          pastedDeployToken,
          upgradedPaidInSession,
          registeredSubdomainInSession,
          mutatedAccount,
        };
      }
      if (act === "edit") {
        const editLinks = tokenEditLinks(deployScope, accountId);
        if (isSshSession(env)) {
          ui.link(editLinks.displayUrl);
        } else {
          await launchDashboardUrl({
            ui,
            openBrowser,
            displayUrl: editLinks.displayUrl,
            browserUrl: editLinks.browserUrl,
            ...(accountName ? { accountName } : {}),
          });
        }
        await ui.waitForCondition({
          message: `Waiting for ${missingPerms.join(", ")} permission${missingPerms.length === 1 ? "" : "s"}...`,
          resolvedMessage: () => "Updated deploy token permissions detected",
          probe: async (signal) => {
            // Poll ONLY the failing paths instead of firing all 9 preflight requests!
            for (const path of failingPaths) {
              const res = await probeSinglePath(
                deployToken,
                accountId,
                path,
                fetchImpl,
                retry,
                signal,
              );
              if (res.status === "unknown" && res.rateLimited) {
                return { ok: false, rateLimited: true };
              }
              if (res.status !== "ok") return { ok: false };
            }
            return { ok: true };
          },
        });
        cachedDeployChecks = undefined;
        continue;
      }
      if (act === "paste") {
        const templateUrl = deployTokenTemplateUrl();
        ui.link(templateUrl);
        if (!isSshSession(env)) {
          const openTmpl = await ui.confirm({
            message: "Open the pre-filled deploy token template in your browser?",
            initialValue: false,
          });
          if (openTmpl) await openBrowser(templateUrl);
        }
        const candidate = (
          await ui.password({
            message: "Paste your replacement Cloudflare deploy token (hidden)",
            validate: (v) => validateTokenInput(v, { kind: "deploy" }),
          })
        ).trim();
        redactor.add("deploy", candidate);
        // Verify against the SAME accountId and require zero non-account permission failures before committing!
        const verified = await checkDeployTokenDetailed(candidate, accountId, fetchImpl, retry);
        const nonAccountFails = verified.checks.filter(
          (c) => !c.ok && c.blocker !== "r2_not_enabled" && c.blocker !== "email_unverified",
        );
        if (verified.status === "active" && nonAccountFails.length === 0) {
          deployToken = candidate;
          if (verified.scope) deployScope = verified.scope;
          cachedDeployChecks = verified.checks;
          pastedDeployToken = true;
          if (options.deployTokenFromEnv) replacedEnvDeployToken = true;
        } else {
          ui.error(
            verified.status === "unreachable"
              ? "Could not reach api.cloudflare.com to verify that token."
              : "That token was rejected for this account or is missing required permissions. Keeping previous token.",
          );
          cachedDeployChecks = undefined;
        }
        continue;
      }
      cachedDeployChecks = undefined;
      continue;
    }

    // 3. Workers Paid advisory
    if (hasPaidAdvisory) {
      const blocker = buildPreflightBlocker("workers_paid_required", {
        accountId,
        ...(accountName ? { accountName } : {}),
      });
      renderBlockerNote(ui, blocker);
      const act = await ui.select<"browser" | "continue" | "recheck" | "stop">({
        message: "Workers Paid ($5/mo) was not detected on this account",
        initialValue: "browser",
        options: [
          {
            value: "browser",
            label: isSshSession(env)
              ? "Wait for Workers Paid upgrade (SSH: open link manually)"
              : "Open Workers Plans in browser & auto-detect",
            hint: "auto-checks every 4s after upgrade",
          },
          {
            value: "continue",
            label: "I already have Workers Paid (or Enterprise contract) — continue",
          },
          { value: "recheck", label: "Check subscription status now" },
          { value: "stop", label: "Stop setup here" },
        ],
      });
      if (act === "stop") {
        return {
          ok: false,
          deployToken,
          deployScope,
          deployChecks: evaluated.deployChecks,
          checks: evaluated.checks,
          replacedEnvDeployToken,
          pastedDeployToken,
          upgradedPaidInSession,
          registeredSubdomainInSession,
          mutatedAccount,
        };
      }
      if (act === "continue") {
        dismissedPaidAdvisory = true;
        continue;
      }
      if (act === "browser") {
        if (!isSshSession(env) && blocker.displayUrl && blocker.browserUrl) {
          await launchDashboardUrl({
            ui,
            openBrowser,
            displayUrl: blocker.displayUrl,
            browserUrl: blocker.browserUrl,
            ...(accountName ? { accountName } : {}),
          });
        }
        const waited = await ui.waitForCondition({
          message: "Waiting for Workers Paid subscription...",
          resolvedMessage: () => "Workers Paid plan detected",
          probe: async (signal) => {
            const p = await probeWorkersPaidPlan(deployToken, accountId, fetchImpl, retry, signal);
            if (p.status === "paid") return { ok: true };
            if (p.status === "unknown" && p.rateLimited) return { ok: false, rateLimited: true };
            return { ok: false };
          },
        });
        if (waited.kind === "resolved") {
          upgradedPaidInSession = true;
          markAccountMutated();
          dismissedPaidAdvisory = true;
        }
      }
      continue;
    }

    // 4. R2 not enabled (code 10042)
    const r2Check = evaluated.checks.find((c) => !c.ok && c.blocker === "r2_not_enabled");
    if (r2Check) {
      const blocker = buildPreflightBlocker("r2_not_enabled", {
        accountId,
        ...(accountName ? { accountName } : {}),
      });
      renderBlockerNote(ui, blocker);
      const act = await ui.select<"browser" | "recheck" | "stop">({
        message: "R2 Object Storage must be enabled before creating R2 tokens or buckets",
        initialValue: "browser",
        options: [
          {
            value: "browser",
            label: isSshSession(env)
              ? "Wait for R2 activation (SSH: open link manually)"
              : "Open R2 Overview in browser & auto-detect",
            hint: "auto-checks every 4s",
          },
          { value: "recheck", label: "Check R2 status now" },
          { value: "stop", label: "Stop setup here" },
        ],
      });
      if (act === "stop") {
        return {
          ok: false,
          deployToken,
          deployScope,
          deployChecks: evaluated.deployChecks,
          checks: evaluated.checks,
          replacedEnvDeployToken,
          pastedDeployToken,
          upgradedPaidInSession,
          registeredSubdomainInSession,
          mutatedAccount,
        };
      }
      if (act === "browser") {
        if (!isSshSession(env) && blocker.displayUrl && blocker.browserUrl) {
          await launchDashboardUrl({
            ui,
            openBrowser,
            displayUrl: blocker.displayUrl,
            browserUrl: blocker.browserUrl,
            ...(accountName ? { accountName } : {}),
          });
        }
        const waited = await ui.waitForCondition({
          message: "Waiting for R2 Object Storage activation...",
          resolvedMessage: () => "R2 Object Storage enabled",
          probe: async (signal) => {
            const p = await probeSinglePath(
              deployToken,
              accountId,
              "/r2/buckets?per_page=1",
              fetchImpl,
              retry,
              signal,
            );
            if (p.status === "ok") return { ok: true };
            if (p.status === "unknown" && p.rateLimited) return { ok: false, rateLimited: true };
            return { ok: false };
          },
        });
        if (waited.kind === "resolved") {
          markAccountMutated();
        }
      }
      cachedDeployChecks = undefined;
      continue;
    }

    // 5. workers.dev subdomain unregistered
    const subCheck = evaluated.checks.find(
      (c) => !c.ok && c.blocker === "workers_dev_unregistered",
    );
    if (subCheck) {
      const api = new CloudflareApi(deployToken, accountId, fetchImpl, retry);
      const res = await registerSubdomainInline({
        ui,
        api,
        openBrowser,
        env,
        fetch: fetchImpl,
        retry,
        token: deployToken,
        accountId,
        ...(accountName ? { accountName } : {}),
      });
      if (!res.resolved) {
        return {
          ok: false,
          deployToken,
          deployScope,
          deployChecks: evaluated.deployChecks,
          checks: evaluated.checks,
          replacedEnvDeployToken,
          pastedDeployToken,
          upgradedPaidInSession,
          registeredSubdomainInSession,
          mutatedAccount,
        };
      }
      if (res.registeredFresh) {
        registeredSubdomainInSession = true;
        markAccountMutated();
      }
      continue;
    }

    // 6. Docker not running (repo mode)
    const dockerCheck = evaluated.checks.find((c) => !c.ok && c.blocker === "docker_not_running");
    if (dockerCheck) {
      const blocker = buildPreflightBlocker("docker_not_running");
      renderBlockerNote(ui, blocker);
      const act = await ui.select<"wait" | "recheck" | "stop">({
        message: "Docker is required to build the cleanup container image from this checkout",
        initialValue: "wait",
        options: [
          { value: "wait", label: "Wait & auto-detect Docker (checks every 3s)" },
          { value: "recheck", label: "Check Docker now" },
          { value: "stop", label: "Stop setup here" },
        ],
      });
      if (act === "stop") {
        return {
          ok: false,
          deployToken,
          deployScope,
          deployChecks: evaluated.deployChecks,
          checks: evaluated.checks,
          replacedEnvDeployToken,
          pastedDeployToken,
          upgradedPaidInSession,
          registeredSubdomainInSession,
          mutatedAccount,
        };
      }
      if (act === "wait") {
        await ui.waitForCondition({
          message: "Waiting for Docker daemon (`docker info`)...",
          intervalMs: 3_000,
          resolvedMessage: () => "Docker daemon detected",
          probe: async () => ({ ok: await options.dockerAvailable() }),
        });
      }
      continue;
    }

    // 7. Wrangler bootstrap failure or any remaining uncategorized preflight failure
    const wranglerCheck = evaluated.checks.find(
      (c) => !c.ok && c.blocker === "wrangler_bootstrap_failed",
    );
    if (wranglerCheck) {
      renderBlockerNote(
        ui,
        buildPreflightBlocker("wrangler_bootstrap_failed", {
          ...(wranglerCheck.detail ? { detail: wranglerCheck.detail } : {}),
        }),
      );
    }
    const retryOther = await ui.confirm({
      message: "Retry preflight checks?",
      initialValue: false,
    });
    if (!retryOther) {
      return {
        ok: false,
        deployToken,
        deployScope,
        deployChecks: evaluated.deployChecks,
        checks: evaluated.checks,
        replacedEnvDeployToken,
        pastedDeployToken,
        upgradedPaidInSession,
        registeredSubdomainInSession,
        mutatedAccount,
      };
    }
    cachedDeployChecks = undefined;
  }
}
