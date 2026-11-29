/**
 * End-to-end staging runner for Hapsu (work plan D4, brief 6.6).
 *
 * Lifecycle:
 *   1. cf_init         — `hapsu cf init --label e2e --single-token --json`
 *   2. ingest          — Segment `/v1/batch` + PostHog `/batch/` (tracks + identify)
 *   3. wait_visibility — Poll `run_sql` via deployed MCP Worker until rows land (~2 min)
 *   4. mcp_checks      — `get_schema`, `get_status`, `run_sql` data check, `resolve_identity`,
 *                        and SQL guard rejection when `__ingest_ts` is omitted
 *   5. cleanup_ttl     — Trigger `${instance}-cleanup-ttl` and verify clean `noop` completion
 *   6. cleanup_gdpr    — `queue-delete-user` -> trigger `${instance}-cleanup-gdpr` -> verify
 *                        plan read queue, 0 closed partitions, compaction restored, queue drained
 *   7. cf_teardown     — Always runs in `finally` whenever an instance name exists; confirms
 *                        0 leftovers
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  buildIngestFixture,
  type CliRunner,
  callMcpTool,
  createNodeCliRunner,
  E2E_INSTANCE_RE,
  extractInitInstanceName,
  fetchWithDeadline,
  findWorkflowStepOutput,
  type IngestFixture,
  listInstanceResources,
  listRegistryImages,
  parseWorkflowOutput,
  triggerWorkflow,
  waitWorkflowInstance,
} from "./clients.ts";
import { Redactor } from "./redact.ts";
import {
  type CheckRecord,
  type E2eReport,
  evaluateVerdict,
  type InstanceStateFile,
  type StageId,
  type StageResult,
} from "./types.ts";

export interface E2eConfig {
  readonly accountId: string;
  readonly apiToken: string;
  readonly project: string;
  readonly repoRoot: string;
  readonly reportPath: string | null;
  readonly statePath: string | null;
  readonly visibilityTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly workflowTimeoutMs: number;
  readonly workflowPollMs: number;
  readonly runId?: string;
}

export interface StateStore {
  write(path: string, state: InstanceStateFile): void;
  remove(path: string): void;
}

export interface E2eDeps {
  readonly cli: CliRunner;
  readonly wrangler?: CliRunner;
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly stateStore: StateStore;
  readonly writeReport: (path: string, report: E2eReport) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function defaultStateStore(): StateStore {
  return {
    write(path, state) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    },
    remove(path) {
      rmSync(path, { force: true });
    },
  };
}

export function defaultWriteReport(path: string, report: E2eReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function defaultRunId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "z")
    .toLowerCase();
  const rand = randomBytes(3).toString("hex");
  return `${stamp}-${rand}`;
}

function skippedStage(id: StageId, label: string, reason: string): StageResult {
  return {
    id,
    label,
    status: "skip",
    duration_ms: 0,
    checks: [],
    error: reason,
  };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

interface InstanceInfo {
  readonly instance: string;
  readonly project: string;
  readonly ingestUrl: string;
  readonly mcpUrl: string;
  readonly writeKey: string;
  readonly mcpToken: string;
}

export async function runE2e(config: E2eConfig, deps: E2eDeps): Promise<E2eReport> {
  const startedAt = deps.now();
  const runId = config.runId ?? defaultRunId(startedAt);
  const redactor = new Redactor({
    "cf-api-token": config.apiToken,
    "cf-account-id": config.accountId,
    "hapsu-data-token": deps.env.HAPSU_DATA_TOKEN,
    "hapsu-sql-token": deps.env.HAPSU_SQL_TOKEN,
    "r2-secret": deps.env.HAPSU_R2_SECRET_ACCESS_KEY,
  });

  const say = (msg: string) => {
    const secs = ((deps.now().getTime() - startedAt.getTime()) / 1000).toFixed(1).padStart(6);
    deps.log(`[${secs}s] ${redactor.scrubText(msg)}`);
  };

  const cliEnv: Record<string, string | undefined> = {
    ...deps.env,
    CF_API_TOKEN: config.apiToken,
    CLOUDFLARE_API_TOKEN: config.apiToken,
    CF_ACCOUNT_ID: config.accountId,
    CLOUDFLARE_ACCOUNT_ID: config.accountId,
  };

  const stages: StageResult[] = [];
  let instanceName: string | null = null;
  let info: InstanceInfo | null = null;
  let leftovers: string[] = [];

  const persistState = (state: InstanceStateFile) => {
    if (!config.statePath) return;
    try {
      deps.stateStore.write(config.statePath, state);
    } catch (err) {
      say(
        `warning: could not write state file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const runStage = async (
    id: StageId,
    label: string,
    fn: (checks: CheckRecord[]) => Promise<Record<string, unknown> | undefined>,
  ): Promise<boolean> => {
    const t0 = deps.now().getTime();
    const checks: CheckRecord[] = [];
    say(`stage ${id}: start`);
    try {
      const metrics = await fn(checks);
      const durationMs = Math.max(0, deps.now().getTime() - t0);
      const ok = checks.length > 0 && checks.every((c) => c.ok);
      const failedChecks = checks.filter((c) => !c.ok).map((c) => c.name);
      stages.push({
        id,
        label,
        status: ok ? "pass" : "fail",
        duration_ms: durationMs,
        checks,
        ...(metrics ? { metrics } : {}),
        ...(ok ? {} : { error: `failed checks: ${failedChecks.join(", ")}` }),
      });
      say(`stage ${id}: ${ok ? "PASS" : "FAIL"} (${(durationMs / 1000).toFixed(1)}s)`);
      return ok;
    } catch (err) {
      const durationMs = Math.max(0, deps.now().getTime() - t0);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const message = redactor.scrubText(rawMsg);
      stages.push({
        id,
        label,
        status: "fail",
        duration_ms: durationMs,
        checks,
        error: message,
      });
      say(`stage ${id}: FAIL (${(durationMs / 1000).toFixed(1)}s) — ${message}`);
      return false;
    }
  };

  const fixture: IngestFixture = buildIngestFixture(runId, startedAt);

  try {
    // --- Stage 1: cf_init --------------------------------------------------------------------
    const initOk = await runStage("cf_init", "Provision disposable instance", async (checks) => {
      let stderrBuf = "";
      const res = await deps.cli(
        [
          "cf",
          "init",
          "--label",
          "e2e",
          "--single-token",
          "--project",
          config.project,
          "--account-id",
          config.accountId,
          "--json",
        ],
        {
          cwd: config.repoRoot,
          env: cliEnv,
          timeoutMs: 900_000,
          onStderrChunk(chunk) {
            stderrBuf += chunk;
            if (!instanceName) {
              const found = extractInitInstanceName(stderrBuf);
              if (found) {
                instanceName = found;
                say(`captured disposable instance name: ${found}`);
                persistState({
                  instance: found,
                  run_id: runId,
                  created_at: deps.now().toISOString(),
                });
              }
            }
          },
        },
      );

      const parsed = parseJsonObject(res.stdout);
      const parsedInstance = typeof parsed?.instance === "string" ? parsed.instance : null;
      if (parsedInstance && E2E_INSTANCE_RE.test(parsedInstance) && !instanceName) {
        instanceName = parsedInstance;
        persistState({
          instance: parsedInstance,
          run_id: runId,
          created_at: deps.now().toISOString(),
        });
      }

      const creds = parsed?.credentials as { write_key?: unknown; mcp_token?: unknown } | undefined;
      const urls = parsed?.urls as { ingest?: unknown; mcp?: unknown } | undefined;
      if (typeof creds?.write_key === "string") redactor.addWriteKey(creds.write_key);
      if (typeof creds?.mcp_token === "string") redactor.add("mcp-token", creds.mcp_token);

      const resolvedInstance = parsedInstance ?? instanceName;
      checks.push({
        name: "cf_init_exit_zero",
        ok: res.code === 0 && parsed?.ok === true,
        detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}`,
      });
      checks.push({
        name: "disposable_instance_name",
        ok: resolvedInstance !== null && E2E_INSTANCE_RE.test(resolvedInstance),
        detail: resolvedInstance ?? "missing",
      });
      const hasUrls =
        typeof urls?.ingest === "string" &&
        urls.ingest.startsWith("https://") &&
        typeof urls?.mcp === "string" &&
        urls.mcp.startsWith("https://");
      checks.push({ name: "worker_urls_returned", ok: hasUrls });
      const hasCreds =
        typeof creds?.write_key === "string" &&
        creds.write_key.length > 0 &&
        typeof creds?.mcp_token === "string" &&
        creds.mcp_token.length > 0;
      checks.push({ name: "credentials_returned", ok: hasCreds });

      if (res.code === 0 && parsed?.ok === true && parsedInstance && hasUrls && hasCreds) {
        info = {
          instance: parsedInstance,
          project: config.project,
          ingestUrl: urls.ingest as string,
          mcpUrl: urls.mcp as string,
          writeKey: creds.write_key as string,
          mcpToken: creds.mcp_token as string,
        };
        persistState({
          instance: info.instance,
          run_id: runId,
          created_at: deps.now().toISOString(),
        });
      } else if (res.stderr.trim()) {
        const tail = res.stderr.trim().split("\n").slice(-6).join(" | ");
        checks.push({
          name: "cf_init_error_detail",
          ok: false,
          detail: redactor.scrubText(tail),
        });
      }

      return {
        instance: resolvedInstance,
        init_total_seconds:
          typeof parsed?.total_seconds === "number" ? parsed.total_seconds : undefined,
        failed_step: typeof parsed?.failed_step === "string" ? parsed.failed_step : undefined,
      };
    });

    if (!initOk || !info) {
      const reason = "skipped because cf_init failed";
      stages.push(
        skippedStage("ingest", "Send Segment and PostHog events", reason),
        skippedStage("wait_visibility", "Wait for Pipelines flush to Iceberg", reason),
        skippedStage("mcp_checks", "Verify MCP tools and SQL guard", reason),
        skippedStage("cleanup_ttl", "Trigger and verify TTL workflow", reason),
        skippedStage("cleanup_gdpr", "Queue GDPR deletion and verify workflow", reason),
      );
    } else {
      const active: InstanceInfo = info;

      // --- Stage 2: ingest -------------------------------------------------------------------
      const ingestOk = await runStage(
        "ingest",
        "Send Segment and PostHog events",
        async (checks) => {
          const segAuth = `Basic ${Buffer.from(`${active.writeKey}:`).toString("base64")}`;
          const segRes = await fetchWithDeadline(
            deps.fetch,
            `${active.ingestUrl.replace(/\/$/, "")}/v1/batch`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: segAuth,
              },
              body: JSON.stringify(fixture.segmentBatch),
            },
          );
          const segBody = (await segRes.json().catch(() => null)) as { success?: unknown } | null;
          checks.push({
            name: "segment_batch_accepted",
            ok: segRes.status === 200 && segBody?.success === true,
            detail: `HTTP ${segRes.status}`,
          });

          const phRes = await fetchWithDeadline(
            deps.fetch,
            `${active.ingestUrl.replace(/\/$/, "")}/batch/`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...fixture.posthogBatch, api_key: active.writeKey }),
            },
          );
          const phBody = (await phRes.json().catch(() => null)) as { status?: unknown } | null;
          checks.push({
            name: "posthog_batch_accepted",
            ok: phRes.status === 200 && phBody?.status === 1,
            detail: `HTTP ${phRes.status}`,
          });

          return {
            segment_events_sent: 3,
            posthog_events_sent: 3,
            expected_identity_edges: fixture.expectedEdgeEventIds.length,
          };
        },
      );

      if (!ingestOk) {
        const reason = "skipped because ingest failed";
        stages.push(
          skippedStage("wait_visibility", "Wait for Pipelines flush to Iceberg", reason),
          skippedStage("mcp_checks", "Verify MCP tools and SQL guard", reason),
          skippedStage("cleanup_ttl", "Trigger and verify TTL workflow", reason),
          skippedStage("cleanup_gdpr", "Queue GDPR deletion and verify workflow", reason),
        );
      } else {
        // --- Stage 3: wait_visibility --------------------------------------------------------
        // Poll using `run_sql` (which has cacheTtlSeconds: null) so we never prime the 5-minute
        // Workers Cache on `get_status` or `resolve_identity` with empty/partial data.
        const visibleOk = await runStage(
          "wait_visibility",
          "Wait for Pipelines flush to Iceberg",
          async (checks) => {
            const pollStart = deps.now().getTime();
            const eventIdList = fixture.expectedEvents.map((e) => sqlString(e.event_id)).join(", ");
            const edgeIdList = fixture.expectedEdgeEventIds.map(sqlString).join(", ");
            const eventsCountSql =
              `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.events ` +
              `WHERE __ingest_ts >= now() - INTERVAL '1 hour' ` +
              `AND project_id = ${sqlString(active.project)} ` +
              `AND event_id IN (${eventIdList})`;
            const edgesCountSql =
              `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.identity_edges ` +
              `WHERE project_id = ${sqlString(active.project)} ` +
              `AND event_id IN (${edgeIdList})`;

            let polls = 0;
            let seenEvents = 0;
            let seenEdges = 0;
            let lastError: string | undefined;

            for (;;) {
              polls++;
              const evRes = await callMcpTool(
                deps.fetch,
                active.mcpUrl,
                active.mcpToken,
                "run_sql",
                { sql: eventsCountSql },
              );
              if (evRes.status === 200 && evRes.envelope?.ok) {
                seenEvents = toNumber(evRes.envelope.rows?.[0]?.[0]) ?? 0;
                lastError = undefined;
              } else {
                lastError = evRes.envelope?.error?.code ?? `HTTP ${evRes.status}`;
              }

              if (seenEvents >= fixture.expectedEvents.length) {
                const edRes = await callMcpTool(
                  deps.fetch,
                  active.mcpUrl,
                  active.mcpToken,
                  "run_sql",
                  { sql: edgesCountSql },
                );
                if (edRes.status === 200 && edRes.envelope?.ok) {
                  seenEdges = toNumber(edRes.envelope.rows?.[0]?.[0]) ?? 0;
                  lastError = undefined;
                } else {
                  lastError = edRes.envelope?.error?.code ?? `HTTP ${edRes.status}`;
                }
              }

              if (
                seenEvents >= fixture.expectedEvents.length &&
                seenEdges >= fixture.expectedEdgeEventIds.length
              ) {
                break;
              }
              if (deps.now().getTime() - pollStart >= config.visibilityTimeoutMs) {
                break;
              }
              await deps.sleep(config.pollIntervalMs);
            }

            checks.push({
              name: "events_visible_in_basin",
              ok: seenEvents >= fixture.expectedEvents.length,
              detail: `${seenEvents}/${fixture.expectedEvents.length} events${lastError ? ` (last=${lastError})` : ""}`,
            });
            checks.push({
              name: "identity_edges_visible_in_basin",
              ok: seenEdges >= fixture.expectedEdgeEventIds.length,
              detail: `${seenEdges}/${fixture.expectedEdgeEventIds.length} edges`,
            });

            return {
              polls,
              visibility_seconds: Number(((deps.now().getTime() - pollStart) / 1000).toFixed(1)),
              events_visible: seenEvents,
              edges_visible: seenEdges,
            };
          },
        );

        if (!visibleOk) {
          const reason = "skipped because events did not become visible before timeout";
          stages.push(
            skippedStage("mcp_checks", "Verify MCP tools and SQL guard", reason),
            skippedStage("cleanup_ttl", "Trigger and verify TTL workflow", reason),
            skippedStage("cleanup_gdpr", "Queue GDPR deletion and verify workflow", reason),
          );
        } else {
          // --- Stage 4: mcp_checks -----------------------------------------------------------
          await runStage("mcp_checks", "Verify MCP tools and SQL guard", async (checks) => {
            // 4a. get_schema
            const schemaRes = await callMcpTool(
              deps.fetch,
              active.mcpUrl,
              active.mcpToken,
              "get_schema",
              {},
            );
            const schemaRows = schemaRes.envelope?.rows ?? [];
            const schemaCols = new Set(schemaRows.map((r) => String(r[1] ?? "")));
            const guide = Array.isArray(schemaRes.envelope?.data?.guide)
              ? (schemaRes.envelope?.data?.guide as { topic?: string }[])
              : [];
            checks.push({
              name: "get_schema_ok",
              ok:
                schemaRes.status === 200 &&
                schemaRes.envelope?.ok === true &&
                schemaCols.has("__ingest_ts") &&
                schemaCols.has("distinct_id") &&
                schemaCols.has("from_id") &&
                guide.some((g) => g.topic === "partition_pruning"),
              detail: `rows=${schemaRows.length}, topics=${guide.length}`,
            });

            // 4b. get_status
            const statusRes = await callMcpTool(
              deps.fetch,
              active.mcpUrl,
              active.mcpToken,
              "get_status",
              { project_id: active.project },
            );
            const statusCols = statusRes.envelope?.columns ?? [];
            const tableIdx = statusCols.indexOf("table_name");
            const rowsIdx = statusCols.indexOf("approx_rows");
            const latestIdx = statusCols.indexOf("latest_ingest_ts");
            const statusByTable = new Map<string, { approxRows: number; hasLatest: boolean }>();
            for (const row of statusRes.envelope?.rows ?? []) {
              const name = String(row[tableIdx] ?? "");
              statusByTable.set(name, {
                approxRows: toNumber(row[rowsIdx]) ?? 0,
                hasLatest: row[latestIdx] !== null && row[latestIdx] !== undefined,
              });
            }
            const evStat = statusByTable.get("events");
            const edStat = statusByTable.get("identity_edges");
            checks.push({
              name: "get_status_ok",
              ok:
                statusRes.status === 200 &&
                statusRes.envelope?.ok === true &&
                (evStat?.approxRows ?? 0) >= fixture.expectedEvents.length &&
                evStat?.hasLatest === true &&
                (edStat?.approxRows ?? 0) >= fixture.expectedEdgeEventIds.length &&
                edStat?.hasLatest === true,
              detail: `events=${evStat?.approxRows ?? 0}, identity_edges=${edStat?.approxRows ?? 0}`,
            });

            // 4c. run_sql verifies every sent event (Segment + PostHog + JSON getters + metrics)
            const eventIdList = fixture.expectedEvents.map((e) => sqlString(e.event_id)).join(", ");
            const querySql =
              `SELECT event_id, source_protocol, event_kind, event_name, distinct_id, ` +
              `json_get_str(properties, 'run_id') AS run_id, ` +
              `json_get_int(properties, 'amount') AS amount, ` +
              `json_get_int(properties, 'count') AS count_val ` +
              `FROM hapsu.events ` +
              `WHERE __ingest_ts >= now() - INTERVAL '1 hour' ` +
              `AND project_id = ${sqlString(active.project)} ` +
              `AND event_id IN (${eventIdList}) ` +
              `ORDER BY event_id`;
            const queryRes = await callMcpTool(
              deps.fetch,
              active.mcpUrl,
              active.mcpToken,
              "run_sql",
              { sql: querySql },
            );
            const qCols = queryRes.envelope?.columns ?? [];
            const colAt = (name: string) => qCols.indexOf(name);
            const byId = new Map<string, readonly unknown[]>();
            for (const row of queryRes.envelope?.rows ?? []) {
              byId.set(String(row[colAt("event_id")] ?? ""), row);
            }
            const allMatched =
              queryRes.status === 200 &&
              queryRes.envelope?.ok === true &&
              fixture.expectedEvents.every((exp) => {
                const row = byId.get(exp.event_id);
                if (!row) return false;
                return (
                  String(row[colAt("source_protocol")]) === exp.source_protocol &&
                  String(row[colAt("event_kind")]) === exp.event_kind &&
                  String(row[colAt("event_name")]) === exp.event_name &&
                  String(row[colAt("distinct_id")]) === exp.distinct_id
                );
              });
            const segTrackRow = byId.get(fixture.expectedEvents[0]?.event_id ?? "");
            const phTrackRow = byId.get(fixture.expectedEvents[3]?.event_id ?? "");
            const jsonOk =
              segTrackRow !== undefined &&
              String(segTrackRow[colAt("run_id")]) === runId &&
              toNumber(segTrackRow[colAt("amount")]) === 42 &&
              phTrackRow !== undefined &&
              String(phTrackRow[colAt("run_id")]) === runId &&
              toNumber(phTrackRow[colAt("count_val")]) === 7;
            checks.push({
              name: "run_sql_returns_sent_events",
              ok: allMatched && jsonOk,
              detail: `matched=${byId.size}/${fixture.expectedEvents.length}, json_getters=${jsonOk}`,
            });
            checks.push({
              name: "run_sql_reports_scan_metrics",
              ok:
                queryRes.envelope?.query !== null &&
                queryRes.envelope?.query !== undefined &&
                typeof queryRes.envelope.query.bytes_scanned === "number",
              detail: `bytes_scanned=${String(queryRes.envelope?.query?.bytes_scanned ?? null)}`,
            });

            // 4d. resolve_identity for Segment and PostHog identify edges
            const segResolve = await callMcpTool(
              deps.fetch,
              active.mcpUrl,
              active.mcpToken,
              "resolve_identity",
              { id: fixture.segUserId, project_id: active.project },
            );
            const segLinked = Array.isArray(segResolve.envelope?.data?.distinct_ids)
              ? (segResolve.envelope?.data?.distinct_ids as string[])
              : [];
            checks.push({
              name: "resolve_identity_segment",
              ok:
                segResolve.status === 200 &&
                segResolve.envelope?.ok === true &&
                segLinked.includes(fixture.segUserId) &&
                segLinked.includes(fixture.segAnonId),
              detail: `linked=${segLinked.length}`,
            });

            const phResolve = await callMcpTool(
              deps.fetch,
              active.mcpUrl,
              active.mcpToken,
              "resolve_identity",
              { id: fixture.phUserId, project_id: active.project },
            );
            const phLinked = Array.isArray(phResolve.envelope?.data?.distinct_ids)
              ? (phResolve.envelope?.data?.distinct_ids as string[])
              : [];
            checks.push({
              name: "resolve_identity_posthog",
              ok:
                phResolve.status === 200 &&
                phResolve.envelope?.ok === true &&
                phLinked.includes(fixture.phUserId) &&
                phLinked.includes(fixture.phAnonId),
              detail: `linked=${phLinked.length}`,
            });

            // 4e. SQL guard blocks `events` query without `__ingest_ts` predicate
            const guardRes = await callMcpTool(
              deps.fetch,
              active.mcpUrl,
              active.mcpToken,
              "run_sql",
              { sql: "SELECT event_id FROM hapsu.events LIMIT 5" },
            );
            const issues = guardRes.envelope?.error?.issues ?? [];
            checks.push({
              name: "guard_blocks_missing_ingest_ts",
              ok:
                guardRes.status === 200 &&
                guardRes.envelope?.ok === false &&
                guardRes.envelope?.error?.code === "guard_rejected" &&
                issues.some((i) => i.code === "missing_ingest_ts_range") &&
                guardRes.envelope?.query?.stage === "guard",
              detail: `code=${String(guardRes.envelope?.error?.code ?? "none")}, stage=${String(guardRes.envelope?.query?.stage ?? "none")}`,
            });

            return {
              run_sql_bytes_scanned: queryRes.envelope?.query?.bytes_scanned ?? null,
              run_sql_files_scanned: queryRes.envelope?.query?.files_scanned ?? null,
              run_sql_elapsed_ms: queryRes.envelope?.query?.elapsed_ms ?? null,
            };
          });

          // --- Stage 5: cleanup_ttl ----------------------------------------------------------
          await runStage("cleanup_ttl", "Trigger and verify TTL workflow", async (checks) => {
            const ttlWorkflow = `${active.instance}-cleanup-ttl`;
            const wfInstanceId = `e2e-ttl-${runId}`;
            const createdId = await triggerWorkflow(
              deps.fetch,
              config.accountId,
              config.apiToken,
              ttlWorkflow,
              wfInstanceId,
              {},
              deps.sleep,
              redactor,
            );
            const inst = await waitWorkflowInstance(
              deps.fetch,
              config.accountId,
              config.apiToken,
              ttlWorkflow,
              createdId,
              {
                timeoutMs: config.workflowTimeoutMs,
                pollMs: config.workflowPollMs,
                now: deps.now,
                sleep: deps.sleep,
                redactor,
                log: say,
              },
            );
            const output = parseWorkflowOutput(inst.output) ?? findWorkflowStepOutput(inst, "ttl");
            const report = output?.report as
              | { ok?: unknown; tables?: { table?: string; status?: string }[] }
              | undefined;
            const tables = Array.isArray(report?.tables) ? report.tables : [];
            const tableStatuses = Object.fromEntries(
              tables.map((t) => [String(t.table ?? "unknown"), String(t.status ?? "unknown")]),
            );

            checks.push({
              name: "ttl_workflow_complete",
              ok: inst.status === "complete",
              detail: `status=${String(inst.status ?? "unknown")}`,
            });
            checks.push({
              name: "ttl_job_ok",
              ok: output?.exitCode === 0 && report?.ok === true,
              detail: `exitCode=${String(output?.exitCode ?? "missing")}, report.ok=${String(report?.ok ?? false)}`,
            });
            checks.push({
              name: "ttl_tables_noop",
              ok:
                tableStatuses["hapsu.events"] === "noop" &&
                tableStatuses["hapsu.identity_edges"] === "noop",
              detail: JSON.stringify(tableStatuses),
            });

            return {
              workflow: ttlWorkflow,
              workflow_instance_id: createdId,
              status: inst.status ?? "unknown",
              tables: tableStatuses,
            };
          });

          // --- Stage 6: cleanup_gdpr ---------------------------------------------------------
          await runStage(
            "cleanup_gdpr",
            "Queue GDPR deletion and verify workflow",
            async (checks) => {
              const queueRes = await deps.cli(
                [
                  "queue-delete-user",
                  fixture.segUserId,
                  "--project",
                  active.project,
                  "--bucket",
                  active.instance,
                  "--account-id",
                  config.accountId,
                  "--yes",
                  "--json",
                ],
                { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
              );
              const queueJson = parseJsonObject(queueRes.stdout);
              checks.push({
                name: "queue_delete_user_ok",
                ok: queueRes.code === 0 && queueJson?.ok === true && queueJson?.status === "queued",
                detail: `exit=${queueRes.code}, status=${String(queueJson?.status ?? "unknown")}`,
              });
              if (queueRes.code !== 0 || queueJson?.ok !== true) {
                return { queued: false };
              }

              const gdprWorkflow = `${active.instance}-cleanup-gdpr`;
              const wfInstanceId = `e2e-gdpr-${runId}`;
              const createdId = await triggerWorkflow(
                deps.fetch,
                config.accountId,
                config.apiToken,
                gdprWorkflow,
                wfInstanceId,
                {},
                deps.sleep,
                redactor,
              );
              const inst = await waitWorkflowInstance(
                deps.fetch,
                config.accountId,
                config.apiToken,
                gdprWorkflow,
                createdId,
                {
                  timeoutMs: config.workflowTimeoutMs,
                  pollMs: config.workflowPollMs,
                  now: deps.now,
                  sleep: deps.sleep,
                  redactor,
                  log: say,
                },
              );
              const output = parseWorkflowOutput(inst.output);
              const planStep = findWorkflowStepOutput(inst, "plan");
              const planReport = planStep?.report as
                | { status?: string; requests?: number; unit_count?: number }
                | undefined;
              const finalizeReport = output?.finalize as
                | {
                    ok?: unknown;
                    status?: string;
                    summary?: {
                      requests?: number;
                      units?: number;
                      deferred_partitions?: number;
                      carry_over?: boolean;
                      compaction?: Record<string, { restored?: boolean }>;
                    };
                  }
                | undefined;
              const summary = finalizeReport?.summary;
              const compactionEntries = summary?.compaction
                ? Object.entries(summary.compaction)
                : [];
              const compactionRestored =
                compactionEntries.length > 0 &&
                compactionEntries.every(([, rec]) => rec?.restored === true);

              const plannedRequests = planReport?.requests ?? summary?.requests;
              const plannedUnits =
                typeof output?.units === "number" ? output.units : planReport?.unit_count;

              checks.push({
                name: "gdpr_workflow_complete",
                ok: inst.status === "complete",
                detail: `status=${String(inst.status ?? "unknown")}`,
              });
              checks.push({
                name: "gdpr_plan_read_queue",
                ok: plannedRequests === 1 && (planReport ? planReport.status === "planned" : true),
                detail: `requests=${String(plannedRequests ?? "missing")}, plan_status=${String(planReport?.status ?? "n/a")}`,
              });
              checks.push({
                name: "gdpr_zero_closed_units_finalized",
                ok:
                  output?.status === "finalized" &&
                  plannedUnits === 0 &&
                  finalizeReport?.ok === true &&
                  finalizeReport?.status === "finalized",
                detail: `output.status=${String(output?.status ?? "missing")}, units=${String(plannedUnits ?? "missing")}`,
              });
              checks.push({
                name: "gdpr_compaction_restored",
                ok: compactionRestored,
                detail: `tables=${compactionEntries.length}`,
              });

              // Confirm queue was drained and no open batch remains.
              const listRes = await deps.cli(
                [
                  "queue-delete-user",
                  "--list",
                  "--bucket",
                  active.instance,
                  "--account-id",
                  config.accountId,
                  "--json",
                ],
                { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
              );
              const listJson = parseJsonObject(listRes.stdout);
              const remaining = Array.isArray(listJson?.requests) ? listJson.requests.length : -1;
              checks.push({
                name: "gdpr_queue_drained",
                ok: listRes.code === 0 && remaining === 0 && listJson?.open_batch === null,
                detail: `remaining=${remaining}, open_batch=${String(listJson?.open_batch ?? "null")}`,
              });

              return {
                workflow: gdprWorkflow,
                workflow_instance_id: createdId,
                status: inst.status ?? "unknown",
                batch_id: typeof output?.batchId === "string" ? output.batchId : undefined,
                requests_claimed: plannedRequests ?? null,
                units: plannedUnits ?? null,
                deferred_partitions: summary?.deferred_partitions ?? null,
                carry_over: summary?.carry_over ?? null,
              };
            },
          );
        }
      }
    }
  } finally {
    // --- Stage 7: cf_teardown (ALWAYS runs when an instance name was created) ----------------
    if (instanceName) {
      const targetInstance = instanceName;
      await runStage("cf_teardown", "Tear down disposable instance", async (checks) => {
        const teardownArgs = [
          "cf",
          "teardown",
          "--name",
          targetInstance,
          "--account-id",
          config.accountId,
          "--yes",
          "--json",
        ];
        let res = await deps.cli(teardownArgs, {
          cwd: config.repoRoot,
          env: cliEnv,
          timeoutMs: 300_000,
        });
        let parsed = parseJsonObject(res.stdout);
        let attempts = 1;
        // `cf teardown` has no retries in CloudflareApi; a transient network blip (e.g.
        // `GET /workers/subdomain: fetch failed` in `discover()`) exits 1 with empty stdout.
        // Retry once before falling back to an independent post-listing verification.
        if (res.code !== 0 && parsed === null) {
          attempts++;
          await deps.sleep(3_000);
          res = await deps.cli(teardownArgs, {
            cwd: config.repoRoot,
            env: cliEnv,
            timeoutMs: 300_000,
          });
          parsed = parseJsonObject(res.stdout);
        }

        const stderrTail = res.stderr.trim()
          ? redactor.scrubText(res.stderr.trim().split("\n").slice(-4).join(" | "))
          : undefined;
        const reportedLeftovers = Array.isArray(parsed?.leftovers)
          ? parsed.leftovers.map((item) => redactor.scrubText(String(item)))
          : null;

        const cliClean =
          res.code === 0 &&
          parsed?.ok === true &&
          (!Array.isArray(parsed?.verificationErrors) || parsed.verificationErrors.length === 0) &&
          reportedLeftovers !== null &&
          reportedLeftovers.length === 0;

        let postListingVerified = false;
        let postListingError: string | undefined;
        let finalLeftovers: string[] = reportedLeftovers ?? [];
        let verifiedClean = cliClean;

        if (!cliClean && (reportedLeftovers === null || reportedLeftovers.length === 0)) {
          // Teardown exited non-zero without reporting leftovers (for example, `discover()`
          // hit a transient `/workers/subdomain` error when zero resources existed). Verify
          // directly against Cloudflare's resource listings whether anything actually remains.
          try {
            const listed = await listInstanceResources(
              deps.fetch,
              config.accountId,
              config.apiToken,
              targetInstance,
              deps.sleep,
              redactor,
            );
            const images = await listRegistryImages(
              deps.wrangler ??
                createNodeCliRunner(join(config.repoRoot, "node_modules/wrangler/bin/wrangler.js")),
              targetInstance,
              { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
            );
            postListingVerified = true;
            finalLeftovers = [...listed, ...images].map((item) => redactor.scrubText(item));
            verifiedClean = finalLeftovers.length === 0;
          } catch (err) {
            postListingError = redactor.scrubText(err instanceof Error ? err.message : String(err));
            verifiedClean = false;
          }
        }

        leftovers = finalLeftovers;

        if (cliClean) {
          checks.push({
            name: "cf_teardown_exit_zero",
            ok: true,
            detail: `exit=${res.code}, ok=true`,
          });
          checks.push({
            name: "no_leftover_resources",
            ok: true,
            detail: "leftovers=0",
          });
        } else if (postListingVerified && finalLeftovers.length === 0) {
          checks.push({
            name: "cf_teardown_verified_empty",
            ok: true,
            detail: `teardown exit=${res.code}, ok=${String(parsed?.ok ?? false)}, post_listing=0 resources${stderrTail ? ` (${stderrTail})` : ""}`,
          });
          checks.push({
            name: "no_leftover_resources",
            ok: true,
            detail: "leftovers=0 (verified by post-listing)",
          });
        } else {
          checks.push({
            name: "cf_teardown_exit_zero",
            ok: false,
            detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}${stderrTail ? ` (${stderrTail})` : ""}`,
          });
          const leftoversKnown =
            postListingVerified || (reportedLeftovers !== null && reportedLeftovers.length > 0);
          checks.push({
            name: "no_leftover_resources",
            ok: leftoversKnown && finalLeftovers.length === 0,
            detail: leftoversKnown
              ? `leftovers=${finalLeftovers.length}`
              : `unverified (${postListingError ?? "no JSON output"})`,
          });
        }

        if (config.statePath) {
          if (verifiedClean) {
            deps.stateStore.remove(config.statePath);
          } else {
            // Keep the instance name so a CI fallback step can retry teardown.
            persistState({
              instance: targetInstance,
              run_id: runId,
              created_at: startedAt.toISOString(),
            });
          }
        }

        return {
          instance: targetInstance,
          attempts,
          teardown_exit_code: res.code,
          deleted_count: Array.isArray(parsed?.deleted) ? parsed.deleted.length : undefined,
          leftovers_count: finalLeftovers.length,
          post_listing_verified: postListingVerified || undefined,
          verificationErrors: postListingVerified
            ? []
            : [
                ...(Array.isArray(parsed?.verificationErrors)
                  ? parsed.verificationErrors.map((error) => redactor.scrubText(String(error)))
                  : []),
                ...(postListingError ? [postListingError] : []),
              ],
          teardown_total_seconds:
            typeof parsed?.total_seconds === "number" ? parsed.total_seconds : undefined,
        };
      });
    } else {
      stages.push(
        skippedStage("cf_teardown", "Tear down disposable instance", "no instance was created"),
      );
    }
  }

  const finishedAt = deps.now();
  const evaluation = evaluateVerdict(stages, leftovers, instanceName !== null);
  const rawReport: E2eReport = {
    schema_version: 1,
    verdict: evaluation.verdict,
    ok: evaluation.ok,
    run_id: runId,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    total_duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    instance: instanceName,
    project: config.project,
    failed_stages: evaluation.failed_stages,
    skipped_stages: evaluation.skipped_stages,
    teardown_ok: evaluation.teardown_ok,
    leftovers,
    stages,
  };

  const scrubbed = redactor.scrubValue(rawReport);
  if (config.reportPath) {
    deps.writeReport(config.reportPath, scrubbed);
  }
  return scrubbed;
}
