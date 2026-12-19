/**
 * Guided interactive setup for `hapsu init` (work plan D7/D8/D9).
 *
 * When run in an interactive terminal (both stdin and stderr TTY) without `--json`, `--yes`,
 * or `CI` / `HAPSU_NON_INTERACTIVE`:
 *   1. Resolves tokens (from env or browser-guided hidden paste) and Cloudflare account
 *      (offering a picker when multiple accounts are visible).
 *   2. Runs read-only preflight checks under `withSpinner` BEFORE asking setup questions.
 *   3. Prompts only for unspecified configuration (label, project, spend-bound quotas) with
 *      defaults, inline validation, and dollar-impact hints.
 *   4. Shows a concise deployment plan + equivalent non-interactive CLI command, asks to
 *      confirm, and delegates execution (plus optional Custom Domain setup) to `runInit`
 *      sharing the same `Redactor` and `WizardUi`.
 *
 * Non-interactive runs bypass this module completely so agents and CI scripts remain 100%
 * deterministic and flag-driven.
 */

import { TOKEN_ENV } from "../config.ts";
import { EXIT_FAILED, type Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import {
  type AccessConfig,
  accessCommandFlags,
  type PlannedAccessConfig,
  preflightAccess,
} from "./access.ts";
import { CloudflareApi } from "./api.ts";
import {
  createStoredAuthManager,
  formatShortAccountId,
  isStoredAuthBlockedByCi,
  isStoredAuthDisabled,
  offerSaveDeployTokenToKeychain,
} from "./auth-resolver.ts";
import type { TokenScope } from "./blockers.ts";
import { type Check, deps, envValue, explicitAccountId, type Tokens } from "./context.ts";
import { discoverAccountInstances } from "./discovery.ts";
import {
  type CustomDomainConfig,
  type PlannedDomainTarget,
  preflightCustomDomains,
  targetsFromConfig,
} from "./domains.ts";
import {
  continuingLine,
  issuesWriteKey,
  resumeMarkerProblems,
  runInit,
  steps,
  takenNextStep,
  workerComplete,
} from "./init.ts";
import {
  buildInitCommand,
  defaultQuotaBudgets,
  formatBytes,
  formatFlagSize,
  generateInstanceName,
  parseSize,
  quotaSummary,
  validateLabel,
  validateProject,
  validateQuotaSize,
  worstCaseUsdPerDay,
} from "./init-args.ts";
import { discover, existing, isComplete } from "./instance.ts";
import { APPS, assertInstanceOperationAllowed, instanceNames } from "./naming.ts";
import { runAccountPreflightWithRepair } from "./remediate.ts";
import type { DeploySource, QuotaBudgets } from "./source.ts";
import {
  type DeployTokenPhaseResult,
  resolveDataAndSqlTokens,
  resolveDeployTokenAndAccount,
} from "./tokens-guide.ts";
import { CancelledError, type WizardUi, withSpinner } from "./ui.ts";

type QuotaPresetId = "standard" | "light" | "high" | "custom";

interface QuotaPresetDef {
  readonly id: Exclude<QuotaPresetId, "standard" | "custom">;
  readonly title: string;
  readonly dailyBytes: number;
  readonly hourlyBytes: number;
}

const EXTRA_QUOTA_PRESETS: readonly QuotaPresetDef[] = [
  { id: "light", title: "Light / Dev", dailyBytes: 10e9, hourlyBytes: 2e9 },
  { id: "high", title: "High volume", dailyBytes: 500e9, hourlyBytes: 60e9 },
];

function formatCostHint(dailyBytes: number, prefix = ""): string {
  const usd = worstCaseUsdPerDay(dailyBytes).toFixed(2);
  return `${prefix}~$${usd}/day per key at most`;
}

/** First option of a resumed run's spend-bound question: Enter on it asks again. */
const CHOOSE_QUOTA = "choose";

/**
 * Asks for the spend bound the flags leave open. `resumed` is a run that continues a partial
 * instance whose ingest Worker is not deployed yet: the bound the earlier run chose is not
 * readable there, so no bound is preselected and Enter does not accept one.
 */
async function promptForQuotas(
  ui: WizardUi,
  defaultQuota: { readonly dailyBytes: number; readonly hourlyBytes: number },
  quotaDailyFlag: number | undefined,
  quotaHourlyFlag: number | undefined,
  resumed = false,
): Promise<QuotaBudgets> {
  let dailyBytes = quotaDailyFlag;
  let hourlyBytes = quotaHourlyFlag;
  // A resumed run's single-size question has no default either.
  const sizeDefault = (bytes: number) => (resumed ? {} : { defaultValue: formatFlagSize(bytes) });

  if (dailyBytes === undefined && hourlyBytes === undefined) {
    let preset: QuotaPresetId | typeof CHOOSE_QUOTA;
    for (;;) {
      preset = await selectQuotaPreset(ui, defaultQuota, resumed);
      if (preset !== CHOOSE_QUOTA) break;
      ui.warn(
        "Choose a spend bound: the earlier run's choice cannot be read yet, so none is preselected. " +
          "Pass --quota-daily and --quota-hourly to skip this question.",
      );
    }
    const matched = EXTRA_QUOTA_PRESETS.find((p) => p.id === preset);
    if (matched) {
      dailyBytes = matched.dailyBytes;
      hourlyBytes = matched.hourlyBytes;
    } else if (preset === "custom") {
      const dailyDefault = formatFlagSize(defaultQuota.dailyBytes);
      const hourlyDefault = formatFlagSize(defaultQuota.hourlyBytes);
      const rawDaily = await ui.text({
        message: "Daily byte limit per write key (UTC day, e.g. 50GB)",
        placeholder: dailyDefault,
        defaultValue: dailyDefault,
        validate: (v) => validateQuotaSize("quota-daily", v),
      });
      dailyBytes = parseSize("quota-daily", rawDaily);
      const rawHourly = await ui.text({
        message: "Hourly byte limit per write key (UTC hour, e.g. 6GB)",
        placeholder: hourlyDefault,
        defaultValue: hourlyDefault,
        validate: (v) => validateQuotaSize("quota-hourly", v),
      });
      hourlyBytes = parseSize("quota-hourly", rawHourly);
    }
  } else if (dailyBytes === undefined) {
    const dailyDefault = formatFlagSize(defaultQuota.dailyBytes);
    const rawDaily = await ui.text({
      message: "Daily byte limit per write key (UTC day, e.g. 100GB)",
      placeholder: dailyDefault,
      ...sizeDefault(defaultQuota.dailyBytes),
      validate: (v) => validateQuotaSize("quota-daily", v),
    });
    dailyBytes = parseSize("quota-daily", rawDaily);
  } else if (hourlyBytes === undefined) {
    const hourlyDefault = formatFlagSize(defaultQuota.hourlyBytes);
    const rawHourly = await ui.text({
      message: "Hourly byte limit per write key (UTC hour, e.g. 12GB)",
      placeholder: hourlyDefault,
      ...sizeDefault(defaultQuota.hourlyBytes),
      validate: (v) => validateQuotaSize("quota-hourly", v),
    });
    hourlyBytes = parseSize("quota-hourly", rawHourly);
  }

  return {
    ...(dailyBytes !== undefined ? { dailyBytes } : {}),
    ...(hourlyBytes !== undefined ? { hourlyBytes } : {}),
  };
}

function selectQuotaPreset(
  ui: WizardUi,
  defaultQuota: { readonly dailyBytes: number; readonly hourlyBytes: number },
  resumed: boolean,
): Promise<QuotaPresetId | typeof CHOOSE_QUOTA> {
  return ui.select<QuotaPresetId | typeof CHOOSE_QUOTA>({
    message: "Per-write-key spend bound (Pipelines output byte quota)",
    ...(resumed ? {} : { initialValue: "standard" }),
    options: [
      ...(resumed
        ? [
            {
              value: CHOOSE_QUOTA as typeof CHOOSE_QUOTA,
              label: "Choose a bound below",
              hint: "the earlier run's bound cannot be read yet, so none is preselected",
            },
          ]
        : []),
      {
        value: "standard",
        label: `Standard — ${formatBytes(defaultQuota.dailyBytes)}/day · ${formatBytes(defaultQuota.hourlyBytes)}/hour`,
        hint: formatCostHint(defaultQuota.dailyBytes, "default, "),
      },
      ...EXTRA_QUOTA_PRESETS.map((p) => ({
        value: p.id as QuotaPresetId,
        label: `${p.title} — ${formatBytes(p.dailyBytes)}/day · ${formatBytes(p.hourlyBytes)}/hour`,
        hint: formatCostHint(p.dailyBytes),
      })),
      {
        value: "custom",
        label: "Custom...",
        hint: "enter daily and hourly byte limits",
      },
    ],
  });
}

export interface GuidedInitInput {
  readonly accountIdFlag?: string;
  readonly source: DeploySource;
  readonly sourceKind?: "package" | "repo";
  readonly repoFlag?: string;
  readonly nameFlag?: string;
  /** Name already checked by the caller (a --label or the non-interactive default). */
  readonly preparedName?: string;
  readonly labelFlag?: string;
  readonly disposable?: boolean;
  readonly projectFlag?: string;
  readonly quotaDailyFlag?: number;
  readonly quotaHourlyFlag?: number;
  readonly domains?: CustomDomainConfig;
  readonly access?: AccessConfig;
  readonly singleToken: boolean;
  readonly dryRun: boolean;
  readonly teardownOnFailure: boolean;
  readonly verifyTimeoutSeconds: number;
}

export async function runGuidedInit(input: GuidedInitInput, rawIo: Io): Promise<number> {
  // A name that is already known is refused before the intro, token prompts, or account calls.
  if (input.preparedName !== undefined) {
    assertInstanceOperationAllowed(input.preparedName, "init", rawIo);
  } else if (input.nameFlag !== undefined) {
    assertInstanceOperationAllowed(input.nameFlag, "init", rawIo);
  }
  const d = deps(rawIo);
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  // Dedicated progress redactor (runInit adds new write-key/mcp-token to it so they stay off
  // stderr while still printing once on stdout). Deploy/data/sql/account are also mirrored to
  // `rawIo.redactor` so main()'s top-level catch always scrubs stored/pasted tokens (B1).
  const redactor = new Redactor();
  const safeIo = redactor.wrap(rawIo);
  const ui = d.ui(safeIo, { scrub: (text) => redactor.scrub(text) });
  const authManager = createStoredAuthManager(safeIo);

  // Pre-deploy wizard phase: track whether account-level state changed (Paid/R2/workers.dev)
  // so cancellation copy never falsely claims "Nothing was created."
  let mutatedAccount = false;
  // True when this run continues an existing instance (`--name`, or the label of a partial one).
  let resuming = input.nameFlag !== undefined;
  let prepared: {
    readonly tokens: Tokens;
    readonly accountId: string;
    readonly accountName?: string;
    readonly deployScope: TokenScope;
    readonly upgradedPaidInSession: boolean;
    readonly verifyTimeoutSeconds: number;
    readonly replacedEnvTokens: readonly string[];
    readonly pre: { readonly ok: boolean; readonly checks: Check[] };
    readonly names: ReturnType<typeof instanceNames>;
    readonly project: string;
    readonly quota: QuotaBudgets;
    readonly plannedDomains?: readonly PlannedDomainTarget[];
    readonly plannedAccess?: PlannedAccessConfig;
    readonly reproduce?: {
      readonly label: string;
      readonly command: string;
      readonly note?: string;
    };
  };

  try {
    ui.intro("hapsu init");
    ui.info(`Deployment source: ${input.source.description}`);

    // Phase 1A: Deploy token & Cloudflare account resolution
    // Check stored credentials first when no env deploy token is set (and not disabled by CI/env).
    let storedPhase1a: DeployTokenPhaseResult | undefined;

    if (
      !envValue(rawIo.env, TOKEN_ENV) &&
      !isStoredAuthDisabled(rawIo.env) &&
      !isStoredAuthBlockedByCi(rawIo.env)
    ) {
      const loadedCfg = authManager.loadConfig();
      const storedAccounts = loadedCfg.config.accounts;
      const storedIds = Object.keys(storedAccounts);
      const explicitAcct = explicitAccountId(input.accountIdFlag, rawIo.env);

      let chosenAccountId: string | undefined;
      if (explicitAcct) {
        // Explicit --account-id: use stored token if present, otherwise fall through to paste flow.
        if (storedAccounts[explicitAcct]) chosenAccountId = explicitAcct;
      } else if (storedIds.length > 0) {
        const NEW_ACCT = "__new__";
        const defaultId =
          loadedCfg.config.defaultAccountId && storedAccounts[loadedCfg.config.defaultAccountId]
            ? loadedCfg.config.defaultAccountId
            : storedIds[0];
        const choice = await ui.select<string>({
          message: "Cloudflare deploy authentication",
          ...(defaultId ? { initialValue: defaultId } : {}),
          options: [
            ...storedIds.map((id) => {
              const a = storedAccounts[id];
              const backend =
                a?.credentialBackend === "insecure-file"
                  ? "plaintext file"
                  : authManager.keychain.name;
              const labelName = a?.name
                ? `${a.name} (${formatShortAccountId(id)})`
                : formatShortAccountId(id);
              return {
                value: id,
                label: `Use saved deploy token for ${labelName}`,
                hint: `${backend}${id === loadedCfg.config.defaultAccountId ? ", default" : ""}`,
              };
            }),
            {
              value: NEW_ACCT,
              label: "Use a different account / paste a new token",
            },
          ],
        });
        if (choice !== NEW_ACCT) chosenAccountId = choice;
      }

      if (chosenAccountId) {
        try {
          const loaded = await authManager.loadToken(chosenAccountId);
          if (loaded) {
            const acctMeta = storedAccounts[chosenAccountId];
            redactor.add("account", chosenAccountId);
            redactor.add("deploy", loaded.token);
            rawIo.redactor?.add("account", chosenAccountId);
            rawIo.redactor?.add("deploy", loaded.token);
            const acctLabel = acctMeta?.name
              ? `${acctMeta.name} (${formatShortAccountId(chosenAccountId)})`
              : formatShortAccountId(chosenAccountId);
            ui.info(`Auth: ${loaded.backendLabel} · ${acctLabel}`);
            storedPhase1a = {
              deploy: loaded.token,
              accountId: chosenAccountId,
              ...(acctMeta?.name ? { accountName: acctMeta.name } : {}),
              accountPicked: storedIds.length > 1,
              deployScope: acctMeta?.tokenScope ?? "account",
              pastedDeploy: false,
              deployTokenFromEnv: false,
            };
          }
        } catch (err) {
          ui.warn(
            `Could not read saved deploy token (${err instanceof Error ? err.message : String(err)}); falling back to interactive token setup.`,
          );
        }
      }
    }

    const phase1a =
      storedPhase1a ??
      (await resolveDeployTokenAndAccount({
        env: rawIo.env,
        ...(input.accountIdFlag !== undefined ? { accountIdFlag: input.accountIdFlag } : {}),
        io: safeIo,
        ui,
        redactor,
        openBrowser: d.openBrowser,
        fetch: rawIo.fetch,
        retry,
      }));
    rawIo.redactor?.add("account", phase1a.accountId);
    rawIo.redactor?.add("deploy", phase1a.deploy);

    // Phase 1B: Account-state & local preflight (Paid / R2 / workers.dev / Docker / Wrangler)
    // Runs BEFORE Phase 1C (HAPSU_DATA_TOKEN) so R2 is enabled before asking for an R2 token.
    const phase1b = await runAccountPreflightWithRepair({
      ui,
      io: safeIo,
      env: rawIo.env,
      openBrowser: d.openBrowser,
      fetch: rawIo.fetch,
      retry,
      redactor,
      accountId: phase1a.accountId,
      ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
      deployToken: phase1a.deploy,
      deployScope: phase1a.deployScope,
      deployTokenFromEnv: phase1a.deployTokenFromEnv,
      ...(phase1a.deployChecks ? { initialDeployChecks: phase1a.deployChecks } : {}),
      source: input.source,
      dockerAvailable: d.dockerAvailable,
      wranglerFactory: (creds) => d.wrangler(input.source.wranglerCommand, creds),
      dryRun: input.dryRun,
      onMutatedAccount: () => {
        mutatedAccount = true;
      },
    });
    mutatedAccount = mutatedAccount || phase1b.mutatedAccount;

    if (!phase1b.ok) {
      ui.error(
        mutatedAccount
          ? "No Hapsu instance resources were created (account-level changes completed above remain in place). Fix the remaining items and re-run `hapsu init`."
          : "Nothing was created. Fix the items marked ✗ and re-run `hapsu init`.",
      );
      ui.cancel("Setup stopped.");
      return EXIT_FAILED;
    }

    // Prompt to save a freshly pasted full deploy token to OS keychain (never saves env tokens).
    if (!input.dryRun && (phase1a.pastedDeploy || phase1b.pastedDeployToken)) {
      await offerSaveDeployTokenToKeychain({
        io: safeIo,
        ui,
        manager: authManager,
        accountId: phase1a.accountId,
        ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
        token: phase1b.deployToken,
        tokenScope: phase1b.deployScope,
        singleToken: input.singleToken,
      });
    }

    // Phase 1C: Data (HAPSU_DATA_TOKEN) & optional SQL token (now that R2 is enabled)
    const phase1c = await resolveDataAndSqlTokens({
      env: rawIo.env,
      singleToken: input.singleToken,
      deploy: phase1b.deployToken,
      accountId: phase1a.accountId,
      ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
      io: safeIo,
      ui,
      redactor,
      openBrowser: d.openBrowser,
      fetch: rawIo.fetch,
      retry,
      dryRun: input.dryRun,
    });

    const tokens = phase1c.tokens;
    rawIo.redactor?.add("deploy", tokens.deploy);
    rawIo.redactor?.add("data", tokens.data);
    rawIo.redactor?.add("sql", tokens.sql);
    rawIo.redactor?.add("analytics", tokens.analytics);
    const accountId = phase1a.accountId;
    const accountPicked = phase1a.accountPicked;
    const pastedTokens = [
      ...(phase1a.pastedDeploy || phase1b.pastedDeployToken ? ["CLOUDFLARE_API_TOKEN"] : []),
      ...phase1c.pastedTokens,
    ];
    const replacedEnvTokens = [
      ...(phase1a.replacedEnvDeployToken || phase1b.replacedEnvDeployToken
        ? ["CLOUDFLARE_API_TOKEN"]
        : []),
      ...phase1c.replacedEnvTokens,
    ];
    const allChecks: Check[] = [
      ...phase1b.checks,
      ...(phase1c.dataChecks ?? []),
      ...(phase1c.sqlChecks ?? []),
    ];
    const pre = { ok: allChecks.every((c) => c.ok), checks: allChecks };

    if (tokens.single) {
      ui.warn(
        "--single-token (evaluation only): the deploy token — including Billing Read and account-wide Access Edit — will be stored in the sinks, the MCP Worker, and the jobs Worker.",
      );
    }
    if (!pre.ok) {
      ui.error(
        mutatedAccount
          ? "No Hapsu instance resources were created. Fix the items marked ✗ and re-run `hapsu init`."
          : "Nothing was created. Fix the items marked ✗ and re-run `hapsu init`.",
      );
      ui.cancel("Setup stopped.");
      return EXIT_FAILED;
    }

    // Raise verify timeout automatically when workers.dev subdomain was freshly registered in this run.
    const effectiveVerifyTimeout = phase1b.registeredSubdomainInSession
      ? Math.max(input.verifyTimeoutSeconds, 300)
      : input.verifyTimeoutSeconds;

    // 3. Instance name / label. Preflight stays first. A name typed here is refused
    // before this instance is inspected and before the next question.
    const api = new CloudflareApi(tokens.deploy, accountId, rawIo.fetch, retry);
    const bucketS3 = {
      accountId,
      storageToken: tokens.data,
      fetch: rawIo.fetch,
      retry,
      ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
    };
    let selectedLabel = input.labelFlag;
    let instanceName: string;
    let snapshot: Awaited<ReturnType<typeof discover>> | undefined;

    if (input.preparedName !== undefined) {
      instanceName = input.preparedName;
      if (input.labelFlag !== undefined && input.nameFlag === undefined) {
        ui.info(
          `Instance name: ${instanceName} (from ${input.disposable ? "--disposable " : ""}--label ${input.labelFlag})`,
        );
      } else if (input.disposable && input.nameFlag === undefined) {
        ui.info(`Instance name: ${instanceName} (from --disposable)`);
      }
    } else if (input.nameFlag !== undefined) {
      instanceName = input.nameFlag;
    } else {
      // Surface an informational notice if partial instances exist, without auto-resuming.
      const existingCandidates = await discoverAccountInstances(api).catch(() => []);
      const partials = existingCandidates.filter((c) => c.partial);
      if (partials.length > 0) {
        const first = partials[0];
        if (first) {
          ui.info(
            `Note: found ${partials.length} partial instance${partials.length === 1 ? "" : "s"} in this account (${partials.map((p) => p.name).join(", ")}). ` +
              `To resume it, type its label below or run \`hapsu init --name ${first.name}\`; to remove it: \`hapsu teardown --name ${first.name}\`.`,
          );
        }
      }
      for (;;) {
        const answeredLabel = await ui.text({
          message: input.disposable
            ? "Disposable instance tag: 1-12 lowercase letters or digits (generates hapsu-<tag><6chars>)"
            : "Instance label: 1-18 lowercase letters or digits, no hyphen or underscore, not ingest/mcp/jobs (creates hapsu-<label>, e.g. prod)",
          placeholder: input.disposable ? "e2e" : "prod",
          validate: (v) => validateLabel(v, input.disposable === true),
        });
        selectedLabel = answeredLabel.trim();
        const promptedName = input.disposable
          ? generateInstanceName(selectedLabel, d.randomBytes)
          : `hapsu-${selectedLabel}`;
        const checkedName = assertInstanceOperationAllowed(promptedName, "init", rawIo);
        const probeNames = instanceNames(checkedName);
        const probeSnapshot = await withSpinner(
          ui,
          `Inspecting account for ${probeNames.instance}...`,
          () => discover(api, probeNames, { bucketS3 }),
          {
            onSuccess: () => `Account state inspected for ${probeNames.instance}`,
            onError: () => `Failed to inspect ${probeNames.instance}`,
          },
        );
        if (
          existing(probeSnapshot, probeNames).length > 0 &&
          !isComplete(probeSnapshot, probeNames.instance)
        ) {
          // The user typed the label of a partial instance (the note above names it): offer to
          // continue it as `init --name` would. The plan and the Proceed question still follow.
          const resume = await ui.confirm({
            message: `${probeNames.instance} is a partial instance in this account. Continue setting it up?`,
            initialValue: true,
          });
          if (!resume) continue;
          resuming = true;
          instanceName = checkedName;
          snapshot = probeSnapshot;
          break;
        }
        if (existing(probeSnapshot, probeNames).length > 0) {
          // A partial instance was offered above, so this one is complete.
          ui.warn(`Label "${selectedLabel}" is taken${takenNextStep(probeNames.instance, true)}`);
          continue;
        }
        instanceName = checkedName;
        snapshot = probeSnapshot;
        ui.info(`Instance name: ${instanceName}`);
        break;
      }
    }

    const names = instanceNames(instanceName);

    // Inspect existing resources (for taken-label/marker/resume detection and accurate plan counts).
    if (!snapshot) {
      snapshot = await withSpinner(
        ui,
        `Inspecting account for ${names.instance}...`,
        () => discover(api, names, { bucketS3 }),
        {
          onSuccess: () => `Account state inspected for ${names.instance}`,
          onError: () => `Failed to inspect ${names.instance}`,
        },
      );
    }

    const foundResources = existing(snapshot, names);
    if (foundResources.length > 0) {
      if (!resuming) {
        const label = names.instance.slice("hapsu-".length);
        ui.error(
          `The label "${label}" is taken${takenNextStep(names.instance, isComplete(snapshot, names.instance))}`,
        );
        ui.cancel(
          mutatedAccount
            ? "Setup stopped (account-level changes completed above remain in place; no Hapsu instance resources were created)."
            : "Setup stopped. Nothing was created.",
        );
        return EXIT_FAILED;
      }
      const markerProblems = resumeMarkerProblems(snapshot, names);
      if (markerProblems.length > 0) {
        ui.error(
          `Refusing to continue ${names.instance}: ${markerProblems.join("; ")}. ` +
            "A resource without a matching Hapsu marker is never modified.",
        );
        ui.cancel(
          mutatedAccount
            ? "Setup stopped (account-level changes completed above remain in place; no Hapsu instance resources were created)."
            : "Setup stopped. Nothing was created.",
        );
        return EXIT_FAILED;
      }
      // A resumed run says so, and what is already done, before any question.
      if (!isComplete(snapshot, names.instance)) ui.info(continuingLine(snapshot, names));
    }

    const defaultQuota = defaultQuotaBudgets(input.source, names);

    // Validate explicit domain flags BEFORE asking to deploy (or running dry-run).
    let plannedDomains: readonly PlannedDomainTarget[] | undefined;
    const explicitDomainTargets = targetsFromConfig(input.domains);
    if (explicitDomainTargets.length > 0) {
      try {
        const domainCheck = await withSpinner(
          ui,
          "Validating Custom Domain flags...",
          () => preflightCustomDomains({ api, names, targets: explicitDomainTargets }),
          {
            onSuccess: (r) =>
              r.zonesUnavailable
                ? "Custom Domain ownership checked (zone lookup skipped without Zone Read)"
                : "Custom Domains verified against active zones",
            onError: () => "Custom Domain preflight failed",
          },
        );
        plannedDomains = domainCheck.targets;
      } catch (err) {
        ui.error(err instanceof Error ? err.message : String(err));
        ui.cancel(
          mutatedAccount
            ? "Setup stopped (account-level changes completed above remain in place; no Hapsu instance resources were created)."
            : "Setup stopped. Nothing was created.",
        );
        return EXIT_FAILED;
      }
    }

    // Validate explicit Cloudflare Access flags BEFORE asking to deploy (or running dry-run).
    let plannedAccess: PlannedAccessConfig | undefined;
    if (input.access?.enabled) {
      const accessCfg = input.access;
      try {
        plannedAccess = await withSpinner(
          ui,
          "Validating Cloudflare Access flags...",
          () =>
            preflightAccess({
              api,
              names,
              snapshot,
              ...(input.domains?.mcp ? { mcpDomainFlag: input.domains.mcp } : {}),
              config: accessCfg,
            }),
          {
            onSuccess: (p) =>
              p.existingApp
                ? `Cloudflare Access app verified (${p.domain})`
                : `Cloudflare Access ready for ${p.domain}`,
            onError: () => "Cloudflare Access preflight failed",
          },
        );
      } catch (err) {
        ui.error(err instanceof Error ? err.message : String(err));
        ui.cancel(
          mutatedAccount
            ? "Setup stopped (account-level changes completed above remain in place; no Hapsu instance resources were created)."
            : "Setup stopped. Nothing was created.",
        );
        return EXIT_FAILED;
      }
    }

    // If the instance is already complete (and not dry-run), skip prompts and delegate to runInit
    // so "already complete" handling and post-deploy steps (Custom Domains, Cloudflare Access) live in one place.
    if (isComplete(snapshot, names.instance) && !input.dryRun) {
      ui.success(`${names.instance} is already complete; nothing will be redeployed.`);
      prepared = {
        tokens,
        accountId,
        ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
        deployScope: phase1b.deployScope,
        upgradedPaidInSession: phase1b.upgradedPaidInSession,
        verifyTimeoutSeconds: effectiveVerifyTimeout,
        replacedEnvTokens,
        pre,
        names,
        project: input.projectFlag ?? "default",
        quota: {},
        ...(plannedDomains ? { plannedDomains } : {}),
        ...(plannedAccess ? { plannedAccess } : {}),
      };
    } else {
      const kept = APPS.filter((app) => workerComplete(snapshot, names, app));
      const newWriteKey = issuesWriteKey(snapshot);
      const newIngest = snapshot.workers.ingest === undefined;
      if (kept.length === APPS.length) {
        ui.info(
          "Existing Workers, variables, workers.dev settings, and credentials will be preserved; only missing or drifted resources will be repaired.",
        );
      } else if (kept.length > 0) {
        ui.info(
          `${kept.map((app) => names.worker[app]).join(", ")} will be kept with their variables, workers.dev settings, and credentials; only missing or incomplete resources will be deployed.`,
        );
      }

      // 4. Project ID
      let project: string;
      if (input.projectFlag !== undefined) {
        project = input.projectFlag;
      } else if (!newWriteKey) {
        project = "default";
      } else {
        const answeredProject = await ui.text({
          message: "Initial project_id (mapped to your first write key)",
          placeholder: "default",
          defaultValue: "default",
          validate: validateProject,
        });
        project = answeredProject.trim();
      }

      // 5. Spend-bound byte quotas
      const quota = newIngest
        ? await promptForQuotas(
            ui,
            defaultQuota,
            input.quotaDailyFlag,
            input.quotaHourlyFlag,
            foundResources.length > 0,
          )
        : {
            ...(input.quotaDailyFlag !== undefined ? { dailyBytes: input.quotaDailyFlag } : {}),
            ...(input.quotaHourlyFlag !== undefined ? { hourlyBytes: input.quotaHourlyFlag } : {}),
          };

      const reproduceCommand = buildInitCommand({
        ...(resuming ? { instanceName: names.instance } : {}),
        ...(!resuming && selectedLabel !== undefined ? { label: selectedLabel } : {}),
        ...(input.disposable ? { disposable: true } : {}),
        project,
        quota,
        defaultQuota,
        singleToken: tokens.single,
        ...(input.domains?.ingest ? { ingestDomain: input.domains.ingest } : {}),
        ...(input.domains?.mcp ? { mcpDomain: input.domains.mcp } : {}),
        ...(input.domains?.keepWorkersDev ? { keepWorkersDev: true } : {}),
        ...accessCommandFlags(input.access),
        ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
        ...(input.repoFlag !== undefined ? { repo: input.repoFlag } : {}),
        verifyTimeoutSeconds: input.verifyTimeoutSeconds,
        teardownOnFailure: input.teardownOnFailure,
        dryRun: input.dryRun,
        yes: true,
      });

      const notes: string[] = [];
      if (pastedTokens.length > 0) {
        notes.push(`Set ${pastedTokens.join(", ")} in your environment for non-interactive runs`);
      }
      if (replacedEnvTokens.length > 0) {
        notes.push(
          `Your shell environment still holds the old ${replacedEnvTokens.join(", ")} — update it before running status/upgrade/teardown`,
        );
      }
      if (accountPicked) {
        notes.push("Set CLOUDFLARE_ACCOUNT_ID first (multiple accounts are visible to your token)");
      }
      const reproduce = {
        label: resuming
          ? "Run non-interactively (CI / agents)"
          : "Create another instance non-interactively (CI / agents)",
        command: reproduceCommand,
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      };

      // 6. Plan summary & confirmation
      const allSteps = steps(names);
      const toCreate = allSteps.filter((s) => s.kind === "create" && !s.done(snapshot)).length;
      const toDeploy = allSteps.filter((s) => s.kind === "deploy" && !s.done(snapshot)).length;
      const toSkip = allSteps.filter((s) => s.kind !== "verify" && s.done(snapshot)).length;
      const q = quotaSummary(input.source, names, quota);

      const actionParts: string[] = [];
      if (toCreate > 0) actionParts.push(`create ${toCreate} resource${toCreate === 1 ? "" : "s"}`);
      if (toDeploy > 0) actionParts.push(`deploy ${toDeploy} Worker${toDeploy === 1 ? "" : "s"}`);
      if (toSkip > 0) actionParts.push(`skip ${toSkip} existing`);
      actionParts.push("verify");

      const planLines = [
        `Instance     ${names.instance}`,
        `Project      ${newWriteKey ? project : "(preserved on existing Workers)"}`,
        `Spend bound  ${newIngest ? q.text : "(preserved on existing Workers)"}`,
        `Tokens       ${tokens.single ? "single-token (deploy token reused)" : tokens.sql !== tokens.data ? "separate deploy / data / sql" : "separate deploy / data"}`,
        `Steps        ${actionParts.join(", ")}`,
        `CLI command  ${reproduceCommand}`,
        ...(reproduce.note ? [`Note         ${reproduce.note}`] : []),
      ];
      ui.note(planLines.join("\n"), input.dryRun ? "Deployment plan (dry run)" : "Deployment plan");

      if (!input.dryRun) {
        const proceed = await ui.confirm({
          message: "Proceed with deployment?",
          initialValue: true,
        });
        if (!proceed) {
          ui.cancel(
            `${mutatedAccount ? "Setup cancelled (account-level changes completed above remain in place; no Hapsu instance resources were created)." : "Setup cancelled. Nothing was created."} Run \`hapsu init\` again to answer the questions again, or run the CLI command above to skip them.`,
          );
          return EXIT_FAILED;
        }
      }

      prepared = {
        tokens,
        accountId,
        ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
        deployScope: phase1b.deployScope,
        upgradedPaidInSession: phase1b.upgradedPaidInSession,
        verifyTimeoutSeconds: effectiveVerifyTimeout,
        replacedEnvTokens,
        pre,
        names,
        project,
        quota,
        ...(plannedDomains ? { plannedDomains } : {}),
        ...(plannedAccess ? { plannedAccess } : {}),
        reproduce,
      };
    }
  } catch (err) {
    if (err instanceof CancelledError) {
      ui.cancel(
        mutatedAccount
          ? "Setup cancelled (account-level changes completed above remain in place; no Hapsu instance resources were created)."
          : "Setup cancelled. Nothing was created.",
      );
      return EXIT_FAILED;
    }
    throw err;
  }

  // Deployment and post-deploy phases (outside pre-deploy CancelledError handler so post-deploy
  // cancellation in Custom Domains or Cloudflare Access steps never misreports "Nothing was created").
  return await runInit(
    {
      names: prepared.names,
      tokens: prepared.tokens,
      accountId: prepared.accountId,
      ...(prepared.accountName ? { accountName: prepared.accountName } : {}),
      deployTokenScope: prepared.deployScope,
      upgradedPaidInSession: prepared.upgradedPaidInSession,
      ...(prepared.replacedEnvTokens.length > 0
        ? { replacedEnvTokens: prepared.replacedEnvTokens }
        : {}),
      source: input.source,
      project: prepared.project,
      dryRun: input.dryRun,
      json: false,
      nonInteractive: false,
      teardownOnFailure: input.teardownOnFailure,
      verifyTimeoutSeconds: prepared.verifyTimeoutSeconds,
      quota: prepared.quota,
      preflightResult: prepared.pre,
      redactor,
      ui,
      ...(input.domains ? { domains: input.domains } : {}),
      ...(prepared.plannedDomains ? { plannedDomains: prepared.plannedDomains } : {}),
      ...(input.access ? { access: input.access } : {}),
      ...(prepared.plannedAccess ? { plannedAccess: prepared.plannedAccess } : {}),
      ...(prepared.reproduce ? { reproduce: prepared.reproduce } : {}),
      ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
      ...(input.repoFlag !== undefined ? { repoFlag: input.repoFlag } : {}),
      ...(input.disposable ? { disposable: true } : {}),
      requireFresh: !resuming,
    },
    rawIo,
  );
}
