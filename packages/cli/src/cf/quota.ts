/**
 * `hapsu quota show|set` (issue #332): the ingest cap of an existing instance, the plain-text
 * variables QUOTA_DAILY_BYTES and QUOTA_HOURLY_BYTES of `<instance>-ingest` (bytes per write key,
 * decompressed; apps/ingest/src/quota/config.ts).
 *
 * `set` is one settings PATCH through the same guard as `hapsu keys` (write-keys.ts
 * `writeIngestVars`): every other binding is inherited, the write keys, secrets and marker
 * included, the Durable Object exports are declared, the PATCH is never resent, and the values
 * are read back. Nothing is redeployed. Lowering asks no confirmation: over budget, ingest
 * answers 429, which a higher value undoes. Per-key overrides and per-key usage stay in the
 * quota Durable Object's tables (dashboard Data Studio), which this command does not touch.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor, UsageError } from "../io.ts";
import { CloudflareApi, type DurableObjectNamespaceInfo, type WorkerBinding } from "./api.ts";
import type { Tokens } from "./context.ts";
import { formatBytes, worstCaseUsdPerDay } from "./init-args.ts";
import { QUOTA_CLASS } from "./instance.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import type { DeploySource } from "./source.ts";
import {
  ingestDurableObjectExports,
  sameState,
  WRITE_KEYS_BINDING,
  writeIngestVars,
  writeKeysState,
} from "./write-keys.ts";

export const QUOTA_ACTIONS = ["show", "set"] as const;
export type QuotaAction = (typeof QUOTA_ACTIONS)[number];

export const QUOTA_DAILY_VAR = "QUOTA_DAILY_BYTES";
export const QUOTA_HOURLY_VAR = "QUOTA_HOURLY_BYTES";

export interface QuotaOptions {
  readonly action: QuotaAction;
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  /** `set`: the ingest config whose Durable Object exports the PATCH declares. */
  readonly source?: DeploySource;
  /** `set`: the new budgets (parseSize); at least one. */
  readonly dailyBytes?: number;
  readonly hourlyBytes?: number;
  readonly json: boolean;
  readonly dryRun: boolean;
}

/** Bytes per write key; null when the variable is missing or not a positive integer. */
export interface QuotaValues {
  readonly daily_bytes: number | null;
  readonly hourly_bytes: number | null;
}

/** A quota variable's value as the Worker would read it, or null (missing or invalid). */
export function quotaVarValue(bindings: readonly WorkerBinding[], name: string): number | null {
  const b = bindings.find((x) => x.name === name);
  if (b?.type !== "plain_text" || typeof b.text !== "string" || !/^\d+$/.test(b.text)) return null;
  const n = Number(b.text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The raw binding of one variable, to compare a fresh read with the first one. */
function rawVar(bindings: readonly WorkerBinding[], name: string): string {
  const b = bindings.find((x) => x.name === name);
  return b === undefined ? "absent" : `${b.type}:${typeof b.text === "string" ? b.text : ""}`;
}

function describe(bytes: number | null): string {
  return bytes === null ? "not set or invalid" : formatBytes(bytes);
}

interface IngestQuota {
  readonly api: CloudflareApi;
  readonly bindings: readonly WorkerBinding[];
  readonly secrets: readonly string[];
  readonly values: QuotaValues;
  readonly namespace: string;
  readonly namespaces: readonly DurableObjectNamespaceInfo[];
}

async function loadIngestQuota(o: QuotaOptions, rawIo: Io): Promise<IngestQuota> {
  const retry = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const worker = o.names.worker.ingest;
  const [workers, namespaces] = await Promise.all([
    api.listWorkers(),
    api.listDurableObjectNamespaces(),
  ]);
  if (!workers.includes(worker)) {
    throw new Error(
      `Worker ${worker} does not exist. Check the account and instance name with hapsu status --name ${o.names.instance}.`,
    );
  }
  const [bindings, secrets] = await Promise.all([
    api.workerSettingsBindings(worker),
    api.workerSecretNames(worker),
  ]);
  const markerProblem = workerMarkerProblem(
    worker,
    { marker: extractWorkerMarker(bindings), markerReadable: true },
    o.names.instance,
  );
  if (markerProblem) {
    throw new Error(
      `Refusing to ${o.action === "set" ? "change" : "read"} the quotas of ${worker}: ${markerProblem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
    );
  }
  const ns = namespaces.find((n) => n.script === worker && n.className === QUOTA_CLASS);
  return {
    api,
    bindings,
    secrets,
    values: {
      daily_bytes: quotaVarValue(bindings, QUOTA_DAILY_VAR),
      hourly_bytes: quotaVarValue(bindings, QUOTA_HOURLY_VAR),
    },
    namespace: ns?.name || `${worker}_${QUOTA_CLASS}`,
    namespaces,
  };
}

/** Where per-key overrides and usage live (dashboard Data Studio). */
function perKeyLines(o: QuotaOptions, namespace: string): string[] {
  return [
    `Per-key overrides and usage: dashboard > Durable Objects > ${namespace} > Data Studio,`,
    `  object <key_id> (tables budget, usage; key_id from hapsu keys list --name ${o.names.instance}).`,
  ];
}

async function runShow(o: QuotaOptions, rawIo: Io): Promise<number> {
  const loaded = await loadIngestQuota(o, rawIo);
  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify({ ok: true, instance: o.names.instance, ...loaded.values }, null, 2)}\n`,
    );
    return EXIT_OK;
  }
  rawIo.stdout(
    [
      `Ingest cap of ${o.names.worker.ingest} (per write key, decompressed):`,
      `  daily   ${describe(loaded.values.daily_bytes)}${loaded.values.daily_bytes === null ? "" : ` (at most ~$${worstCaseUsdPerDay(loaded.values.daily_bytes).toFixed(2)}/day per key)`}`,
      `  hourly  ${describe(loaded.values.hourly_bytes)}`,
      "Over it, ingest answers 429 quota_exceeded.",
      ...perKeyLines(o, loaded.namespace),
      `Change it: hapsu quota set --daily <size> --hourly <size> --name ${o.names.instance}`,
    ].join("\n") + "\n",
  );
  return EXIT_OK;
}

/** Why a quota variable cannot be set: a secret, or bound as anything but plain text. */
function targetProblem(
  o: QuotaOptions,
  bindings: readonly WorkerBinding[],
  secrets: readonly string[],
  names: readonly string[],
): string | null {
  for (const n of names) {
    const type = secrets.includes(n) ? "secret_text" : bindings.find((b) => b.name === n)?.type;
    if (type !== undefined && type !== "plain_text")
      return `${n} on ${o.names.worker.ingest} is bound as ${type}, not a plain-text variable; nothing was written. Remove that binding in the Cloudflare dashboard first.`;
  }
  return null;
}

async function runSet(o: QuotaOptions, rawIo: Io): Promise<number> {
  if (o.dailyBytes === undefined && o.hourlyBytes === undefined)
    throw new UsageError("hapsu quota set needs --daily <size> or --hourly <size>");
  if (o.source === undefined) throw new UsageError("internal: hapsu quota set had no source");
  const worker = o.names.worker.ingest;
  const loaded = await loadIngestQuota(o, rawIo);
  const exports = ingestDurableObjectExports(o.source, o.names, loaded.namespaces);
  const before = loaded.values;
  const rows = (
    [
      { name: QUOTA_DAILY_VAR, label: "daily", key: "daily_bytes", to: o.dailyBytes },
      { name: QUOTA_HOURLY_VAR, label: "hourly", key: "hourly_bytes", to: o.hourlyBytes },
    ] as const
  ).map((r) => ({ ...r, from: before[r.key], to: r.to ?? before[r.key] }));
  const vars = Object.fromEntries(
    rows.filter((r) => r.to !== r.from).map((r) => [r.name, String(r.to)]),
  );
  const names = Object.keys(vars);
  // The write keys must be there, and stay: the PATCH would drop a map the read left out.
  const keys = writeKeysState(loaded.bindings, loaded.secrets);
  if (keys.kind !== "variable" && keys.kind !== "secret")
    throw new Error(
      `the settings of ${worker} show no readable ${WRITE_KEYS_BINDING}; nothing was written. Check it with hapsu keys list --name ${o.names.instance}.`,
    );
  const problem = targetProblem(o, loaded.bindings, loaded.secrets, names);
  if (problem) throw new Error(problem);

  const written = names.length > 0 && !o.dryRun;
  if (written) {
    const first = Object.fromEntries(names.map((n) => [n, rawVar(loaded.bindings, n)]));
    await writeIngestVars({
      api: loaded.api,
      names: o.names,
      exports,
      priorNames: loaded.bindings.map((b) => b.name),
      vars,
      stale: (bindings, secrets) =>
        targetProblem(o, bindings, secrets, names) ??
        (sameState(writeKeysState(bindings, secrets), keys) &&
        names.every((n) => rawVar(bindings, n) === first[n])
          ? null
          : `the quotas or write keys of ${worker} changed while this command ran (another hapsu run?). Nothing was written; run the command again.`),
      holds: (bindings, secrets) =>
        sameState(writeKeysState(bindings, secrets), keys) &&
        names.every((n) => rawVar(bindings, n) === `plain_text:${vars[n]}`),
      text: {
        what: `the quotas of ${worker}`,
        plural: true,
        value: "the new values with the write keys kept",
        written: "the values that were just written with the write keys kept",
        check: `hapsu quota show --name ${o.names.instance} and hapsu keys list --name ${o.names.instance}`,
        unchanged: "the quotas need no change",
      },
    });
  }
  const [daily, hourly] = rows;
  const after: QuotaValues = { daily_bytes: daily?.to ?? null, hourly_bytes: hourly?.to ?? null };
  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify({ ok: true, instance: o.names.instance, before, after, dry_run: o.dryRun }, null, 2)}\n`,
    );
    return EXIT_OK;
  }
  const head =
    names.length === 0
      ? [`Nothing to change: ${worker} already has these values.`]
      : o.dryRun
        ? ["Dry run (not written)."]
        : [];
  const tail = written
    ? [
        "New isolates use it within seconds; nothing is redeployed. Per-key overrides in the quota Durable Object are kept",
        `(dashboard > Durable Objects > ${loaded.namespace} > Data Studio, table budget).`,
      ]
    : [];
  rawIo.stdout(
    `${[
      ...head,
      `Ingest cap of ${worker} (per write key, decompressed):`,
      ...rows.map(
        (r) =>
          `  ${r.label.padEnd(7)} ${r.from === r.to ? `${describe(r.to)} (unchanged)` : `${describe(r.from)} -> ${describe(r.to)}`}`,
      ),
      ...tail,
    ].join("\n")}\n`,
  );
  return EXIT_OK;
}

export async function runQuota(o: QuotaOptions, rawIo: Io): Promise<number> {
  const redactor = new Redactor({
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const io = redactor.wrap(rawIo);
  try {
    return o.action === "show" ? await runShow(o, io) : await runSet(o, io);
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const message = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (o.json) {
      io.stdout(`${JSON.stringify({ ok: false, instance: o.names.instance, error: message })}\n`);
    }
    io.stderr(`hapsu quota ${o.action} failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
