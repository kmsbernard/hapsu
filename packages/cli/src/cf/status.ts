/** `hapsu status`: what exists of an instance, its URLs and whether its config is complete. */

import type { ImportSource } from "../import/scope.ts";
import { formatWorkflowProgress, importSourceOfRun } from "../import/workflow.ts";
import { EXIT_FAILED, EXIT_OK, type Io, redacting } from "../io.ts";
import { describeNetworkError, fetchWithRetry, type RetryDeps, redactSecrets } from "../net.ts";
import { table } from "../text.ts";
import { CloudflareApi, isWorkflowNonTerminal, type WorkflowInstanceSummary } from "./api.ts";
import type { AuthSourceKind } from "./auth-resolver.ts";
import { DATA_TOKEN_ENV, deps, envValue, type Tokens } from "./context.ts";
import { isAccessChallengeResponse } from "./deploy.ts";
import {
  discover,
  isComplete,
  isMcpAccessProtected,
  missingSecrets,
  QUOTA_CLASS,
  quotaNamespace,
  workerDomains,
  workerIngressUrl,
} from "./instance.ts";
import { BUCKET_MARKER_KEY, workerMarkerProblem } from "./marker.ts";
import { fetchPipelineDrops, formatPipelineDrops, pipelineDropsJson } from "./metrics.ts";
import { APPS, type InstanceNames, TABLES } from "./naming.ts";
import { webhookSourcesFromSecrets } from "./webhook.ts";
import { keysPerProject, parseWriteKeyMap, type WriteKeysState } from "./write-keys.ts";

/** The running CLI's own version, set at build time (build.mjs, vitest.config.ts). */
declare const HAPSU_VERSION: string;

/**
 * The write-key row of `hapsu status` (issue #320): a count per project, never a key, since
 * status output (and `--json`) often lands in CI logs. `hapsu keys list` shows the keys.
 */
export function writeKeysSummary(
  state: WriteKeysState,
  instance: string,
): { readonly text: string; readonly json: Record<string, unknown> } {
  switch (state.kind) {
    case "absent":
      return { text: "MISSING (ingest answers 503)", json: { location: "absent", count: 0 } };
    case "unreadable":
      return {
        text: "unknown (Worker settings not readable)",
        json: { location: "unreadable", count: null },
      };
    case "secret":
      return {
        text: `stored as a secret (not readable; run hapsu keys migrate --name ${instance})`,
        json: { location: "secret", count: null },
      };
    case "variable": {
      let projects: [string, number][];
      try {
        projects = keysPerProject(parseWriteKeyMap(state.text));
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        return {
          text: `INVALID: ${why} (ingest answers 503)`,
          json: { location: "variable", count: null, error: why },
        };
      }
      const count = projects.reduce((n, [, c]) => n + c, 0);
      return {
        text: `${count} key${count === 1 ? "" : "s"} (${projects.map(([p, c]) => `${p}: ${c}`).join(", ")})`,
        json: { location: "variable", count, projects: Object.fromEntries(projects) },
      };
    }
  }
}

async function health(
  io: Io,
  url: string | null,
  retry: RetryDeps,
  accessProtected = false,
): Promise<string> {
  if (!url) return "-";
  try {
    const { response: res } = await fetchWithRetry(
      (signal) => io.fetch(`${url}/healthz`, { signal, redirect: "manual" }),
      {
        idempotent: true,
        maxAttempts: 3,
        ...retry,
      },
    );
    await res.body?.cancel();
    if (accessProtected && isAccessChallengeResponse(res, undefined, new URL(url).host)) {
      return `HTTP ${res.status} (Access-protected)`;
    }
    return `HTTP ${res.status}`;
  } catch (err) {
    return describeNetworkError(err);
  }
}

export async function runStatus(
  o: {
    names: InstanceNames;
    tokens: Tokens;
    accountId: string;
    json: boolean;
    hours?: number;
    authSource?: AuthSourceKind;
  },
  rawIo: Io,
): Promise<number> {
  const io = redacting(rawIo, {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const d = deps(rawIo);
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const n = o.names;
  const hasDataToken = !o.tokens.single || Boolean(envValue(rawIo.env, [DATA_TOKEN_ENV]));
  const s = await discover(
    api,
    n,
    hasDataToken
      ? {
          bucketS3: {
            accountId: o.accountId,
            storageToken: o.tokens.data,
            fetch: rawIo.fetch,
            retry,
            ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
          },
        }
      : {},
  );
  // Issue #411: a pipeline whose sink token is dead goes `failed` while ingest keeps answering
  // 200, so its run state is read here; a read failure reports the state as unknown.
  const pipelineStatesPromise = Promise.all(
    TABLES.map(async (t) => {
      const p = s.pipelines[t];
      if (!p) return [t, null] as const;
      const state = await api.getPipelineStatus(p.id).catch(() => null);
      return [t, state ?? { status: null, failureReason: null }] as const;
    }),
  );
  const dropsPromise = fetchPipelineDrops({
    accountId: o.accountId,
    token: o.tokens.analytics,
    pipelines: s.pipelines,
    now: rawIo.now(),
    ...(o.hours !== undefined ? { hours: o.hours } : {}),
    fetchImpl: rawIo.fetch,
    retry,
  });
  const importStatusPromise = (async (): Promise<{
    readonly readable: boolean;
    readonly latestImport: WorkflowInstanceSummary | null;
    readonly latestAction: string | null;
    readonly latestSource: ImportSource;
    readonly activeProgress: string | null;
    readonly watermarkDay: string | null;
  }> => {
    if (!s.existingWorkflows.includes(n.importWorkflow)) {
      return {
        readable: true,
        latestImport: null,
        latestAction: null,
        latestSource: "posthog",
        activeProgress: null,
        watermarkDay: null,
      };
    }
    let instances: WorkflowInstanceSummary[];
    try {
      instances = await api.listWorkflowInstances(n.importWorkflow);
    } catch {
      return {
        readable: false,
        latestImport: null,
        latestAction: null,
        latestSource: "posthog",
        activeProgress: null,
        watermarkDay: null,
      };
    }
    const latestImport = instances[0] ?? null;
    let latestAction: string | null = null;
    let latestSource = importSourceOfRun(latestImport ?? {});
    let activeProgress: string | null = null;
    let watermarkDay: string | null = null;
    if (latestImport && isWorkflowNonTerminal(latestImport.status)) {
      const activeDetail = await api
        .getWorkflowInstance(n.importWorkflow, latestImport.id)
        .catch(() => null);
      if (activeDetail) {
        latestSource = importSourceOfRun({ ...activeDetail, id: latestImport.id });
        const action = activeDetail.params?.action;
        if (typeof action === "string") latestAction = action;
        try {
          const steps = Array.isArray(activeDetail.steps) ? activeDetail.steps : [];
          if (
            steps.length > 0 ||
            latestImport.status === "rollingBack" ||
            latestImport.status === "queued"
          ) {
            activeProgress = formatWorkflowProgress(activeDetail);
          }
        } catch {
          activeProgress = null;
        }
      }
    }
    // Walk up to 5 recent completed instances so a trailing --verify or errored run does not hide
    // the latest import watermark day.
    const candidates = instances.filter((inst) => !isWorkflowNonTerminal(inst.status)).slice(0, 5);
    for (let i = 0; i < candidates.length; i++) {
      const inst = candidates[i] as WorkflowInstanceSummary;
      const detail = await api.getWorkflowInstance(n.importWorkflow, inst.id).catch(() => null);
      if (detail && inst.id === latestImport?.id) {
        latestSource = importSourceOfRun({ ...detail, id: inst.id });
      }
      const out = detail?.output;
      if (out && typeof out === "object" && !Array.isArray(out)) {
        const rec = out as Record<string, unknown>;
        if (i === 0 && inst.id === latestImport?.id && typeof rec.action === "string") {
          latestAction = rec.action;
        }
        const wm = rec.watermark;
        if (
          wm &&
          typeof wm === "object" &&
          !Array.isArray(wm) &&
          typeof (wm as Record<string, unknown>).last_completed_day === "string"
        ) {
          watermarkDay = (wm as Record<string, unknown>).last_completed_day as string;
          break;
        }
      }
    }
    return {
      readable: true,
      latestImport,
      latestAction,
      latestSource,
      activeProgress,
      watermarkDay,
    };
  })();
  const yes = (b: boolean) => (b ? "yes" : "MISSING");
  const rows: string[][] = [["RESOURCE", "NAME", "STATE"]];
  const ownershipWarnings: string[] = [];
  let bucketMarkerStatus:
    | "missing_bucket"
    | "unverified"
    | "verified"
    | "mismatch"
    | "missing"
    | "invalid"
    | "unreadable";
  let bucketState: string;
  if (!s.bucket) {
    bucketMarkerStatus = "missing_bucket";
    bucketState = "MISSING";
  } else if (s.bucketMarker === undefined) {
    bucketMarkerStatus = "unverified";
    bucketState = "yes (marker unverified)";
  } else if (s.bucketMarker.kind === "valid") {
    if (s.bucketMarker.marker.instance === n.instance) {
      bucketMarkerStatus = "verified";
      bucketState = s.bucketMarker.marker.disposable
        ? "yes (marker verified, disposable)"
        : "yes (marker verified)";
    } else {
      bucketMarkerStatus = "mismatch";
      bucketState = `yes (OWNERSHIP MISMATCH: marker belongs to "${s.bucketMarker.marker.instance}")`;
      ownershipWarnings.push(
        `bucket ${n.bucket} carries ${BUCKET_MARKER_KEY} for "${s.bucketMarker.marker.instance}" (expected "${n.instance}")`,
      );
    }
  } else if (s.bucketMarker.kind === "absent") {
    bucketMarkerStatus = "missing";
    bucketState = s.bucketMarker.empty
      ? "yes (marker MISSING, empty bucket)"
      : "yes (marker MISSING, non-empty bucket)";
    ownershipWarnings.push(
      `bucket ${n.bucket} has no ${BUCKET_MARKER_KEY} ownership marker${s.bucketMarker.empty ? " (empty bucket)" : ""}`,
    );
  } else if (s.bucketMarker.kind === "invalid") {
    bucketMarkerStatus = "invalid";
    bucketState = "yes (marker INVALID)";
    ownershipWarnings.push(`bucket ${n.bucket}: ${s.bucketMarker.reason}`);
  } else {
    bucketMarkerStatus = "unreadable";
    bucketState = "yes (marker UNREADABLE)";
    ownershipWarnings.push(
      `bucket ${n.bucket} marker (${BUCKET_MARKER_KEY}) could not be read: ${s.bucketMarker.error}`,
    );
  }
  rows.push(["bucket", n.bucket, bucketState]);
  const catalogState = (() => {
    if (!s.catalog) return "MISSING";
    const targetNote =
      s.catalog.compactionTargetSizeMb === undefined
        ? ""
        : s.catalog.compactionTargetSizeMb === "128"
          ? " (128MB)"
          : ` (${s.catalog.compactionTargetSizeMb}MB, expected 128MB)`;
    const ageNote =
      s.catalog.maxSnapshotAge === undefined
        ? "?"
        : s.catalog.maxSnapshotAge === "1d"
          ? "1d"
          : `${s.catalog.maxSnapshotAge}, expected 1d`;
    const retainNote =
      s.catalog.minSnapshotsToKeep === undefined
        ? ""
        : s.catalog.minSnapshotsToKeep === 5
          ? ", retain 5"
          : `, retain ${s.catalog.minSnapshotsToKeep}, expected 5`;
    return `${s.catalog.status}, compaction ${s.catalog.compaction ?? "?"}${targetNote}, snapshot expiration ${s.catalog.snapshotExpiration ?? "?"} (${ageNote}${retainNote})`;
  })();
  rows.push(["catalog", n.bucket, catalogState]);
  const pipelineStates = new Map(await pipelineStatesPromise);
  const pipelineProblems: string[] = [];
  const knownSecrets = [
    o.tokens.deploy,
    o.tokens.data,
    o.tokens.sql,
    o.tokens.analytics,
    o.accountId,
  ];
  for (const t of TABLES) {
    rows.push(["stream", n.stream[t], yes(s.streams[t] !== undefined)]);
    rows.push(["sink", n.sink[t], yes(s.sinks[t] !== undefined)]);
    const ps = pipelineStates.get(t);
    const run = ps?.status?.toLowerCase();
    let pipelineState = yes(s.pipelines[t] !== undefined);
    if (ps && run === undefined) {
      pipelineState = "yes (status unknown: could not read it)";
      pipelineProblems.push(`pipeline ${n.pipeline[t]} status unknown`);
    } else if (ps && run === "failed") {
      // Cloudflare's text is shown as-is, so scrub secrets, flatten it to one line, then cap it.
      const reason =
        redactSecrets(ps.failureReason ?? "", knownSecrets)
          .replace(/\p{Cc}+/gu, " ")
          .trim()
          .slice(0, 512) || "no reason given";
      pipelineState = `yes (FAILED: ${reason})`;
      pipelineProblems.push(`pipeline ${n.pipeline[t]} failed: ${reason}`);
    } else if (ps && run !== "running") {
      pipelineState = `yes (${ps.status})`;
    }
    rows.push(["pipeline", n.pipeline[t], pipelineState]);
  }
  const workerSubdomains: Partial<Record<(typeof APPS)[number], boolean | null>> = {};
  await Promise.all(
    APPS.map(async (app) => {
      if (!s.workers[app]) return;
      workerSubdomains[app] = await api.workerSubdomainEnabled(n.worker[app]).catch(() => null);
    }),
  );
  const workers: Record<string, unknown> = {};
  const healthProblems: string[] = [...pipelineProblems];
  const healthSeen: string[] = [];
  const primaryUrls: Partial<Record<(typeof APPS)[number], string | null>> = {};
  for (const app of APPS) {
    const w = s.workers[app];
    const missing = missingSecrets(s, app);
    const workersDev = w ? (workerSubdomains[app] ?? null) : null;
    const custom = w ? workerDomains(s, n.worker[app]) : [];
    // jobs is always private; ingest/mcp prefer Custom Domain, falling back to workers.dev.
    const url = app === "jobs" ? null : workerIngressUrl(s, n.worker[app], workersDev);
    primaryUrls[app] = w ? url : null;
    const accessProtected = app === "mcp" && isMcpAccessProtected(s);
    const h = w && url ? await health(rawIo, url, retry, accessProtected) : "-";
    if (app !== "jobs" && w && url && (h === "HTTP 200" || h.endsWith("(Access-protected)"))) {
      healthSeen.push(
        `${app} /healthz ${h === "HTTP 200" ? h : `reachable (${h.replace(" (Access-protected)", "")}, Access)`}`,
      );
    } else if (app !== "jobs" && w) {
      healthProblems.push(
        url ? `${app} /healthz ${h}` : `${app} /healthz not checked (no public URL)`,
      );
    }
    const markerProblem = w ? workerMarkerProblem(n.worker[app], w, n.instance) : null;
    if (markerProblem) ownershipWarnings.push(markerProblem);
    const state = !w
      ? "MISSING"
      : missing.length
        ? `secrets missing: ${missing.join(", ")}`
        : "secrets set";
    const markerNote = markerProblem ? `, OWNERSHIP WARNING: ${markerProblem}` : "";
    const ingress = !w
      ? ""
      : url
        ? `, /healthz ${h}${app !== "jobs" && workersDev === false ? ", workers.dev off" : ""}`
        : app !== "jobs" && workersDev === false
          ? ", workers.dev off"
          : "";
    rows.push(["worker", n.worker[app], `${state}${markerNote}${ingress}`]);
    workers[app] = {
      name: n.worker[app],
      exists: w !== undefined,
      workers_dev: workersDev,
      custom_domains: custom.map((d) => d.hostname),
      url: w ? url : null,
      missing_secrets: missing,
      healthz: h,
      marker: w?.markerReadable ? w.marker : null,
      marker_verified: Boolean(w?.markerReadable && w.marker === n.instance),
      ...(markerProblem ? { marker_problem: markerProblem } : {}),
    };
  }
  for (const d of s.domains) {
    rows.push([
      "domain",
      d.hostname,
      `-> ${d.service}${d.zoneName ? ` (zone ${d.zoneName})` : ""}`,
    ]);
  }
  for (const a of s.accessApps) {
    const audState =
      s.mcpAccessAud === a.aud
        ? "ACCESS_AUD matched"
        : s.mcpAccessAud
          ? "ACCESS_AUD MISMATCH"
          : "ACCESS_AUD missing";
    rows.push(["access", a.domain, `-> ${a.name} (${audState})`]);
  }
  if (s.mcpAccessAud && s.accessApps.length === 0) {
    rows.push([
      "access",
      "ACCESS_AUD",
      s.accessReadable
        ? "set on mcp Worker (external Access app)"
        : "set on mcp Worker (Access apps not readable with this token)",
    ]);
  }
  for (const name of n.workflows) {
    rows.push(["workflow", name, yes(s.existingWorkflows.includes(name))]);
  }
  rows.push([
    "container",
    s.containerApps.map((a) => a.name).join(", ") || "-",
    yes(s.containerApps.length > 0),
  ]);
  // The ingest Worker's spend bound (apps/ingest/src/quota/): without it ingest answers 503.
  const quota = quotaNamespace(s, n);
  rows.push([
    "quota",
    quota?.name || `${n.worker.ingest} ${QUOTA_CLASS}`,
    quota ? "yes (Durable Object, per write key)" : "MISSING",
  ]);
  const writeKeys = writeKeysSummary(s.writeKeys, n.instance);
  if (s.workers.ingest) rows.push(["write keys", n.worker.ingest, writeKeys.text]);
  const webhookSources = webhookSourcesFromSecrets(s.workers.ingest?.secrets ?? []);
  rows.push([
    "webhooks",
    n.worker.ingest,
    webhookSources.length > 0 ? webhookSources.join(", ") : "none",
  ]);
  const [drops, importStatus] = await Promise.all([dropsPromise, importStatusPromise]);
  const jobsSecrets = s.workers.jobs?.secrets ?? [];
  const posthogKeyStored = jobsSecrets.includes("POSTHOG_API_KEY");
  const mixpanelAccountStored = jobsSecrets.includes("MIXPANEL_SERVICE_ACCOUNT");
  const {
    readable: importReadable,
    latestImport,
    latestAction,
    latestSource,
    activeProgress,
    watermarkDay,
  } = importStatus;
  const importActive = Boolean(latestImport && isWorkflowNonTerminal(latestImport.status));
  const importRunPart = !importReadable
    ? "unknown (could not list workflow instances)"
    : !latestImport
      ? "none"
      : importActive
        ? activeProgress
          ? `${latestImport.status} · ${activeProgress}`
          : `${latestImport.status} (${latestImport.id})`
        : latestAction === "verify"
          ? `verify ${latestImport.status}${watermarkDay ? ` (watermark ${watermarkDay})` : ""}`
          : watermarkDay
            ? `${latestImport.status} (watermark ${watermarkDay})`
            : `${latestImport.status} (${latestImport.id})`;
  const importRow: string[] = ["import", n.importWorkflow, importRunPart];
  const importJson = {
    workflow: n.importWorkflow,
    readable: importReadable,
    latest_run: latestImport
      ? {
          id: latestImport.id,
          status: latestImport.status,
          ...(latestAction ? { action: latestAction } : {}),
          ...(latestSource === "mixpanel" ? { source: latestSource } : {}),
          ...(activeProgress ? { progress: activeProgress } : {}),
          ...(latestImport.createdOn ? { created_on: latestImport.createdOn } : {}),
        }
      : null,
    watermark_day: watermarkDay,
    posthog_api_key_stored: posthogKeyStored,
    ...(mixpanelAccountStored ? { mixpanel_service_account_stored: true } : {}),
  };
  const complete = isComplete(s, n.instance);
  const workersVerified = APPS.every(
    (a) => s.workers[a]?.markerReadable === true && s.workers[a]?.marker === n.instance,
  );
  const ownershipJson = {
    bucket_marker: bucketMarkerStatus,
    ...(s.bucketMarker?.kind === "valid"
      ? {
          bucket_marker_instance: s.bucketMarker.marker.instance,
          disposable: s.bucketMarker.marker.disposable,
        }
      : {}),
    workers_verified: workersVerified,
    warnings: ownershipWarnings,
  };
  const ingestUrl = primaryUrls.ingest ?? null;
  const mcpBaseUrl = primaryUrls.mcp ?? null;
  const urls = {
    ingest: ingestUrl,
    mcp: mcpBaseUrl ? `${mcpBaseUrl}/mcp` : null,
  };
  const domainsJson = s.domains.map((d) => ({
    id: d.id,
    hostname: d.hostname,
    service: d.service,
    zone_name: d.zoneName,
  }));
  const accessJson = {
    aud: s.mcpAccessAud,
    readable: s.accessReadable,
    ...(s.accessReadError ? { read_error: s.accessReadError } : {}),
    apps: s.accessApps.map((a) => ({
      id: a.id,
      name: a.name,
      domain: a.domain,
      aud: a.aud,
    })),
  };
  // Issue #330: the deployed release beside the CLI's, so a mismatch is visible; an instance
  // deployed before the mcp Worker carried HAPSU_VERSION reads as unknown.
  const version = { deployed: s.mcpVersion, cli: HAPSU_VERSION };
  if (o.json) {
    io.stdout(
      `${JSON.stringify({ instance: n.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), complete, ownership: ownershipJson, urls, domains: domainsJson, access: accessJson, workers, version, write_keys: writeKeys.json, webhooks: webhookSources, import: importJson, pipeline_drops: pipelineDropsJson(drops), resources: rows.slice(1).map(([kind, name, state]) => ({ kind, name, state })) }, null, 2)}\n`,
    );
  } else {
    // One row per container application, so the NAME column stays narrow enough not to wrap.
    const displayRows = [
      ...rows.flatMap((r) =>
        r[0] === "container" && s.containerApps.length > 1
          ? s.containerApps.map((a) => ["container", a.name, r[2] ?? ""])
          : [r],
      ),
      importRow,
    ];
    io.stdout(
      `${table(displayRows)}\n\n` +
        (urls.ingest ? `Ingest URL  ${urls.ingest}\n` : "") +
        (urls.mcp ? `MCP URL     ${urls.mcp}\n` : "") +
        `Version     deployed ${version.deployed ?? "unknown"}, CLI ${version.cli}\n` +
        (importActive
          ? `Import run  watch live progress with \`npx @hapsu/cli import ${latestSource} --name ${n.instance} --attach\`\n`
          : "") +
        (posthogKeyStored
          ? `Import key  temporary POSTHOG_API_KEY is stored on ${n.worker.jobs} (remove with \`npx @hapsu/cli import posthog --name ${n.instance} --cleanup-secret\` after cutover)\n`
          : "") +
        (mixpanelAccountStored
          ? `Import key  temporary MIXPANEL_SERVICE_ACCOUNT is stored on ${n.worker.jobs} (remove with \`npx @hapsu/cli import mixpanel --name ${n.instance} --cleanup-secret\` after cutover)\n`
          : "") +
        (drops ? `${formatPipelineDrops(drops)}\n` : "") +
        (bucketMarkerStatus === "unverified"
          ? `Bucket marker  unverified (set ${DATA_TOKEN_ENV} to verify ${BUCKET_MARKER_KEY})\n`
          : "") +
        (!s.accessReadable && !s.zeroTrustOff
          ? `Access apps  could not be checked (${s.accessReadError ?? "unknown error"})\n`
          : "") +
        (ownershipWarnings.length > 0
          ? `Ownership warnings:\n${ownershipWarnings.map((w) => `  - ${w}`).join("\n")}\n`
          : "") +
        `Config: ${
          complete
            ? "complete"
            : ownershipWarnings.length > 0
              ? "incomplete (ownership marker problem — inspect resources in the Cloudflare dashboard before modifying)"
              : `incomplete; run hapsu init --name ${n.instance} to finish it`
        }\n` +
        `Health: ${
          complete && healthProblems.length === 0
            ? `healthy (every resource present; ${healthSeen.join(", ")})`
            : `not healthy (${[...(complete ? [] : ["config incomplete"]), ...healthProblems].join("; ")})`
        }\n`,
    );
  }
  return complete ? EXIT_OK : EXIT_FAILED;
}
