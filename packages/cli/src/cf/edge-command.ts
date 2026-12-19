/**
 * `hapsu domains add` and `hapsu cf-access enable`: the two optional steps of `hapsu init`
 * (Custom Domains, Cloudflare Access) on a finished instance. Both run init's own step code
 * (edge-steps.ts) after a guard, a read-only discovery and the step's preflight; nothing here
 * creates other resources or deletes anything.
 *
 * Only the deploy token is needed: without a data token the bucket marker is not read, so
 * `isComplete` relies on the Worker markers, as `hapsu status` and `hapsu keys` do.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import {
  type AccessAllowRule,
  accessCommandFlags,
  formatAccessAllowFlag,
  type PlannedAccessConfig,
  preflightAccess,
} from "./access.ts";
import { ApiError } from "./api.ts";
import { recordInstanceInLocalConfig } from "./auth-resolver.ts";
import type { TokenScope } from "./blockers.ts";
import { deps, type Tokens } from "./context.ts";
import {
  type CustomDomainConfig,
  type PlannedDomainTarget,
  preflightCustomDomains,
  targetsFromConfig,
} from "./domains.ts";
import {
  cloudflareAccessPostDeployStep,
  customDomainsPostDeployStep,
  type EdgeStepContext,
  formatAccessBlock,
  formatDomainLines,
  type PostDeployState,
} from "./edge-steps.ts";
import { createPlainReporter, createUiReporter } from "./init.ts";
import { ACCESS_ENABLE, buildAccessEnableCommand, buildDomainsAddCommand } from "./init-args.ts";
import { discover, isComplete, workerDomains } from "./instance.ts";
import { workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import { InitSession } from "./session.ts";
import { CancelledError } from "./ui.ts";
import type { WranglerRunner } from "./wrangler.ts";

export interface EdgeCommandOptions {
  readonly kind: "domains" | "access";
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly accountName?: string;
  readonly deployTokenScope?: TokenScope;
  /** domains add: `--ingest`, `--mcp`, `--keep-workers-dev`. */
  readonly domains?: CustomDomainConfig;
  /** cf-access enable: `--allow`; empty is Service-Token-only. */
  readonly allowRules?: readonly AccessAllowRule[];
  /** cf-access enable: `--allow` was given (a TTY then skips the question). */
  readonly allowGiven?: boolean;
  readonly verifyTimeoutSeconds: number;
  readonly json: boolean;
  readonly nonInteractive: boolean;
}

/** These commands never deploy a Worker. */
const NO_WRANGLER: WranglerRunner = {
  display: "wrangler",
  run: () => Promise.reject(new Error("internal: wrangler is not used here")),
};

export async function runEdgeCommand(o: EdgeCommandOptions, rawIo: Io): Promise<number> {
  const { names } = o;
  const instance = names.instance;
  const command = o.kind === "domains" ? "hapsu domains add" : ACCESS_ENABLE;
  const secrets = {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  };
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const session = new InitSession({
    accountId: o.accountId,
    ...(o.accountName ? { accountName: o.accountName } : {}),
    tokens: o.tokens,
    ...(o.deployTokenScope ? { deployTokenScope: o.deployTokenScope } : {}),
    rawIo,
    progressRedactor: new Redactor(secrets),
    outRedactor: new Redactor(secrets),
    retry,
    wranglerFactory: () => NO_WRANGLER,
  });
  const io = session.progressIo;
  const out = session.outIo;
  const ui =
    !o.json && !o.nonInteractive
      ? deps(rawIo).ui(io, { scrub: (t) => session.progressRedactor.scrub(t) })
      : undefined;
  const t0 = rawIo.now().getTime();
  const elapsed = () => rawIo.now().getTime() - t0;
  const domainsRetry = (config: CustomDomainConfig): string =>
    buildDomainsAddCommand({
      instanceName: instance,
      ...(config.ingest ? { ingest: config.ingest } : {}),
      ...(config.mcp ? { mcp: config.mcp } : {}),
      ...(config.keepWorkersDev ? { keepWorkersDev: true } : {}),
      verifyTimeoutSeconds: o.verifyTimeoutSeconds,
    });
  const accessRetry = (config: { enabled: boolean; allowRules: readonly AccessAllowRule[] }) => {
    const allow = accessCommandFlags(config).accessAllow;
    return buildAccessEnableCommand({
      instanceName: instance,
      ...(allow ? { allow } : {}),
      verifyTimeoutSeconds: o.verifyTimeoutSeconds,
    });
  };

  /** Every failure: one JSON object {ok:false, instance, error, retry_command?, …known outcome}. */
  const failJson = (error: string, extra: Record<string, unknown> = {}): void => {
    out.stdout(`${JSON.stringify({ ok: false, instance, error, ...extra }, null, 2)}\n`);
  };
  const refuse = (message: string): number => {
    const error = session.progressRedactor.scrub(message);
    if (o.json) failJson(error);
    else if (ui) ui.cancel(error);
    else io.stderr(`error: ${error}\n`);
    return EXIT_FAILED;
  };

  try {
    const snapshot = await discover(session.api, names);
    for (const app of ["ingest", "mcp"] as const) {
      const state = snapshot.workers[app];
      const problem = state && workerMarkerProblem(names.worker[app], state, instance);
      if (problem) {
        return refuse(
          `refusing to change ${names.worker[app]}: ${problem}. A Worker without a matching marker is never changed; check it in the Cloudflare dashboard.`,
        );
      }
    }
    if (!isComplete(snapshot, instance)) {
      return refuse(
        `${instance} is not complete: finish it first with hapsu init --name ${instance} (it resumes where setup stopped).`,
      );
    }

    // Read-only preflight of what the flags ask for; a TTY without them asks init's questions.
    // The lines below are the confirmation in a terminal: exactly what will change.
    let plannedDomains: readonly PlannedDomainTarget[] = [];
    let plannedAccess: PlannedAccessConfig | undefined;
    let planLines: string[] = [];
    if (o.kind === "domains") {
      const targets = targetsFromConfig(o.domains, ["ingest", "mcp"]);
      // Init attaches without the zone check; this command writes only to verified zones,
      // so it refuses without Zone Read before any question, flags or not.
      const noZoneRead =
        "cannot check that the hostnames are in this account's active zones: the deploy token lacks Zone > Zone > Read (GET /zones answered 403). Grant it on the deploy token and run again.";
      if (targets.length === 0) {
        try {
          await session.api.listActiveZones();
        } catch (err) {
          if (err instanceof ApiError && err.status === 403) return refuse(noZoneRead);
          return refuse(err instanceof Error ? err.message : String(err));
        }
      }
      if (targets.length > 0) {
        try {
          const checked = await preflightCustomDomains({ api: session.api, names, targets });
          if (checked.zonesUnavailable) return refuse(noZoneRead);
          plannedDomains = checked.targets;
        } catch (err) {
          return refuse(err instanceof Error ? err.message : String(err));
        }
        const keep = o.domains?.keepWorkersDev === true;
        planLines = [
          ...plannedDomains.map(
            (t) =>
              `  ${t.app.padEnd(8)} https://${t.hostname} on ${names.worker[t.app]}${t.alreadyAttached ? " (already attached)" : ""}`,
          ),
          keep
            ? "  The workers.dev setting of each Worker is left unchanged (--keep-workers-dev)."
            : "  workers.dev is turned off on each Worker whose Custom Domain answers /healthz: clients that still use the workers.dev URL stop working.",
        ];
      }
    } else {
      const mcpDomain = workerDomains(snapshot, names.worker.mcp)[0]?.hostname;
      if (!mcpDomain) {
        return refuse(
          `Cloudflare Access needs a Custom Domain on ${names.worker.mcp}: run hapsu domains add --name ${instance} --mcp <host> first.`,
        );
      }
      if (!ui || o.allowGiven) {
        try {
          plannedAccess = await preflightAccess({
            api: session.api,
            names,
            snapshot,
            config: { enabled: true, allowRules: o.allowRules ?? [] },
          });
        } catch (err) {
          return refuse(err instanceof Error ? err.message : String(err));
        }
        const rules = formatAccessAllowFlag(plannedAccess.allowRules);
        planLines = [
          plannedAccess.existingApp
            ? `  Access app ${plannedAccess.existingApp.name} on https://${plannedAccess.domain} exists; its policies are kept.`
            : `  Access app ${names.worker.mcp} on https://${plannedAccess.domain} is created with policies: ${rules ? `Allow team (${rules}), ` : ""}Allow Service Tokens.`,
          `  ACCESS_AUD is set on ${names.worker.mcp} and its workers.dev URL is turned off: Bearer-only MCP clients then need Service Token headers.`,
        ];
      }
    }

    if (ui && planLines.length > 0) {
      ui.note(planLines.join("\n"), `${command} ${instance}`);
      if (!(await ui.confirm({ message: "Apply this change?", initialValue: false }))) {
        ui.cancel("Nothing changed.");
        return EXIT_OK;
      }
    }

    const ctx: EdgeStepContext = {
      o: {
        names,
        ...(ui ? { ui } : {}),
        verifyTimeoutSeconds: o.verifyTimeoutSeconds,
        nonInteractive: o.nonInteractive,
        json: o.json,
        ...(o.domains ? { domains: o.domains } : {}),
      },
      session,
      rawIo,
      reporter: ui ? createUiReporter(ui) : createPlainReporter(io, elapsed),
      elapsed,
      plannedDomains,
      ...(plannedAccess ? { plannedAccess } : {}),
      setActiveSpin: () => {},
      setResumeCmd: () => {},
      onInterrupt: () => {
        io.stderr("\nInterrupted.\n");
        process.exit(130);
      },
      retryCommand: { domains: domainsRetry, access: accessRetry },
    };
    const state: PostDeployState = {
      snapshot,
      urls: { ingest: null, mcp: null },
      records: [],
      customDomains: [],
    };
    const step =
      o.kind === "domains" ? customDomainsPostDeployStep : cloudflareAccessPostDeployStep;
    await step.run(ctx, state, "complete");
    // init's question skips Access quietly when it is blocked; this command exits 1 then, and 0
    // only when nothing was wanted (the read-only preflight passes).
    if (o.kind === "access" && !state.access && !state.failure) {
      try {
        await preflightAccess({
          api: session.api,
          names,
          snapshot: state.snapshot,
          config: { enabled: true, allowRules: [] },
        });
      } catch (err) {
        return refuse(err instanceof Error ? err.message : String(err));
      }
    }
    return render(state);
  } catch (err) {
    if (err instanceof CancelledError) {
      io.stderr("Cancelled.\n");
      return EXIT_FAILED;
    }
    return refuse(err instanceof Error ? err.message : String(err));
  }

  function render(state: PostDeployState): number {
    const fail = state.failure;
    const changed = o.kind === "domains" ? state.customDomains.length > 0 : Boolean(state.access);
    if (!fail && !changed) {
      if (ui) ui.outro("Nothing changed.");
      else io.stderr("Nothing changed.\n");
      return EXIT_OK;
    }
    if (!fail) {
      recordInstanceInLocalConfig(rawIo, {
        accountId: o.accountId,
        ...(o.accountName ? { accountName: o.accountName } : {}),
        tokenScope: session.deployTokenScope,
        instanceName: instance,
      });
    }
    if (o.json) {
      const outcome =
        o.kind === "domains"
          ? { custom_domains: state.customDomains }
          : state.access
            ? { access: state.access }
            : {};
      if (fail) {
        failJson(session.progressRedactor.scrub(fail.error), {
          retry_command: fail.retryCommand,
          ...outcome,
        });
        return EXIT_FAILED;
      }
      out.stdout(
        `${JSON.stringify({ ok: true, instance, ...outcome, urls: state.urls }, null, 2)}\n`,
      );
      return EXIT_OK;
    }
    const parts: string[] = [];
    if (state.customDomains.length > 0) {
      parts.push(`Custom Domains for ${instance}:\n${formatDomainLines(state.customDomains)}\n`);
    }
    if (state.access) parts.push(formatAccessBlock(state.access).trimEnd());
    const urlLines =
      (state.urls.ingest ? `  Ingest URL  ${state.urls.ingest}\n` : "") +
      (state.urls.mcp ? `  MCP URL     ${state.urls.mcp}\n` : "");
    if (parts.length > 0 || urlLines) {
      out.stdout(`\n${parts.join("\n")}\n${urlLines ? `\n${urlLines}` : ""}`);
    }
    if (fail) {
      if (ui) {
        ui.error(`${fail.stepLabel} failed: ${fail.error}`);
        ui.info(`Retry with: ${fail.retryCommand}`);
        ui.cancel(`${fail.stepLabel} did not complete. The instance stays live.`);
      } else {
        io.stderr(`error: ${fail.stepLabel} failed: ${fail.error}\n`);
        io.stderr(`Retry with: ${fail.retryCommand}\n`);
      }
      return EXIT_FAILED;
    }
    out.stdout(`\nSDK and MCP snippets with the new URLs: hapsu snippets --name ${instance}\n`);
    if (ui) ui.outro("Done.");
    return EXIT_OK;
  }
}
