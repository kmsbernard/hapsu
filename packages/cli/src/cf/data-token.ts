/**
 * `hapsu data-token rotate` (issue #340): writes the data token into every place `hapsu init`
 * stored it, then checks each place. The new token is HAPSU_DATA_TOKEN, or the deploy token on
 * a --single-token instance; BASIN_SQL_TOKEN gets HAPSU_SQL_TOKEN when set, else the data token
 * (the rule init uses, `resolveTokens`).
 *
 * Every write is an idempotent replace, so running it again is safe, also after the old token
 * died: Pipelines holds the records a sink could not write and delivers them once the sink has a
 * valid token (measured live, issue #340). Update Sink refuses a token the catalog does not
 * accept (HTTP 422), so the sinks go first: a refused token leaves them unchanged. Token values
 * go only into request bodies, never into arguments or output.
 */

import { BasinSqlClient } from "@hapsu/mcp/src/sql/basin.ts";
import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import { ApiError, CloudflareApi } from "./api.ts";
import { type Check, checkDataToken, checkSqlToken, type Tokens } from "./context.ts";
import { poll } from "./deploy.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import { type InstanceNames, NAMESPACE, TABLES } from "./naming.ts";

export const DATA_TOKEN_ACTIONS = ["rotate"] as const;
export type DataTokenAction = (typeof DATA_TOKEN_ACTIONS)[number];

/** Seconds to wait for both pipelines to report running (a failed one recovered in ~1 min live). */
export const PIPELINE_WAIT_SECONDS = 180;

export const SQL_CHECK_NOTE =
  "The SQL check ran directly against R2 SQL with the token written to BASIN_SQL_TOKEN, not through the MCP Worker.\n" +
  "To confirm the MCP Worker, run one query from a connected agent (for example, ask it to call get_status).\n";

export interface DataTokenOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly json: boolean;
}

interface PipelineState {
  readonly status?: string;
  readonly outdated?: boolean;
  readonly failure_reason?: string;
}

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
  const done: string[] = [];
  const say = (line: string) => io.stderr(`${line}\n`);
  const fail = (message: string): number => {
    const text = redactor.scrub(message);
    if (o.json)
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: names.instance, updated: done, error: text }, null, 2)}\n`,
      );
    io.stderr(
      `hapsu data-token rotate failed: ${text}\n` +
        (done.length > 0 ? `Already updated: ${done.join(", ")}. ` : "") +
        "Running the command again is safe.\n",
    );
    return EXIT_FAILED;
  };
  const retry = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(tokens.deploy, accountId, rawIo.fetch, retry);
  const secret = { extraSecrets: [tokens.data, tokens.sql] };

  try {
    // Refuse anything that is not this instance before reading or writing it.
    for (const worker of [names.worker.jobs, names.worker.mcp]) {
      const problem = workerMarkerProblem(
        worker,
        {
          marker: extractWorkerMarker(await api.workerSettingsBindings(worker)),
          markerReadable: true,
        },
        names.instance,
      );
      if (problem)
        return fail(
          `refusing to change ${worker}: ${problem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
        );
    }
    const [sinks, pipelines] = await Promise.all([
      api.listPipelineResources("sinks"),
      api.listPipelineResources("pipelines"),
    ]);
    const ids = TABLES.map((t) => {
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
        `the new token failed its checks; nothing was changed:\n${bad.map((c) => `  ${c.name}: ${c.detail ?? ""} (${c.fix})`).join("\n")}`,
      );

    for (const { table, sink, pipeline } of ids) {
      const res = await api.raw(
        "PATCH",
        `/pipelines/v1/sinks/${sink}`,
        { config: { token: tokens.data } },
        secret,
      );
      if (res.status >= 300 || res.body?.success === false) {
        const why = (res.body?.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
        return fail(
          `Cloudflare refused the new token for sink ${names.sink[table]} (HTTP ${res.status}${why ? `, ${why}` : ""}); that sink was not changed. Check that the token has Workers R2 Data Catalog Write and R2 Storage Write on this account.`,
        );
      }
      await api.post(`/pipelines/v1/pipelines/${pipeline}/update_tables`);
      done.push(`sink ${names.sink[table]}`);
      say(`  updated sink ${names.sink[table]} and moved ${names.pipeline[table]} to it`);
    }
    for (const [worker, binding, value] of [
      [names.worker.jobs, "HAPSU_CATALOG_TOKEN", tokens.data],
      [names.worker.mcp, "BASIN_SQL_TOKEN", tokens.sql],
    ] as const) {
      if (!(await api.putWorkerSecret(worker, binding, value, secret.extraSecrets)))
        throw new Error(`the write of ${binding} on ${worker} was not confirmed`);
      done.push(`${worker} ${binding}`);
      say(`  set ${binding} on ${worker}`);
    }
    // What `wrangler basin catalog compaction|snapshot-expiration enable --token` sends, with the
    // settings init uses; the token stays in the request body.
    const catalog = `/r2-catalog/${names.bucket}`;
    await api.request("POST", `${catalog}/credential`, { token: tokens.data }, secret);
    await api.request("POST", `${catalog}/maintenance-configs`, {
      compaction: { state: "enabled", targetSizeMb: 128 },
    });
    await api.request("POST", `${catalog}/maintenance-configs`, {
      snapshot_expiration: { state: "enabled", max_snapshot_age: "1d", min_snapshots_to_keep: 5 },
    });
    done.push(`catalog maintenance credential`);
    say(`  set the catalog maintenance credential (compaction and snapshot expiration on)`);

    say("Verifying...");
    const credential = await api.request<{ status?: string }>(
      "GET",
      `/basin-catalog/${names.bucket}/credential/status`,
    );
    if (credential.status !== "valid")
      return fail(
        `the catalog credential status is "${credential.status ?? "unknown"}", not valid`,
      );
    for (const { table, pipeline } of ids) {
      await poll(rawIo, PIPELINE_WAIT_SECONDS, async () => {
        const p = await api.get<PipelineState>(`/pipelines/v1/pipelines/${pipeline}`);
        return p.status === "running" && p.outdated !== true
          ? { ok: true, value: null }
          : {
              ok: false,
              why: `${names.pipeline[table]} is ${p.status ?? "unknown"}${p.outdated ? " (outdated)" : ""}${p.failure_reason ? `: ${p.failure_reason}` : ""}`,
            };
      });
    }
    const sql = await new BasinSqlClient({
      accountId,
      bucket: names.bucket,
      token: tokens.sql,
      fetch: rawIo.fetch,
    }).query(
      // A literal no row has keeps the query uncached; the bound is the events partition key.
      `SELECT event_id FROM ${NAMESPACE}.events WHERE __ingest_ts >= TIMESTAMP '${rawIo.now().toISOString().slice(0, 10)} 00:00:00' AND event_id = 'hapsu-data-token-check-${rawIo.now().getTime()}' LIMIT 1`,
    );
    if (!sql.ok) return fail(`R2 SQL refused the BASIN_SQL_TOKEN value: ${sql.error.message}`);
  } catch (err) {
    return fail(err instanceof ApiError || err instanceof Error ? err.message : String(err));
  }

  say(
    "Verified: catalog credential valid, both pipelines running and not outdated, one R2 SQL query succeeded.",
  );
  io.stderr(SQL_CHECK_NOTE);
  const revoke = "Revoke the old token now (Cloudflare dashboard > Account API Tokens).";
  rawIo.stdout(
    o.json
      ? `${JSON.stringify({ ok: true, instance: names.instance, updated: done, verified: true }, null, 2)}\n`
      : `${revoke}\n`,
  );
  if (o.json) io.stderr(`${revoke}\n`);
  return EXIT_OK;
}
