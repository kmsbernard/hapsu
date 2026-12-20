/**
 * `hapsu data-token rotate` (issue #340): writes the data token into every place `hapsu init`
 * stored it, then checks them. The new token is HAPSU_DATA_TOKEN, or the deploy token when it is
 * unset (a --single-token instance); BASIN_SQL_TOKEN gets HAPSU_SQL_TOKEN when set, else the data
 * token (the rule init uses, `resolveTokens`).
 *
 * Every write replaces the stored value, so a re-run re-syncs every place again. Update Sink
 * refuses a token the catalog does not accept (HTTP 422, code 1012, seen live), so the sinks go
 * first. A write counts only when Cloudflare answers with `success: true` (and, for a sink, the
 * sink itself); anything else is reported as unconfirmed, and the old token is not called safe to
 * revoke. Token values go only into request bodies, never into arguments or output.
 */

import { BasinSqlClient } from "@hapsu/mcp/src/sql/basin.ts";
import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import { redactSecrets } from "../net.ts";
import { CloudflareApi } from "./api.ts";
import { type Check, checkDataToken, checkSqlToken, type Tokens } from "./context.ts";
import { poll } from "./deploy.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import { type InstanceNames, NAMESPACE, TABLES } from "./naming.ts";

export const DATA_TOKEN_ACTIONS = ["rotate"] as const;
export type DataTokenAction = (typeof DATA_TOKEN_ACTIONS)[number];

/** Seconds to wait for both pipelines to report running (a failed one recovered in ~1 min live). */
export const PIPELINE_WAIT_SECONDS = 180;

/** init's catalog maintenance settings, in the documented wire shape. */
export const MAINTENANCE = {
  compaction: { state: "enabled", target_size_mb: "128" },
  snapshot_expiration: { state: "enabled", max_snapshot_age: "1d", min_snapshots_to_keep: 5 },
} as const;

export const SQL_CHECK_NOTE =
  "The SQL check ran directly against R2 SQL with the token written to BASIN_SQL_TOKEN, not through the MCP Worker.\n" +
  "To confirm the MCP Worker, ask a connected agent to run a fresh run_sql query bounded to the last hour (get_status answers from a 5-minute cache).\n";

export interface DataTokenOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly json: boolean;
}

/** Upstream text, as status shows it: secrets and bearer values scrubbed, one line, capped. */
const upstream = (text: string, secrets: readonly string[]) =>
  redactSecrets(text, secrets)
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 512);

/** A failed write: `refused` is a definite answer from Cloudflare, otherwise it is unconfirmed. */
const writeError = (refused: boolean, message: string) =>
  Object.assign(new Error(message), { refused });

export async function runDataTokenRotate(o: DataTokenOptions, rawIo: Io): Promise<number> {
  const { names, tokens, accountId } = o;
  const redactor = new Redactor({
    deploy: tokens.deploy,
    data: tokens.data,
    sql: tokens.sql,
    analytics: tokens.analytics,
    account: accountId,
  });
  const io = redactor.wrap(rawIo);
  const say = (line: string) => io.stderr(`${line}\n`);
  /** Contract labels of fully written places (success JSON `updated`). */
  const updated: string[] = [];
  const acknowledged: string[] = [];
  let pending: string[] = [];
  /** The step whose answer was lost or ambiguous: it may have been applied. */
  let unconfirmed: string | null = null;
  const fail = (message: string, advice = "Running the command again is safe."): number => {
    const text = redactSecrets(redactor.scrub(message));
    const outstanding = unconfirmed ? pending.slice(1) : pending;
    if (o.json)
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: names.instance, updated, acknowledged, unconfirmed, pending, error: text }, null, 2)}\n`,
      );
    io.stderr(
      `hapsu data-token rotate failed: ${text}\n` +
        (acknowledged.length > 0 ? `Acknowledged: ${acknowledged.join(", ")}.\n` : "") +
        (unconfirmed ? `Unconfirmed (it may have been applied): ${unconfirmed}.\n` : "") +
        (outstanding.length > 0 ? `Not done: ${outstanding.join(", ")}.\n` : "") +
        `${advice} Do not revoke the old token yet.\n`,
    );
    return EXIT_FAILED;
  };
  const retry = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(tokens.deploy, accountId, rawIo.fetch, retry);
  const extraSecrets = [tokens.deploy, tokens.data, tokens.sql, accountId];

  /** Sends one write; returns only on `success: true` with a result `accept` agrees with. */
  const write = async (
    what: string,
    method: string,
    path: string,
    body: unknown,
    accept: (result: unknown) => boolean = () => true,
  ): Promise<unknown> => {
    let res: Awaited<ReturnType<CloudflareApi["raw"]>>;
    try {
      res = await api.raw(method, path, body, { extraSecrets });
    } catch (err) {
      const reason = upstream((err as Error).message, extraSecrets);
      throw writeError(
        false,
        `${what} was not confirmed (no answer: ${reason}); its outcome is unknown`,
      );
    }
    const env = res.body;
    const errors = Array.isArray(env?.errors) ? env.errors : null;
    const why = upstream(
      (errors ?? []).map((e) => `${e?.code}: ${e?.message}`).join("; "),
      extraSecrets,
    );
    const answer = `HTTP ${res.status}${why ? `, ${why}` : ""}`;
    if (res.status >= 400 && res.status < 500)
      throw writeError(true, `Cloudflare refused ${what} (${answer})`);
    // A success that also reports errors, or a malformed error list, is not a confirmation.
    const clean = env?.errors === undefined || errors?.length === 0;
    if (res.status >= 300 || env?.success !== true || !clean || !accept(env.result))
      throw writeError(
        false,
        `${what} was not confirmed (${env ? answer : `HTTP ${res.status} without a Cloudflare answer`}); its outcome is unknown`,
      );
    return env.result;
  };

  let ids: { table: (typeof TABLES)[number]; sink: string; pipeline: string }[];
  try {
    // Refuse anything that is not this instance before reading or writing it.
    for (const worker of [names.worker.jobs, names.worker.mcp]) {
      const bindings = await api.workerSettingsBindings(worker);
      const marker = { marker: extractWorkerMarker(bindings), markerReadable: true };
      const problem = workerMarkerProblem(worker, marker, names.instance);
      if (problem)
        return fail(
          `refusing to change ${worker}: ${problem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
          "Nothing was changed.",
        );
    }
    const [sinks, pipelines] = await Promise.all([
      api.listPipelineResources("sinks"),
      api.listPipelineResources("pipelines"),
    ]);
    ids = TABLES.map((t) => {
      const sink = sinks.find((s) => s.name === names.sink[t]);
      const pipeline = pipelines.find((p) => p.name === names.pipeline[t]);
      if (!sink || !pipeline)
        throw new Error(
          `${sink ? names.pipeline[t] : names.sink[t]} does not exist; resume the instance with hapsu init --name ${names.instance} first`,
        );
      return { table: t, sink: sink.id, pipeline: pipeline.id };
    });

    say("Checking the new token's permissions...");
    const checks: Check[] = [
      ...(await checkDataToken(tokens.data, accountId, rawIo.fetch, retry)),
      ...(tokens.sql !== tokens.data
        ? await checkSqlToken(tokens.sql, accountId, rawIo.fetch, retry)
        : []),
    ];
    const bad = checks.filter((c) => !c.ok);
    if (bad.length > 0)
      return fail(
        `the new token failed its initial checks:\n${bad.map((c) => `  ${c.name}: ${c.detail ?? ""} (${c.fix})`).join("\n")}`,
        "Nothing was changed. Fix the token, then run the command again.",
      );
  } catch (err) {
    return fail((err as Error).message, "Nothing was changed.");
  }

  const catalog = `/basin-catalog/${names.bucket}`;
  type Step = [label: string, done: string | null, method: string, path: string, body?: unknown];
  const secret = (worker: string, name: string, text: string): Step => [
    `${name} on ${worker}`,
    `${worker} ${name}`,
    "PUT",
    `/workers/scripts/${worker}/secrets`,
    { name, text, type: "secret_text" },
  ];
  const steps: Step[] = [
    ...ids.flatMap(({ table, sink, pipeline }): Step[] => [
      [
        `Update Sink ${names.sink[table]}`,
        null,
        "PATCH",
        `/pipelines/v1/sinks/${sink}`,
        { config: { token: tokens.data } },
      ],
      [
        `Update Pipeline Tables ${names.pipeline[table]}`,
        `sink ${names.sink[table]}`,
        "POST",
        `/pipelines/v1/pipelines/${pipeline}/update_tables`,
      ],
    ]),
    secret(names.worker.jobs, "HAPSU_CATALOG_TOKEN", tokens.data),
    secret(names.worker.mcp, "BASIN_SQL_TOKEN", tokens.sql),
    ["catalog credential", null, "POST", `${catalog}/credential`, { token: tokens.data }],
    [
      "catalog maintenance settings",
      "catalog maintenance credential",
      "POST",
      `${catalog}/maintenance-configs`,
      MAINTENANCE,
    ],
  ];
  pending = steps.map(([label]) => label);
  for (const [label, done, method, path, body] of steps) {
    const sink = ids.find((x) => path === `/pipelines/v1/sinks/${x.sink}`);
    try {
      // A sink write counts only when Cloudflare answers with that sink: its ID, and no other
      // name (by name alone only when the answer has no ID).
      await write(label, method, path, body, (r) => {
        const x = r as { id?: unknown; name?: unknown } | null;
        const named = x?.name === undefined || x.name === names.sink[sink?.table ?? "events"];
        return (
          !sink || (named && (x?.id === undefined ? x?.name !== undefined : x.id === sink.sink))
        );
      });
    } catch (err) {
      const e = err as Error & { refused: boolean };
      if (!e.refused) unconfirmed = label;
      const unchanged =
        e.refused && sink && /HTTP 422, 1012/.test(e.message) ? "; that sink was not changed" : "";
      return fail(
        `${e.message}${unchanged}.`,
        e.refused
          ? "Fix the token or its permissions, then run the command again: it re-syncs every place."
          : "Run the command again: it re-syncs every place.",
      );
    }
    acknowledged.push(label);
    pending = pending.slice(1);
    if (done) updated.push(done);
    say(`  ${label}: done`);
  }

  say("Verifying...");
  try {
    const status = await api.request<{ status?: unknown }>("GET", `${catalog}/credential/status`);
    if (status?.status !== "valid")
      return fail(
        `the catalog credential status is ${JSON.stringify(status?.status ?? null)}, not "valid"`,
      );
    const read = await api.request<{
      maintenance_config?: { [K in keyof typeof MAINTENANCE]?: Record<string, unknown> };
    }>("GET", `${catalog}/maintenance-configs`);
    const sameAs = (k: keyof typeof MAINTENANCE) =>
      Object.entries(MAINTENANCE[k]).every(
        ([f, v]) => String(read?.maintenance_config?.[k]?.[f]) === String(v),
      );
    if (!sameAs("compaction") || !sameAs("snapshot_expiration"))
      return fail(
        "the catalog maintenance settings read back differ from compaction 128 MB, snapshot expiration 1d, keep 5",
      );
    await poll(rawIo, PIPELINE_WAIT_SECONDS, async () => {
      for (const { table, pipeline } of ids) {
        const p = await api.get<{ status?: string; outdated?: boolean; failure_reason?: string }>(
          `/pipelines/v1/pipelines/${pipeline}`,
        );
        if (p?.status !== "running" || p.outdated !== false)
          return {
            ok: false,
            why: `${names.pipeline[table]} is ${p?.status ?? "without a status"}, outdated ${p?.outdated ?? "unknown"}${p?.failure_reason ? ` (${upstream(String(p.failure_reason), extraSecrets)})` : ""}`,
          };
      }
      return { ok: true, value: null };
    });
    const sql = await new BasinSqlClient({
      accountId,
      bucket: names.bucket,
      token: tokens.sql,
      fetch: rawIo.fetch,
    }).query(
      // A literal no row has keeps the query uncached; the bound is the events partition key.
      `SELECT event_id FROM ${NAMESPACE}.events WHERE __ingest_ts >= TIMESTAMP '${rawIo.now().toISOString().slice(0, 10)} 00:00:00' AND event_id = 'hapsu-data-token-check-${rawIo.now().getTime()}' LIMIT 1`,
    );
    if (!sql.ok)
      return fail(
        `the R2 SQL check with the BASIN_SQL_TOKEN value failed (${sql.error.kind}): ${upstream(sql.error.message, extraSecrets)}`,
        sql.error.kind === "auth"
          ? "Give that token Workers R2 SQL Read (or set HAPSU_SQL_TOKEN), then run the command again."
          : "Run the command again.",
      );
  } catch (err) {
    return fail(`verification failed: ${(err as Error).message}`);
  }

  say(
    "Verified: catalog credential valid, maintenance settings read back, both pipelines running and not outdated, one R2 SQL query succeeded.",
  );
  io.stderr(SQL_CHECK_NOTE);
  const revoke = "Revoke the old token now (Cloudflare dashboard > Account API Tokens).";
  rawIo.stdout(
    o.json
      ? `${JSON.stringify({ ok: true, instance: names.instance, updated, verified: true }, null, 2)}\n`
      : `${revoke}\n`,
  );
  if (o.json) io.stderr(`${revoke}\n`);
  return EXIT_OK;
}
