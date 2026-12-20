import { importSourceOfRun } from "../import/workflow.ts";
import { EXIT_FAILED, EXIT_OK, type Io, redacting } from "../io.ts";
import { ApiError, CloudflareApi, isWorkflowNonTerminal } from "./api.ts";
import type { AuthSourceKind } from "./auth-resolver.ts";
import { deps, type Tokens } from "./context.ts";
import { deployWorker, existingStreamIds, poll, verifyHealth } from "./deploy.ts";
import {
  discover,
  isMcpAccessProtected,
  missingSecrets,
  type Snapshot,
  workerIngressUrl,
} from "./instance.ts";
import { WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import { APPS, type App, type InstanceNames, TABLES } from "./naming.ts";
import { type DeploySource, RELEASE_VERSION_VAR, workerConfig } from "./source.ts";
import { requireMatchingStreamSchemas } from "./stream-schema.ts";
import { WRITE_KEYS_BINDING, writeKeysProblem } from "./write-keys.ts";

interface UpgradeOptions {
  names: InstanceNames;
  tokens: Tokens;
  accountId: string;
  source: DeploySource;
  only?: App;
  dryRun: boolean;
  json: boolean;
  skipVerify: boolean;
  verifyTimeoutSeconds: number;
  authSource?: AuthSourceKind;
}

function requireExisting(snapshot: Snapshot, names: InstanceNames, apps: readonly App[]) {
  const missing: string[] = [];
  if (!snapshot.bucket) missing.push(`bucket ${names.bucket}`);
  if (snapshot.catalog?.status !== "active") missing.push("active Basin Catalog");
  for (const table of TABLES) {
    if (!snapshot.streams[table]?.id) missing.push(`stream ${names.stream[table]}`);
    if (!snapshot.sinks[table]) missing.push(`sink ${names.sink[table]}`);
    if (!snapshot.pipelines[table]) missing.push(`pipeline ${names.pipeline[table]}`);
  }
  for (const app of apps) {
    if (!snapshot.workers[app]) missing.push(`Worker ${names.worker[app]}`);
    else {
      for (const key of missingSecrets(snapshot, app)) missing.push(`${app} secret ${key}`);
      const problem = app === "ingest" ? writeKeysProblem(snapshot.writeKeys) : null;
      if (problem === "missing") missing.push(`ingest variable ${WRITE_KEYS_BINDING}`);
      else if (problem) missing.push(`a valid ingest ${WRITE_KEYS_BINDING} (${problem})`);
    }
  }
  if (missing.length)
    throw new Error(
      `Missing ${missing.join(", ")}. Check the account and instance name, then inspect the instance with hapsu status --name ${names.instance}.`,
    );
  const markerErrors: string[] = [];
  for (const app of apps) {
    const state = snapshot.workers[app];
    if (!state) continue;
    const problem = workerMarkerProblem(names.worker[app], state, names.instance);
    if (problem) markerErrors.push(problem);
  }
  if (markerErrors.length) {
    throw new Error(
      `Refusing to upgrade ${names.instance}: ${markerErrors.join("; ")}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
    );
  }
}

export async function runUpgrade(o: UpgradeOptions, rawIo: Io): Promise<number> {
  const io = redacting(rawIo, {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, io.fetch, {
    sleep: io.sleep,
    now: () => io.now().getTime(),
  });
  const apps = o.only ? [o.only] : APPS;
  const deployed: App[] = [];
  const verified: App[] = [];
  const healthSkipped: App[] = [];
  const accessEdgeOnly: App[] = [];
  const workersDevByApp: Partial<Record<App, boolean>> = {};
  const report = {
    instance: o.names.instance,
    ...(o.authSource ? { auth_source: o.authSource } : {}),
    source: o.source.kind,
    dry_run: o.dryRun,
    workers: apps,
    workers_dev: workersDevByApp,
    deployed,
    verified,
    health_skipped: healthSkipped,
  };
  let current: App | undefined;
  try {
    const snapshot = await discover(api, o.names);
    requireExisting(snapshot, o.names, apps);
    const streamIds = existingStreamIds(snapshot, o.names);
    await requireMatchingStreamSchemas(api, o.source, streamIds);
    // Preserve ingest/mcp's remote workers.dev setting (fail-closed if unreadable): Wrangler
    // POSTs /subdomain on every deploy with `config.workers_dev ?? (routes.length === 0)`, which
    // would otherwise re-enable workers.dev on a Worker locked behind a Custom Domain / Access.
    // jobs is always private (brief 6.7), so workers_dev stays unconditionally false.
    const plan = await Promise.all(
      apps.map(async (app) => {
        const config = workerConfig(app, o.source, o.names, { streamIds });
        // --keep-vars retains unspecified remote vars. Send the Worker ownership marker, the new
        // release version, and only those release vars the deployed Worker has under no name
        // (binding or Secret), so an upgrade never overwrites an operator's budgets, namespace,
        // or Access configuration, but a var added after the instance was created reaches it
        // (HAPSU_IMPORT_SOURCES on a 0.1.0-rc.1 jobs Worker, #372).
        const vars = config.vars as Record<string, unknown>;
        const bindingNames = snapshot.workers[app]?.bindingNames;
        // requireExisting already refused unreadable settings; never treat them as empty.
        if (!bindingNames) throw new Error(`could not read ${o.names.worker[app]} settings`);
        const present = new Set(bindingNames);
        config.vars = Object.fromEntries(
          Object.entries(vars).filter(
            ([key]) =>
              key === WORKER_MARKER_VAR || key === RELEASE_VERSION_VAR || !present.has(key),
          ),
        );
        // With /secrets unreadable a name may be a Secret that /settings omits: add nothing then.
        const added = Object.keys(config.vars as object).filter(
          (key) => key !== WORKER_MARKER_VAR && key !== RELEASE_VERSION_VAR,
        );
        if (added.length && snapshot.workers[app]?.secretsUnreadable)
          throw new Error(
            `Missing a readable ${o.names.worker[app]} secret list, needed before adding ${added.join(", ")}. Check the deploy token, then inspect the instance with hapsu status --name ${o.names.instance}.`,
          );
        const workersDev =
          app === "jobs" ? false : await api.workerSubdomainEnabled(o.names.worker[app]);
        config.workers_dev = workersDev;
        workersDevByApp[app] = workersDev;
        return { app, config, workersDev };
      }),
    );
    if (
      !o.skipVerify &&
      !snapshot.subdomain &&
      plan.some((p) => p.app !== "jobs" && p.workersDev)
    ) {
      throw new Error(
        "Health verification needs a workers.dev subdomain. For private ingress use --skip-verify.",
      );
    }
    // Refuse upgrading jobs while any import Workflow is non-terminal (including dry-run,
    // since the check is read-only and avoids misleading "Would deploy" output).
    if (apps.includes("jobs") && snapshot.existingWorkflows.includes(o.names.importWorkflow)) {
      let instances: Awaited<ReturnType<CloudflareApi["listWorkflowInstances"]>>;
      try {
        instances = await api.listWorkflowInstances(o.names.importWorkflow);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          instances = [];
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `could not check for an active PostHog import or Mixpanel import: ${msg}`,
          );
        }
      }
      const active = instances.find((inst) => isWorkflowNonTerminal(inst.status));
      if (active) {
        // The list has no params. Without them the run ID still names the source.
        const run = await api
          .getWorkflowInstance(o.names.importWorkflow, active.id)
          .catch(() => active);
        const source = importSourceOfRun({ ...run, id: active.id });
        throw new Error(
          `cannot upgrade ${o.names.worker.jobs} while ${source === "mixpanel" ? "Mixpanel" : "PostHog"} import Workflow "${active.id}" is ${active.status}; ` +
            `wait for it to finish (\`npx @hapsu/cli import ${source} --name ${o.names.instance} --attach\`) ` +
            `or cancel it first (\`npx @hapsu/cli import ${source} --name ${o.names.instance} --cancel\`).`,
        );
      }
    }
    if (!o.dryRun) {
      const d = deps(io);
      if (apps.includes("jobs") && o.source.needsDocker && !(await d.dockerAvailable()))
        throw new Error("Start Docker to build the checkout's jobs image or use packaged Workers.");
      const wrangler = d.wrangler(o.source.wranglerCommand, {
        token: o.tokens.deploy,
        accountId: o.accountId,
      });
      for (const { app, config, workersDev } of plan) {
        current = app;
        io.stderr(`Deploying ${o.names.worker[app]}\n`);
        // --keep-vars: the config names only the marker, the version and the vars the Worker
        // lacks, so every existing var (budgets, ACCESS_AUD, the ingest write keys) stays as it is.
        await deployWorker(wrangler, o.source, app, config, io, undefined, { keepVars: true });
        deployed.push(app);
        if (o.skipVerify) continue;
        await poll(io, o.verifyTimeoutSeconds, async () => {
          const active = await api.hasActiveDeployment(o.names.worker[app]);
          return active
            ? { ok: true, value: true }
            : { ok: false, why: `${app}: no active Worker deployment` };
        });
        const url =
          app === "jobs" ? null : workerIngressUrl(snapshot, o.names.worker[app], workersDev);
        if (app !== "jobs" && url) {
          const accessProtected =
            app === "mcp" && isMcpAccessProtected(snapshot) && !url.endsWith(".workers.dev");
          await verifyHealth(io, app, url, o.verifyTimeoutSeconds, { accessProtected });
          if (accessProtected) accessEdgeOnly.push(app);
        } else {
          healthSkipped.push(app);
        }
        verified.push(app);
      }
    }
    const verifiedLine = verified.length
      ? `Verified: ${verified
          .map((app) => {
            if (accessEdgeOnly.includes(app)) {
              return `${app} (Access-protected: edge challenge only)`;
            }
            if (!healthSkipped.includes(app)) return app;
            return app === "jobs"
              ? `${app} (private)`
              : `${app} (workers.dev off: /healthz skipped)`;
          })
          .join(", ")}\n`
      : "";
    io.stdout(
      o.json
        ? `${JSON.stringify({ ...report, ok: true })}\n`
        : `${o.dryRun ? "Would deploy" : "Deployed"} ${apps.map((app) => o.names.worker[app]).join(", ")} from ${o.source.description}. Existing secrets, vars and workers.dev settings are preserved.\n${verifiedLine}`,
    );
    return EXIT_OK;
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    const error = current
      ? `${current}: ${cause}. Inspect with hapsu status and retry hapsu upgrade --name ${o.names.instance}${o.only ? ` --only ${o.only}` : ""}.`
      : cause;
    if (o.json) io.stdout(`${JSON.stringify({ ...report, ok: false, error })}\n`);
    io.stderr(`Upgrade failed: ${error}\n`);
    return EXIT_FAILED;
  }
}
