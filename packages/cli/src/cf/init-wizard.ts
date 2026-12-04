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

import { EXIT_FAILED, type Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import {
  type AccessConfig,
  accessCommandFlags,
  type PlannedAccessConfig,
  preflightAccess,
} from "./access.ts";
import { CloudflareApi } from "./api.ts";
import { deps, preflight, type Tokens } from "./context.ts";
import {
  type CustomDomainConfig,
  type PlannedDomainTarget,
  preflightCustomDomains,
  targetsFromConfig,
} from "./domains.ts";
import { runInit, steps, workersComplete } from "./init.ts";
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
import { discover, isComplete } from "./instance.ts";
import { instanceNames } from "./naming.ts";
import type { DeploySource, QuotaBudgets } from "./source.ts";
import { resolveGuidedTokens } from "./tokens-guide.ts";
import { CancelledError, paint, type WizardUi, withSpinner } from "./ui.ts";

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

function formatCheckLine(
  io: Io,
  check: {
    readonly ok: boolean;
    readonly skipped?: boolean;
    readonly advisory?: boolean;
    readonly name: string;
    readonly detail?: string;
    readonly fix: string;
  },
): string {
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

async function promptForQuotas(
  ui: WizardUi,
  defaultQuota: { readonly dailyBytes: number; readonly hourlyBytes: number },
  quotaDailyFlag: number | undefined,
  quotaHourlyFlag: number | undefined,
): Promise<QuotaBudgets> {
  let dailyBytes = quotaDailyFlag;
  let hourlyBytes = quotaHourlyFlag;

  if (dailyBytes === undefined && hourlyBytes === undefined) {
    const preset = await ui.select<QuotaPresetId>({
      message: "Per-write-key spend bound (Pipelines output byte quota)",
      initialValue: "standard",
      options: [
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
      defaultValue: dailyDefault,
      validate: (v) => validateQuotaSize("quota-daily", v),
    });
    dailyBytes = parseSize("quota-daily", rawDaily);
  } else if (hourlyBytes === undefined) {
    const hourlyDefault = formatFlagSize(defaultQuota.hourlyBytes);
    const rawHourly = await ui.text({
      message: "Hourly byte limit per write key (UTC hour, e.g. 12GB)",
      placeholder: hourlyDefault,
      defaultValue: hourlyDefault,
      validate: (v) => validateQuotaSize("quota-hourly", v),
    });
    hourlyBytes = parseSize("quota-hourly", rawHourly);
  }

  return {
    ...(dailyBytes !== undefined ? { dailyBytes } : {}),
    ...(hourlyBytes !== undefined ? { hourlyBytes } : {}),
  };
}

export interface GuidedInitInput {
  readonly accountIdFlag?: string;
  readonly source: DeploySource;
  readonly sourceKind?: "package" | "repo";
  readonly repoFlag?: string;
  readonly nameFlag?: string;
  readonly labelFlag?: string;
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
  const d = deps(rawIo);
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const redactor = new Redactor();
  const safeIo = redactor.wrap(rawIo);
  const ui = d.ui(safeIo, { scrub: (text) => redactor.scrub(text) });

  // Pre-deploy wizard phase: CancelledError here means nothing was created.
  let prepared: {
    readonly tokens: Tokens;
    readonly accountId: string;
    readonly pre: Awaited<ReturnType<typeof preflight>>;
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

    // 1. Tokens (from env or browser-guided paste) & Cloudflare account resolution
    const { tokens, accountId, accountPicked, pastedTokens, preverified } =
      await resolveGuidedTokens({
        env: rawIo.env,
        singleToken: input.singleToken,
        ...(input.accountIdFlag !== undefined ? { accountIdFlag: input.accountIdFlag } : {}),
        io: safeIo,
        ui,
        redactor,
        openBrowser: d.openBrowser,
        fetch: rawIo.fetch,
        retry,
      });

    // 2. Read-only preflight BEFORE asking setup questions (reusing checks from pasted tokens)
    const pre = await withSpinner(
      ui,
      "Running read-only preflight checks...",
      async (spin) => {
        const result = await preflight({
          tokens,
          accountId,
          fetch: rawIo.fetch,
          source: input.source,
          dockerAvailable: d.dockerAvailable,
          retry,
          preverified,
        });
        if (result.ok) {
          const passed = result.checks.filter((c) => c.ok && !c.skipped && !c.advisory).length;
          const extras: string[] = [];
          const skipped = result.checks.filter((c) => c.skipped).length;
          const advisory = result.checks.filter((c) => c.advisory).length;
          if (advisory > 0) extras.push(`${advisory} advisory`);
          if (skipped > 0) extras.push(`${skipped} skipped`);
          const suffix = extras.length > 0 ? `, ${extras.join(", ")}` : "";
          spin.stop(`Preflight passed (${passed}/${result.checks.length} checks ok${suffix})`);
        } else {
          const failedCount = result.checks.filter((c) => !c.ok).length;
          spin.error(`Preflight failed (${failedCount} of ${result.checks.length} checks failed)`);
        }
        return result;
      },
      { onError: () => "Preflight check failed" },
    );

    ui.note(pre.checks.map((c) => formatCheckLine(safeIo, c)).join("\n"), "Preflight checks");
    if (tokens.single) {
      ui.warn(
        "--single-token (evaluation only): the deploy token — including Billing Read and account-wide Access Edit — will be stored in the sinks, the MCP Worker, and the cleanup Worker.",
      );
    }
    if (!pre.ok) {
      ui.error("Nothing was created. Fix the items marked ✗ and re-run `hapsu init`.");
      ui.cancel("Setup stopped.");
      return EXIT_FAILED;
    }

    // 3. Instance name / label
    const api = new CloudflareApi(tokens.deploy, accountId, rawIo.fetch, retry);
    let selectedLabel = input.labelFlag;
    let instanceName: string;

    if (input.nameFlag !== undefined) {
      instanceName = input.nameFlag;
    } else if (input.labelFlag !== undefined) {
      instanceName = generateInstanceName(input.labelFlag, d.randomBytes);
      ui.info(`Instance name: ${instanceName} (from --label ${input.labelFlag})`);
    } else {
      const answeredLabel = await ui.text({
        message: "Instance label (generates hapsu-<label>-<6chars>)",
        placeholder: "cf",
        defaultValue: "cf",
        validate: validateLabel,
      });
      selectedLabel = answeredLabel.trim();
      instanceName = generateInstanceName(selectedLabel, d.randomBytes);
      ui.info(`Instance name: ${instanceName}`);
    }

    const names = instanceNames(instanceName);

    // Inspect existing resources (for resume/repair detection and accurate plan counts).
    const snapshot = await withSpinner(
      ui,
      `Inspecting account for ${names.instance}...`,
      () => discover(api, names),
      {
        onSuccess: () => `Account state inspected for ${names.instance}`,
        onError: () => `Failed to inspect ${names.instance}`,
      },
    );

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
        ui.cancel("Setup stopped. Nothing was created.");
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
        ui.cancel("Setup stopped. Nothing was created.");
        return EXIT_FAILED;
      }
    }

    // If the instance is already complete (and not dry-run), skip prompts and delegate to runInit
    // so "already complete" handling and post-deploy steps (Custom Domains, Cloudflare Access) live in one place.
    if (isComplete(snapshot) && !input.dryRun) {
      prepared = {
        tokens,
        accountId,
        pre,
        names,
        project: input.projectFlag ?? "default",
        quota: {},
        ...(plannedDomains ? { plannedDomains } : {}),
        ...(plannedAccess ? { plannedAccess } : {}),
      };
    } else {
      const preserveExistingWorkers = workersComplete(snapshot, names);
      if (preserveExistingWorkers) {
        ui.info(
          "Existing Workers, variables, workers.dev settings, and credentials will be preserved; only missing or drifted resources will be repaired.",
        );
      }

      // 4. Project ID
      let project: string;
      if (input.projectFlag !== undefined) {
        project = input.projectFlag;
      } else if (preserveExistingWorkers) {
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
      const quota = preserveExistingWorkers
        ? {}
        : await promptForQuotas(ui, defaultQuota, input.quotaDailyFlag, input.quotaHourlyFlag);

      const reproduceCommand = buildInitCommand({
        ...(input.nameFlag !== undefined ? { instanceName: names.instance } : {}),
        ...(input.nameFlag === undefined && selectedLabel !== undefined
          ? { label: selectedLabel }
          : {}),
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
      if (accountPicked) {
        notes.push("Set CLOUDFLARE_ACCOUNT_ID first (multiple accounts are visible to your token)");
      }
      const reproduce = {
        label:
          input.nameFlag !== undefined
            ? "Run non-interactively (CI / agents)"
            : "Create another instance non-interactively (CI / agents)",
        command: reproduceCommand,
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      };

      // 6. Plan summary & confirmation
      const allSteps = steps(preserveExistingWorkers);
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
        `Project      ${preserveExistingWorkers ? "(preserved on existing Workers)" : project}`,
        `Spend bound  ${preserveExistingWorkers ? "(preserved on existing Workers)" : q.text}`,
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
          ui.cancel("Setup cancelled. Nothing was created.");
          return EXIT_FAILED;
        }
      }

      prepared = {
        tokens,
        accountId,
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
      ui.cancel("Setup cancelled. Nothing was created.");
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
      source: input.source,
      project: prepared.project,
      dryRun: input.dryRun,
      json: false,
      nonInteractive: false,
      teardownOnFailure: input.teardownOnFailure,
      verifyTimeoutSeconds: input.verifyTimeoutSeconds,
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
    },
    rawIo,
  );
}
