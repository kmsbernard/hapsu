/**
 * The two post-deploy steps (D9 Custom Domains, D10 Cloudflare Access), shared by `hapsu init`
 * and by `hapsu domains add` / `hapsu cf-access enable` (edge-command.ts). Moved out of init.ts
 * unchanged: each caller passes an `EdgeStepContext` and its own retry-command builder.
 */

import type { Io } from "../io.ts";
import {
  ACCESS_SERVICE_TOKENS_URL,
  AccessApplyError,
  type AccessConfig,
  type AccessOutcome,
  applyAccess,
  type PlannedAccessConfig,
  promptAccess,
} from "./access.ts";
import { ApiError, type CloudflareApi } from "./api.ts";
import { dnsRecordsLinks, tokenEditLinks } from "./blockers.ts";
import { deps } from "./context.ts";
import {
  applyCustomDomains,
  type CustomDomainConfig,
  DomainApplyError,
  type DomainOutcome,
  type PlannedDomainTarget,
  promptCustomDomains,
  type StepProgressReporter,
} from "./domains.ts";
import type { StepRecord } from "./init.ts";
import { type Snapshot, workerIngressUrl } from "./instance.ts";
import type { InstanceNames } from "./naming.ts";
import { isSshSession, launchDashboardUrl } from "./remediate.ts";
import type { InitSession } from "./session.ts";
import { CancelledError, type SpinnerHandle, type WizardUi } from "./ui.ts";

/** The options a step reads; `InitOptions` satisfies it. Without `ui`, a step runs only from flags. */
export interface EdgeOptions {
  readonly names: InstanceNames;
  readonly ui?: WizardUi;
  readonly verifyTimeoutSeconds: number;
  readonly nonInteractive?: boolean;
  readonly json: boolean;
  readonly domains?: CustomDomainConfig;
}

export interface EdgeStepContext {
  readonly o: EdgeOptions;
  readonly session: InitSession;
  readonly rawIo: Io;
  readonly reporter: StepProgressReporter;
  readonly elapsed: () => number;
  readonly plannedDomains: readonly PlannedDomainTarget[];
  readonly plannedAccess?: PlannedAccessConfig;
  readonly setActiveSpin: (spin: SpinnerHandle | undefined) => void;
  readonly setResumeCmd: (cmd: string) => void;
  readonly onInterrupt: () => void;
  /** The command printed after a failed step (init: `hapsu domains add` / `hapsu cf-access enable`). */
  readonly retryCommand: {
    domains(config: CustomDomainConfig): string;
    access(config: AccessConfig): string;
  };
}

export interface PostDeployFailure {
  readonly stepId: string;
  readonly stepLabel: string;
  readonly error: string;
  readonly retryCommand: string;
  readonly tornDown: boolean;
  readonly failExit: boolean;
}

/** Replaces an existing `StepRecord` with the same `id` on retry, or appends if new (P1-12). */
export function upsertStepRecord(records: StepRecord[], rec: StepRecord): void {
  const idx = records.findIndex((r) => r.id === rec.id);
  if (idx >= 0) records[idx] = rec;
  else records.push(rec);
}

export function formatDomainLines(outcomes: readonly DomainOutcome[]): string {
  return outcomes
    .map(
      (d) =>
        `  ${d.app.padEnd(8)} https://${d.hostname}${d.workers_dev_disabled ? " (workers.dev disabled)" : ""}`,
    )
    .join("\n");
}

export function formatAccessBlock(access: AccessOutcome): string {
  const hasServiceTokens = access.policies.some((p) => /service\s*token/i.test(p));
  const scopeNote = hasServiceTokens
    ? "  Note        Service Token policy accepts any valid Service Token in this Zero Trust account; narrow to specific tokens in Zero Trust if needed.\n"
    : "";
  return (
    "Cloudflare Access:\n" +
    `  Domain      https://${access.domain}\n` +
    `  App         ${access.name} (${access.status})\n` +
    `  ACCESS_AUD  ${access.aud}${access.aud_set ? " (set on MCP Worker)" : " (not set)"}\n` +
    `  Policies    ${access.policies.join(", ") || "(unchanged)"}\n` +
    `  Service Tokens  ${ACCESS_SERVICE_TOKENS_URL}\n` +
    scopeNote +
    "\n"
  );
}

/**
 * Resolves the effective ingest and MCP URLs from a snapshot using the shared `workerIngressUrl`
 * logic (preferring newly attached Custom Domains, then existing Custom Domains, then `workers.dev`
 * only when enabled).
 */
export async function resolveEffectiveUrls(
  api: CloudflareApi,
  snapshot: Snapshot,
  names: InstanceNames,
  preferred?: { readonly ingest?: string; readonly mcp?: string },
): Promise<{ readonly ingest: string | null; readonly mcp: string | null }> {
  const [ingestDev, mcpDev] = await Promise.all([
    snapshot.workers.ingest
      ? api.workerSubdomainEnabled(names.worker.ingest).catch(() => null)
      : Promise.resolve(null),
    snapshot.workers.mcp
      ? api.workerSubdomainEnabled(names.worker.mcp).catch(() => null)
      : Promise.resolve(null),
  ]);
  const ingest = workerIngressUrl(snapshot, names.worker.ingest, ingestDev, preferred?.ingest);
  const mcpBase = workerIngressUrl(snapshot, names.worker.mcp, mcpDev, preferred?.mcp);
  return {
    ingest,
    mcp: mcpBase ? `${mcpBase}/mcp` : null,
  };
}

export interface PostDeployState {
  snapshot: Snapshot;
  urls: { readonly ingest: string | null; readonly mcp: string | null };
  records: StepRecord[];
  customDomains: DomainOutcome[];
  access?: AccessOutcome;
  /** Tracks whether interactive Custom Domain setup kept workers.dev enabled (blocks Access). */
  keptWorkersDev?: boolean;
  failure?: PostDeployFailure;
}

export interface PostDeployStep {
  readonly id: string;
  run(
    ctx: EdgeStepContext,
    state: PostDeployState,
    baseKind: "applied" | "complete",
  ): Promise<void>;
}

export const customDomainsPostDeployStep: PostDeployStep = {
  id: "custom_domains",
  async run(ctx, state, baseKind) {
    const { o, session, rawIo, reporter, elapsed, setActiveSpin } = ctx;
    const d = deps(rawIo);
    const explicitMode = ctx.plannedDomains.length > 0;
    let targets: readonly PlannedDomainTarget[];
    let disableWorkersDev: boolean;

    if (explicitMode) {
      targets = ctx.plannedDomains;
      disableWorkersDev = o.domains?.keepWorkersDev !== true;
    } else if (o.ui) {
      try {
        const choice = await promptCustomDomains({
          ...(baseKind === "complete" ? { alreadyComplete: true } : {}),
          api: session.api,
          session,
          openBrowser: d.openBrowser,
          env: rawIo.env,
          onInterrupt: ctx.onInterrupt,
          ui: o.ui,
          names: o.names,
          snapshot: state.snapshot,
          ...(o.domains?.keepWorkersDev ? { keepWorkersDev: true } : {}),
          onSpinner: setActiveSpin,
        });
        targets = choice.targets;
        disableWorkersDev = choice.disableWorkersDev;
      } catch (err) {
        if (err instanceof CancelledError) {
          o.ui.info("Custom Domain setup skipped — your instance is still ready.");
          return;
        }
        throw err;
      }
    } else {
      return;
    }

    if (targets.length === 0) return;

    const chosenIngest = targets.find((t) => t.app === "ingest")?.hostname;
    const chosenMcp = targets.find((t) => t.app === "mcp")?.hostname;
    const chosenConfig: CustomDomainConfig = {
      ...(chosenIngest ? { ingest: chosenIngest } : {}),
      ...(chosenMcp ? { mcp: chosenMcp } : {}),
      ...(!disableWorkersDev ? { keepWorkersDev: true } : {}),
    };
    const retryCommand = ctx.retryCommand.domains(chosenConfig);
    // After a partial failure the retry names only the hosts that did not verify.
    const retryFor = (left: readonly PlannedDomainTarget[]): string => {
      const ingest = left.find((t) => t.app === "ingest")?.hostname;
      const mcp = left.find((t) => t.app === "mcp")?.hostname;
      if (!ingest && !mcp) return retryCommand;
      return ctx.retryCommand.domains({
        ...(ingest ? { ingest } : {}),
        ...(mcp ? { mcp } : {}),
        ...(!disableWorkersDev ? { keepWorkersDev: true } : {}),
      });
    };
    let remainingTargets = targets;

    for (;;) {
      try {
        const applied = await applyCustomDomains({
          api: session.api,
          io: session.progressIo,
          names: o.names,
          snapshot: state.snapshot,
          targets: remainingTargets,
          disableWorkersDev,
          verifyTimeoutSeconds: o.verifyTimeoutSeconds,
          reporter,
          elapsed,
          onSpinner: setActiveSpin,
        });
        state.snapshot = applied.snapshot;
        state.customDomains.push(...applied.outcomes);
        for (const rec of applied.records) upsertStepRecord(state.records, rec);
        if (!disableWorkersDev) state.keptWorkersDev = true;
        state.urls = await resolveEffectiveUrls(session.api, applied.snapshot, o.names, {
          ...(chosenConfig.ingest ? { ingest: chosenConfig.ingest } : {}),
          ...(chosenConfig.mcp ? { mcp: chosenConfig.mcp } : {}),
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof DomainApplyError) {
          state.snapshot = err.snapshot;
          state.customDomains.push(...err.outcomes);
          for (const rec of err.records) upsertStepRecord(state.records, rec);
        }
        const verifiedHosts = new Set(state.customDomains.map((x) => x.hostname));
        remainingTargets = targets.filter((t) => !verifiedHosts.has(t.hostname));

        // In guided interactive mode (without explicit flags), offer inline recovery for DNS
        // conflicts (409 / 100117) or TLS/DNS propagation timeouts without losing the session.
        if (o.ui && !explicitMode && !o.nonInteractive && !o.json && remainingTargets.length > 0) {
          const isDnsConflict = /100117|conflicting DNS record/i.test(message);
          const failedTarget = remainingTargets[0];
          const dnsLinks =
            isDnsConflict && failedTarget?.zone?.name
              ? dnsRecordsLinks(failedTarget.zone.name, session.accountId)
              : undefined;
          if (dnsLinks) o.ui.link(dnsLinks.displayUrl);
          try {
            const act = await o.ui.select<"browser" | "retry" | "skip">({
              message: isDnsConflict
                ? `DNS record conflict on "${failedTarget?.hostname ?? ""}" — how would you like to proceed?`
                : "Custom Domain step did not complete — retry now or skip?",
              initialValue: "skip",
              options: [
                ...(dnsLinks
                  ? [
                      {
                        value: "browser" as const,
                        label: isSshSession(rawIo.env)
                          ? "I removed the conflicting DNS record — retry now"
                          : "Open Cloudflare DNS Records to remove the conflict, then retry",
                      },
                    ]
                  : []),
                { value: "retry", label: "Retry Custom Domain setup now" },
                {
                  value: "skip",
                  label: "Skip remaining Custom Domain setup (instance stays live)",
                },
              ],
            });
            if (act === "browser" && dnsLinks) {
              if (!isSshSession(rawIo.env)) {
                await launchDashboardUrl({
                  ui: o.ui,
                  openBrowser: d.openBrowser,
                  displayUrl: dnsLinks.displayUrl,
                  browserUrl: dnsLinks.browserUrl,
                  linkShown: true,
                  ...(session.accountName ? { accountName: session.accountName } : {}),
                });
              }
              const ready = await o.ui.confirm({
                message: "Ready to retry attaching the Custom Domain?",
                initialValue: true,
              });
              if (ready) continue;
            } else if (act === "retry") {
              continue;
            }
          } catch (promptErr) {
            if (!(promptErr instanceof CancelledError)) throw promptErr;
          }
        }

        const partialIngest = state.customDomains.find((x) => x.app === "ingest")?.hostname;
        const partialMcp = state.customDomains.find((x) => x.app === "mcp")?.hostname;
        // Do not prefer an attached-but-unverified Custom Domain over a still-live workers.dev URL
        // in failure summaries/snippets (P2-B).
        const failedHosts = new Set(
          targets.map((t) => t.hostname).filter((h) => !verifiedHosts.has(h)),
        );
        const urlSnapshot: Snapshot =
          failedHosts.size > 0
            ? {
                ...state.snapshot,
                domains: state.snapshot.domains.filter((x) => !failedHosts.has(x.hostname)),
              }
            : state.snapshot;
        state.urls = await resolveEffectiveUrls(session.api, urlSnapshot, o.names, {
          ...(partialIngest ? { ingest: partialIngest } : {}),
          ...(partialMcp ? { mcp: partialMcp } : {}),
        });
        state.failure = {
          stepId: "custom_domains",
          stepLabel: "Custom Domain setup",
          error: message,
          retryCommand: retryFor(remainingTargets),
          tornDown: false,
          // Exit 1 when explicit flags failed or when running against an already-complete instance;
          // on a fresh interactive deploy where core deploy succeeded, keep exit 0 after warning.
          failExit: explicitMode || baseKind === "complete",
        };
        return;
      }
    }
  },
};

export const cloudflareAccessPostDeployStep: PostDeployStep = {
  id: "cloudflare_access",
  async run(ctx, state, baseKind) {
    const { o, session, rawIo, reporter, elapsed, setActiveSpin } = ctx;
    const d = deps(rawIo);
    const explicitMode = ctx.plannedAccess !== undefined;
    let planned: PlannedAccessConfig | null;

    if (explicitMode) {
      planned = ctx.plannedAccess ?? null;
    } else if (o.ui) {
      try {
        planned = await promptAccess({
          api: session.api,
          session,
          openBrowser: d.openBrowser,
          env: rawIo.env,
          onInterrupt: ctx.onInterrupt,
          ui: o.ui,
          names: o.names,
          snapshot: state.snapshot,
          ...(o.domains?.keepWorkersDev || state.keptWorkersDev ? { keepWorkersDev: true } : {}),
          onSpinner: setActiveSpin,
        });
      } catch (err) {
        if (err instanceof CancelledError) {
          o.ui.info("Cloudflare Access setup skipped — your instance is still ready.");
          return;
        }
        throw err;
      }
    } else {
      return;
    }

    if (!planned) return;

    const chosenAccess: AccessConfig = { enabled: true, allowRules: planned.allowRules };
    const existingAppAccess: AccessConfig = { enabled: true, allowRules: [] };
    if (planned.existingApp) {
      ctx.setResumeCmd(ctx.retryCommand.access(existingAppAccess));
    }

    for (;;) {
      try {
        const applied = await applyAccess({
          api: session.api,
          io: session.progressIo,
          names: o.names,
          snapshot: state.snapshot,
          planned,
          verifyTimeoutSeconds: o.verifyTimeoutSeconds,
          reporter,
          elapsed,
          onSpinner: setActiveSpin,
          onAppReady: () => ctx.setResumeCmd(ctx.retryCommand.access(existingAppAccess)),
        });
        state.snapshot = applied.snapshot;
        state.access = applied.outcome;
        for (const rec of applied.records) upsertStepRecord(state.records, rec);
        if (state.urls.ingest === null && state.urls.mcp === null) {
          state.urls = await resolveEffectiveUrls(session.api, applied.snapshot, o.names, {
            mcp: applied.outcome.domain,
          });
        }
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        let appRemains = Boolean(planned.existingApp);
        if (err instanceof AccessApplyError) {
          state.snapshot = err.snapshot;
          if (err.outcome) {
            state.access = err.outcome;
            appRemains = true;
            planned = {
              domain: planned.domain,
              allowRules: [],
              existingApp: {
                id: err.outcome.app_id,
                name: err.outcome.name,
                domain: err.outcome.domain,
                aud: err.outcome.aud,
                type: "self_hosted",
                policies: err.outcome.policies,
                selfHostedDomains: [],
              },
            };
          }
          for (const rec of err.records) upsertStepRecord(state.records, rec);
        }

        // In guided interactive mode (without explicit flags), offer inline recovery for write 403
        // (read-only Access token or Workers Scripts Edit on ACCESS_AUD) or verify timeouts.
        if (o.ui && !explicitMode && !o.nonInteractive && !o.json) {
          const isPerm403 =
            (err instanceof ApiError && err.status === 403) ||
            /->\s*403\b|\bHTTP\s*403\b|permission denied|Authentication error/i.test(message);
          const missingPermName = appRemains
            ? "Workers Scripts Edit"
            : "Access: Apps and Policies Edit";
          const editLinks = isPerm403
            ? tokenEditLinks(session.deployTokenScope, session.accountId)
            : undefined;
          if (editLinks) o.ui.link(editLinks.displayUrl);
          try {
            const act = await o.ui.select<"browser" | "retry" | "skip">({
              message: isPerm403
                ? `Deploy token lacks ${missingPermName} — edit permissions & retry?`
                : "Cloudflare Access setup did not complete — retry now or skip?",
              initialValue: "skip",
              options: [
                ...(editLinks
                  ? [
                      {
                        value: "browser" as const,
                        label: isSshSession(rawIo.env)
                          ? `I added ${missingPermName} — retry now`
                          : `Open API Tokens to grant ${missingPermName}, then retry`,
                        hint: "Edit keeps the same token value",
                      },
                    ]
                  : []),
                { value: "retry", label: "Retry Cloudflare Access setup now" },
                { value: "skip", label: "Skip Cloudflare Access for now (instance stays live)" },
              ],
            });
            if (act === "browser" && editLinks) {
              if (!isSshSession(rawIo.env)) {
                await launchDashboardUrl({
                  ui: o.ui,
                  openBrowser: d.openBrowser,
                  displayUrl: editLinks.displayUrl,
                  browserUrl: editLinks.browserUrl,
                  linkShown: true,
                  ...(session.accountName ? { accountName: session.accountName } : {}),
                });
              }
              const ready = await o.ui.confirm({
                message: "Ready to retry Cloudflare Access setup?",
                initialValue: true,
              });
              if (ready) continue;
            } else if (act === "retry") {
              continue;
            }
          } catch (promptErr) {
            if (!(promptErr instanceof CancelledError)) throw promptErr;
          }
        }

        if (state.urls.ingest === null && state.urls.mcp === null) {
          state.urls = await resolveEffectiveUrls(session.api, state.snapshot, o.names);
        }
        // Once the Access app exists on Cloudflare, retry with `--access` (not `--access-allow`)
        // so preflight does not reject the retry command for trying to overwrite policies (P2-N1).
        const retryCommand = ctx.retryCommand.access(appRemains ? existingAppAccess : chosenAccess);
        state.failure = {
          stepId: "cloudflare_access",
          stepLabel: "Cloudflare Access setup",
          error: message,
          retryCommand,
          tornDown: false,
          failExit: explicitMode || baseKind === "complete",
        };
        return;
      }
    }
  },
};
