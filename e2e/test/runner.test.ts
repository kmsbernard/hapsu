import { describe, expect, it } from "vitest";
import {
  belongsToInstance,
  extractInitInstanceName,
  fetchWithDeadline,
  findWorkflowStepOutput,
  listInstanceResources,
  parseMcpRpcBody,
  parseWorkflowOutput,
} from "../src/clients.ts";
import { Redactor } from "../src/redact.ts";
import { type E2eConfig, type E2eDeps, runE2e } from "../src/runner.ts";
import {
  type E2eReport,
  evaluateVerdict,
  formatSummaryMarkdown,
  type InstanceStateFile,
  REQUIRED_STAGES,
  type StageResult,
} from "../src/types.ts";

const SECRETS = {
  accountId: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
  apiToken: "cf_secret_token_9999999999999999",
  writeKey: "hk_00112233445566778899aabbccddeeff00112233",
  mcpToken: "99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa",
  rotatedMcpToken: "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
};

const INSTANCE = "hapsu-e2eabc123";
const RUN_ID = "20261129t000000z-deadbe";

interface HarnessOverrides {
  initFailAfterName?: boolean;
  initFailAfterNameEmptyStdout?: boolean;
  initFailBeforeName?: boolean;
  ingestStatus?: number;
  visibilityTimeout?: boolean;
  guardBypassed?: boolean;
  /** list_projects answers without the run's project. */
  projectMissing?: boolean;
  ttlTableStatus?: string;
  gdprWorkflowStatus?: "complete" | "errored";
  gdprCompactionRestored?: boolean;
  gdprQueueRemaining?: number;
  quotaSetFail?: boolean;
  keysListWithoutKey?: boolean;
  /** `hapsu keys list` exits 1 with this stderr and no JSON on stdout. */
  keysListStderr?: string;
  /** `hapsu quota set` exits 1 with this `--json` error string. */
  quotaSetError?: string;
  quotaEventStatus?: number;
  /** `hapsu upgrade` exits with this code and `ok: false`. */
  upgradeExitCode?: number;
  /** `hapsu upgrade` reports only these Workers as verified. */
  upgradeVerified?: readonly string[];
  /** The upgrade wiped the Worker secrets and write keys (no --keep-vars). */
  upgradeDropsSecrets?: boolean;
  teardownLeftovers?: string[];
  teardownExitCode?: number;
  teardownEmptyStdout?: boolean;
  teardownTransientOnce?: boolean;
  postListingBuckets?: string[];
  postListingFail?: boolean;
  /** The R2 Data Catalog record left after teardown (status), or a failing read. */
  catalogRecord?: string | "fail" | "envelope409" | "envelope200";
  imageListFail?: boolean;
  images?: string[];
  leakSecretInError?: boolean;
  sseMcpResponse?: boolean;
  rotateExitCode?: number;
  /** The old token keeps working after the rotation (the cutover did not happen). */
  oldTokenStillAccepted?: boolean;
}

function makeHarness(overrides: HarnessOverrides = {}) {
  let clockMs = Date.parse("2026-11-29T19:17:00.000Z");
  const cliCalls: string[][] = [];
  const quotaEvents: unknown[] = [];
  let writeKeysLive = true;
  const stateWrites: InstanceStateFile[] = [];
  let stateRemoved = false;
  let writtenReport: E2eReport | null = null;
  let workflowPolls = 0;
  let teardownCalls = 0;
  /** The MCP Worker's accepted tokens, as MCP_AUTH_TOKENS holds them. */
  let liveMcpTokens = [SECRETS.mcpToken];
  const mcpTokensSeen: string[] = [];

  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const mcpToolRes = (envelope: unknown) => {
    const rpc = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
    };
    if (overrides.sseMcpResponse) {
      return new Response(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return jsonRes(rpc);
  };

  const expectedRows = [
    [
      `e2e-${RUN_ID}-seg-1`,
      "segment",
      "track",
      "e2e_segment_signup",
      `e2e-seg-anon-${RUN_ID}`,
      RUN_ID,
      42,
      null,
    ],
    [
      `e2e-${RUN_ID}-seg-2`,
      "segment",
      "identify",
      "$identify",
      `e2e-seg-user-${RUN_ID}`,
      null,
      null,
      null,
    ],
    [
      `e2e-${RUN_ID}-seg-3`,
      "segment",
      "track",
      "e2e_segment_purchase",
      `e2e-seg-user-${RUN_ID}`,
      RUN_ID,
      99,
      null,
    ],
    [
      `e2e-${RUN_ID}-ph-1`,
      "posthog",
      "track",
      "e2e_posthog_view",
      `e2e-ph-anon-${RUN_ID}`,
      RUN_ID,
      null,
      7,
    ],
    [
      `e2e-${RUN_ID}-ph-2`,
      "posthog",
      "identify",
      "$identify",
      `e2e-ph-user-${RUN_ID}`,
      RUN_ID,
      null,
      null,
    ],
    [
      `e2e-${RUN_ID}-ph-3`,
      "posthog",
      "track",
      "e2e_posthog_action",
      `e2e-ph-user-${RUN_ID}`,
      RUN_ID,
      null,
      null,
    ],
  ];

  const deps: E2eDeps = {
    wrangler: async () =>
      overrides.imageListFail
        ? { code: 1, stdout: "", stderr: "HTTP 403" }
        : {
            code: 0,
            stdout: JSON.stringify(
              (overrides.images ?? []).map((name) => ({ name, tags: ["latest"] })),
            ),
            stderr: "",
          },
    env: {},
    now: () => {
      clockMs += 250;
      return new Date(clockMs);
    },
    sleep: async (ms) => {
      clockMs += ms;
    },
    log: () => {},
    stateStore: {
      write: (_path, state) => {
        stateWrites.push(state);
      },
      remove: () => {
        stateRemoved = true;
      },
    },
    writeReport: (_path, report) => {
      writtenReport = report;
    },
    async cli(args, options) {
      cliCalls.push([...args]);
      if (args[0] === "init") {
        if (overrides.initFailBeforeName) {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, stage: "preflight" }),
            stderr: `preflight failed for ${SECRETS.apiToken} on ${SECRETS.accountId}`,
          };
        }
        options.onStderrChunk?.(`[   0.1s] hapsu init ${INSTANCE} from checkout /repo\n`);
        if (overrides.initFailAfterNameEmptyStdout) {
          return {
            code: 1,
            stdout: "",
            stderr: `[   0.1s] hapsu init ${INSTANCE} from checkout /repo\nerror: GET /workers/subdomain: fetch failed\n`,
          };
        }
        if (overrides.initFailAfterName) {
          const leak = overrides.leakSecretInError
            ? ` token=${SECRETS.apiToken} account=${SECRETS.accountId}`
            : "";
          return {
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              instance: INSTANCE,
              failed_step: "deploy_jobs",
              total_seconds: 12.3,
            }),
            stderr: `error: step "deploy Worker jobs" failed:${leak}\n`,
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            instance: INSTANCE,
            project: "e2e",
            urls: {
              ingest: `https://${INSTANCE}-ingest.example.workers.dev`,
              mcp: `https://${INSTANCE}-mcp.example.workers.dev/mcp`,
            },
            credentials: {
              write_key: SECRETS.writeKey,
              mcp_token: SECRETS.mcpToken,
            },
            total_seconds: 42.5,
          }),
          stderr: `[  42.5s] verify: verified\n`,
        };
      }
      if (args[0] === "mcp-token") {
        expect(args).toEqual([
          "mcp-token",
          "rotate",
          "--name",
          INSTANCE,
          "--account-id",
          SECRETS.accountId,
          "--yes",
          "--json",
        ]);
        if ((overrides.rotateExitCode ?? 0) !== 0) {
          return {
            code: overrides.rotateExitCode ?? 1,
            stdout: JSON.stringify({ ok: false, instance: INSTANCE, error: "boom" }),
            stderr: `hapsu mcp-token rotate failed: boom ${SECRETS.apiToken}\n`,
          };
        }
        liveMcpTokens = overrides.oldTokenStillAccepted
          ? [SECRETS.rotatedMcpToken, SECRETS.mcpToken]
          : [SECRETS.rotatedMcpToken];
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            instance: INSTANCE,
            mcp_token: SECRETS.rotatedMcpToken,
            mcp_url: `https://${INSTANCE}-mcp.example.workers.dev/mcp`,
            verified: true,
            replaced: true,
          }),
          stderr: "",
        };
      }
      if (args[0] === "teardown") {
        teardownCalls++;
        if (overrides.teardownTransientOnce && teardownCalls === 1) {
          return {
            code: 1,
            stdout: "",
            stderr: "error: GET /workers/subdomain: fetch failed\n",
          };
        }
        if (overrides.teardownEmptyStdout) {
          return {
            code: overrides.teardownExitCode ?? 1,
            stdout: "",
            stderr: "error: GET /workers/subdomain: fetch failed\n",
          };
        }
        const leftovers = overrides.teardownLeftovers ?? [];
        const ok = (overrides.teardownExitCode ?? 0) === 0 && leftovers.length === 0;
        return {
          code: overrides.teardownExitCode ?? (leftovers.length > 0 ? 1 : 0),
          stdout: JSON.stringify({
            ok,
            instance: INSTANCE,
            deleted: ["bucket", "workers"],
            leftovers,
            total_seconds: 8.2,
          }),
          stderr: "",
        };
      }
      if (args[0] === "upgrade") {
        const code = overrides.upgradeExitCode ?? 0;
        if (overrides.upgradeDropsSecrets) {
          liveMcpTokens = [];
          writeKeysLive = false;
        }
        const apps = ["ingest", "mcp", "jobs"];
        return {
          code,
          stdout: JSON.stringify({
            ok: code === 0,
            instance: INSTANCE,
            deployed: code === 0 ? apps : [],
            verified: code === 0 ? (overrides.upgradeVerified ?? apps) : [],
          }),
          // A credential intact and one wrapped over two lines.
          stderr:
            code === 0
              ? ""
              : `Upgrade failed: jobs: denied ${SECRETS.apiToken}\ntoken: ${SECRETS.apiToken.slice(0, 16)}\n${SECRETS.apiToken.slice(16)}\n`,
        };
      }
      if (args[0] === "quota" && args[1] === "show") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            instance: INSTANCE,
            daily_bytes: 100_000_000_000,
            hourly_bytes: 12_000_000_000,
          }),
          stderr: "",
        };
      }
      if (args[0] === "quota" && args[1] === "set") {
        if (overrides.quotaSetFail || overrides.quotaSetError !== undefined) {
          const error = overrides.quotaSetError ?? "x";
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false, instance: INSTANCE, error }),
            stderr: `hapsu quota set failed: ${error}\n`,
          };
        }
        const hourly = Number(args[args.indexOf("--hourly") + 1]);
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            instance: INSTANCE,
            before: { daily_bytes: 100_000_000_000, hourly_bytes: 12_000_000_000 },
            after: { daily_bytes: 100_000_000_000, hourly_bytes: hourly },
            dry_run: false,
          }),
          stderr: "",
        };
      }
      if (args[0] === "keys" && args[1] === "list" && overrides.keysListStderr !== undefined) {
        return { code: 1, stdout: "", stderr: overrides.keysListStderr };
      }
      if (args[0] === "keys" && args[1] === "list") {
        const key = overrides.keysListWithoutKey ? "hk_other_key_0123456789" : SECRETS.writeKey;
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            instance: INSTANCE,
            keys: [{ key, key_id: "0".repeat(32), project: "e2e" }],
          }),
          stderr: "",
        };
      }
      if (args[0] === "queue-delete-user") {
        if (args[1] === "list") {
          const remaining = overrides.gdprQueueRemaining ?? 0;
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              requests: Array.from({ length: remaining }, (_, i) => ({ request_id: `req-${i}` })),
              open_batch: null,
            }),
            stderr: "",
          };
        }
        if (args[1] !== "add") throw new Error(`unexpected CLI call: ${args.join(" ")}`);
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            status: "queued",
            request: {
              request_id: "req-e2e-1",
              project_id: "e2e",
              user_id: `e2e-seg-user-${RUN_ID}`,
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected CLI call: ${args.join(" ")}`);
    },
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      // Ingest endpoints
      if (url.endsWith("/v1/batch")) {
        // The quota_keys event: exactly one track, sent with the run's own write key.
        const sent = JSON.parse(String(init?.body ?? "{}")) as {
          writeKey?: string;
          batch?: { type?: string; event?: string }[];
        };
        if (sent.batch?.some((e) => e.event === "e2e_quota_check")) {
          quotaEvents.push(sent);
          const ok =
            sent.writeKey === SECRETS.writeKey &&
            sent.batch.length === 1 &&
            sent.batch[0]?.type === "track";
          const status = ok ? (overrides.quotaEventStatus ?? 200) : 401;
          return jsonRes(status === 200 ? { success: true } : { error: "bad" }, status);
        }
        if (sent.batch?.some((e) => e.event === "e2e_upgrade_check")) {
          const ok = writeKeysLive && sent.writeKey === SECRETS.writeKey;
          return jsonRes(ok ? { success: true } : { error: "bad" }, ok ? 200 : 401);
        }
        const status = overrides.ingestStatus ?? 200;
        if (overrides.leakSecretInError && status !== 200) {
          throw new Error(
            `ingest failed with ${SECRETS.writeKey} and ${SECRETS.apiToken} and ${SECRETS.mcpToken}`,
          );
        }
        return jsonRes(status === 200 ? { success: true } : { error: "bad" }, status);
      }
      if (url.endsWith("/batch/")) {
        return jsonRes({ status: 1 }, 200);
      }

      // MCP endpoint
      if (url.endsWith("/mcp")) {
        const headers = new Headers(init?.headers);
        const bearer = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "tools/call") mcpTokensSeen.push(bearer);
        if (!liveMcpTokens.includes(bearer)) return new Response("unauthorized", { status: 401 });
        if (body.method === "tools/list") {
          return jsonRes({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "run_sql" }] } });
        }
        const tool = body.params?.name;
        const args = body.params?.arguments ?? {};
        if (tool === "get_schema") {
          return mcpToolRes({
            ok: true,
            tool: "get_schema",
            columns: ["table", "column"],
            rows: [
              ["hapsu.events", "__ingest_ts"],
              ["hapsu.events", "distinct_id"],
              ["hapsu.identity_edges", "from_id"],
            ],
            row_count: 3,
            data: { guide: [{ topic: "partition_pruning", text: "bound __ingest_ts" }] },
            query: null,
          });
        }
        if (tool === "get_status") {
          return mcpToolRes({
            ok: true,
            tool: "get_status",
            columns: [
              "table_name",
              "approx_rows",
              "oldest_ingest_ts",
              "latest_ingest_ts",
              "latest_received_at",
            ],
            rows: [
              ["events", 7, "2026-11-29T19:17:00Z", "2026-11-29T19:19:00Z", "2026-11-29T19:17:10Z"],
              [
                "identity_edges",
                2,
                "2026-11-29T19:17:00Z",
                "2026-11-29T19:19:00Z",
                "2026-11-29T19:17:10Z",
              ],
            ],
            row_count: 2,
            query: { bytes_scanned: 2048, files_scanned: 2, elapsed_ms: 120 },
          });
        }
        if (tool === "list_projects") {
          const rows = [
            ["other", 3, "2026-11-01T00:00:00Z", "2026-11-28T00:00:00Z"],
            ...(overrides.projectMissing
              ? []
              : [["e2e", 7, "2026-11-29T19:17:00Z", "2026-11-29T19:19:00Z"]]),
          ];
          return mcpToolRes({
            ok: true,
            tool: "list_projects",
            columns: ["project_id", "approx_rows", "oldest_ingest_ts", "latest_ingest_ts"],
            rows,
            row_count: rows.length,
            query: { bytes_scanned: 1024, files_scanned: 1, elapsed_ms: 60 },
          });
        }
        if (tool === "resolve_identity") {
          const id = String(args.id ?? "");
          const linked = id.includes("-seg-")
            ? [`e2e-seg-user-${RUN_ID}`, `e2e-seg-anon-${RUN_ID}`]
            : [`e2e-ph-user-${RUN_ID}`, `e2e-ph-anon-${RUN_ID}`];
          return mcpToolRes({
            ok: true,
            tool: "resolve_identity",
            columns: ["distinct_id"],
            rows: linked.map((x) => [x]),
            row_count: linked.length,
            data: { distinct_ids: linked },
            query: { bytes_scanned: 512, files_scanned: 1, elapsed_ms: 80 },
          });
        }
        if (tool === "run_sql") {
          const sql = String(args.sql ?? "");
          // Guard test query (no __ingest_ts)
          if (!sql.includes("__ingest_ts") && sql.includes("hapsu.events")) {
            if (overrides.guardBypassed) {
              return mcpToolRes({ ok: true, tool: "run_sql", columns: ["event_id"], rows: [] });
            }
            return mcpToolRes({
              ok: false,
              tool: "run_sql",
              error: {
                code: "guard_rejected",
                message: "missing __ingest_ts range",
                issues: [{ code: "missing_ingest_ts_range", message: "bound __ingest_ts" }],
              },
              query: { sql, stage: "guard" },
            });
          }
          // Visibility poll queries
          if (sql.startsWith("SELECT COUNT(DISTINCT event_id)")) {
            if (overrides.visibilityTimeout) {
              return mcpToolRes({
                ok: true,
                tool: "run_sql",
                columns: ["n"],
                rows: [[0]],
                row_count: 1,
                query: { bytes_scanned: 1024, files_scanned: 1, elapsed_ms: 50 },
              });
            }
            const count = sql.includes("hapsu.identity_edges") ? 2 : 6;
            return mcpToolRes({
              ok: true,
              tool: "run_sql",
              columns: ["n"],
              rows: [[count]],
              row_count: 1,
              query: { bytes_scanned: 1024, files_scanned: 1, elapsed_ms: 50 },
            });
          }
          // Full data check query
          return mcpToolRes({
            ok: true,
            tool: "run_sql",
            columns: [
              "event_id",
              "source_protocol",
              "event_kind",
              "event_name",
              "distinct_id",
              "run_id",
              "amount",
              "count_val",
            ],
            rows: expectedRows,
            row_count: expectedRows.length,
            query: { bytes_scanned: 4096, files_scanned: 1, elapsed_ms: 95 },
          });
        }
      }

      // Cloudflare Workflows REST API
      if (url.includes("/workflows/") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { instance_id?: string };
        return jsonRes({ success: true, result: { id: body.instance_id ?? "wf-id" } });
      }
      if (url.includes("-jobs-ttl/instances/") && method === "GET") {
        const ttlStatus = overrides.ttlTableStatus ?? "noop";
        return jsonRes({
          success: true,
          result: {
            id: `e2e-ttl-${RUN_ID}`,
            status: "complete",
            output: {
              job: "ttl",
              exitCode: 0,
              report: {
                job: "ttl",
                ok: true,
                tables: [
                  { table: "hapsu.events", status: ttlStatus },
                  { table: "hapsu.identity_edges", status: ttlStatus },
                ],
              },
            },
            steps: [{ type: "step", name: "ttl-1", success: true }],
          },
        });
      }
      if (url.includes("-jobs-gdpr/instances/") && method === "GET") {
        workflowPolls++;
        if (workflowPolls === 1) {
          return jsonRes({
            success: true,
            result: {
              id: `e2e-gdpr-${RUN_ID}`,
              status: "running",
              steps: [{ type: "step", name: "plan-1", success: true }],
            },
          });
        }
        const restored = overrides.gdprCompactionRestored ?? true;
        return jsonRes({
          success: true,
          result: {
            id: `e2e-gdpr-${RUN_ID}`,
            status: overrides.gdprWorkflowStatus ?? "complete",
            output: JSON.stringify({
              action: "run",
              batchId: "20261129T192000Z-a1b2c3",
              units: 0,
              status: "finalized",
              finalize: {
                ok: true,
                status: "finalized",
                summary: {
                  requests: 1,
                  units: 0,
                  deferred_partitions: 2,
                  carry_over: true,
                  compaction: {
                    events: { before: "enabled", after: "enabled", restored },
                    identity_edges: { before: "enabled", after: "enabled", restored },
                  },
                },
              },
            }),
            steps: [
              {
                type: "step",
                name: "plan-1",
                success: true,
                output: JSON.stringify({
                  report: { status: "planned", requests: 1, unit_count: 0 },
                }),
              },
              { type: "step", name: "finalize-1", success: true },
            ],
          },
        });
      }

      // Cloudflare resource listing endpoints (post-teardown verification)
      if (url.includes(`/accounts/${SECRETS.accountId}/`) && method === "GET") {
        if (overrides.postListingFail) {
          return jsonRes(
            { success: false, errors: [{ code: 500, message: "upstream down" }] },
            500,
          );
        }
        if (url.includes(`/r2-catalog/${INSTANCE}`)) {
          if (overrides.catalogRecord === "fail")
            return jsonRes({ success: false, errors: [{ code: 10000, message: "denied" }] }, 403);
          if (overrides.catalogRecord === "envelope409")
            return jsonRes({ success: false, errors: [{ code: 1, message: "busy" }] }, 409);
          if (overrides.catalogRecord === "envelope200")
            return jsonRes({ success: false, errors: [{ code: 1, message: "busy" }] }, 200);
          return overrides.catalogRecord
            ? jsonRes({ success: true, result: { status: overrides.catalogRecord } })
            : jsonRes({ success: false, errors: [{ code: 404, message: "not found" }] }, 404);
        }
        if (url.includes("/r2/buckets")) {
          const buckets = (overrides.postListingBuckets ?? ["hapsu-staging"]).map((name) => ({
            name,
          }));
          return jsonRes({ success: true, result: { buckets } });
        }
        if (
          url.includes("/pipelines/v1/") ||
          url.includes("/workers/scripts") ||
          url.includes("/workflows") ||
          url.includes("/containers/applications") ||
          url.includes("/workers/durable_objects/namespaces")
        ) {
          return jsonRes({ success: true, result: [] });
        }
      }

      throw new Error(`unexpected fetch: ${method} ${url}`);
    },
  };

  const config: E2eConfig = {
    accountId: SECRETS.accountId,
    apiToken: SECRETS.apiToken,
    project: "e2e",
    repoRoot: "/repo",
    reportPath: "/tmp/fake-report.json",
    statePath: "/tmp/fake-state.json",
    visibilityTimeoutMs: 5_000,
    pollIntervalMs: 1_000,
    workflowTimeoutMs: 10_000,
    workflowPollMs: 500,
    runId: RUN_ID,
  };

  return {
    config,
    deps,
    cliCalls,
    quotaEvents,
    stateWrites,
    mcpTokensSeen,
    getStateRemoved: () => stateRemoved,
    getWrittenReport: () => writtenReport,
  };
}

function assertNoSecrets(report: E2eReport): void {
  const serialized = JSON.stringify(report);
  const basic = Buffer.from(`${SECRETS.writeKey}:`).toString("base64");
  for (const secret of [
    SECRETS.accountId,
    SECRETS.apiToken,
    SECRETS.writeKey,
    SECRETS.mcpToken,
    SECRETS.rotatedMcpToken,
    basic,
  ]) {
    expect(serialized).not.toContain(secret);
  }
}

describe("runE2e", () => {
  it("runs all 10 stages to PASS, removes state file, and scrubs all secrets from the report", async () => {
    const h = makeHarness({ sseMcpResponse: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("PASS");
    expect(report.ok).toBe(true);
    expect(report.instance).toBe(INSTANCE);
    expect(report.teardown_ok).toBe(true);
    expect(report.leftovers).toEqual([]);
    expect(report.failed_stages).toEqual([]);
    expect(report.skipped_stages).toEqual([]);
    expect(report.stages.map((s) => s.id)).toEqual([...REQUIRED_STAGES]);
    expect(report.stages.every((s) => s.status === "pass")).toBe(true);
    expect(h.getStateRemoved()).toBe(true);
    expect(h.getWrittenReport()).toEqual(report);

    // Ensure cf init used --disposable --label e2e --single-token and teardown targeted only the created instance.
    expect(h.cliCalls[0]).toContain("--disposable");
    expect(h.cliCalls[0]).toContain("--label");
    expect(h.cliCalls[0]).toContain("e2e");
    expect(h.cliCalls[0]).toContain("--single-token");
    const teardownCall = h.cliCalls.find((c) => c[0] === "teardown");
    expect(teardownCall).toContain(INSTANCE);
    expect(teardownCall).toContain("--yes");

    // quota_keys raises the hourly budget above the current one, on the run's own instance only.
    const quotaSet = h.cliCalls.find((c) => c[0] === "quota" && c[1] === "set");
    expect(quotaSet).toEqual([
      "quota",
      "set",
      "--hourly",
      "13000000000",
      "--name",
      INSTANCE,
      "--account-id",
      SECRETS.accountId,
      "--json",
    ]);
    expect(h.cliCalls.some((c) => c[0] === "keys" && c[1] === "list" && c.includes(INSTANCE))).toBe(
      true,
    );
    expect(h.quotaEvents).toHaveLength(1);
    expect(h.quotaEvents[0]).toMatchObject({
      writeKey: SECRETS.writeKey,
      batch: [{ type: "track", event: "e2e_quota_check" }],
    });

    assertNoSecrets(report);
    const md = formatSummaryMarkdown(report);
    expect(md).toContain("**PASS**");
    expect(md).toContain(INSTANCE);
  });

  it("rotates the MCP token on its own instance, then every MCP tool call uses the new token", async () => {
    const h = makeHarness();
    const report = await runE2e(h.config, h.deps);
    expect(report.verdict).toBe("PASS");
    const rotateCall = h.cliCalls.findIndex((c) => c[0] === "mcp-token");
    expect(rotateCall).toBe(1);
    expect(h.cliCalls[rotateCall]).toContain(INSTANCE);
    const stage = report.stages.find((s) => s.id === "mcp_token_rotate");
    expect(stage?.checks.map((c) => [c.name, c.ok])).toEqual([
      ["rotate_exit_zero", true],
      ["rotate_verified", true],
      ["new_token_returned", true],
      ["new_token_200", true],
      ["old_token_401", true],
    ]);
    expect(h.mcpTokensSeen.length).toBeGreaterThan(0);
    expect(new Set(h.mcpTokensSeen)).toEqual(new Set([SECRETS.rotatedMcpToken]));
    assertNoSecrets(report);
  });

  it("fails mcp_token_rotate when the old token still answers, and still tears down", async () => {
    const h = makeHarness({ oldTokenStillAccepted: true });
    const report = await runE2e(h.config, h.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["mcp_token_rotate"]);
    const stage = report.stages.find((s) => s.id === "mcp_token_rotate");
    expect(stage?.checks.find((c) => c.name === "old_token_401")).toMatchObject({
      ok: false,
      detail: "HTTP 200",
    });
    expect(report.skipped_stages).toEqual([
      "ingest",
      "wait_visibility",
      "mcp_checks",
      "quota_keys",
      "cf_upgrade",
      "cleanup_ttl",
      "cleanup_gdpr",
    ]);
    expect(report.teardown_ok).toBe(true);
    assertNoSecrets(report);
  });

  it.each([
    [{ quotaSetFail: true }, "quota_set_raised_hourly"],
    [{ keysListWithoutKey: true }, "keys_list_still_has_key"],
    [{ quotaEventStatus: 429 }, "event_still_accepted"],
  ] as const)("fails quota_keys (%j) but still runs cleanup and teardown", async (o, check) => {
    const h = makeHarness(o);
    const report = await runE2e(h.config, h.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["quota_keys"]);
    const stage = report.stages.find((s) => s.id === "quota_keys");
    expect(stage?.checks.find((c) => !c.ok)?.name).toBe(check);
    expect(report.stages.find((s) => s.id === "cleanup_gdpr")?.status).toBe("pass");
    expect(report.teardown_ok).toBe(true);
    assertNoSecrets(report);
  });

  it("upgrades its own instance after quota_keys and before cleanup", async () => {
    const h = makeHarness();
    const report = await runE2e(h.config, h.deps);
    expect(report.verdict).toBe("PASS");
    const order = h.cliCalls.map((c) => c[0]);
    expect(order.indexOf("upgrade")).toBeGreaterThan(order.lastIndexOf("keys"));
    expect(order.indexOf("upgrade")).toBeLessThan(order.indexOf("queue-delete-user"));
    expect(h.cliCalls.filter((c) => c[0] === "upgrade")).toEqual([
      ["upgrade", "--name", INSTANCE, "--account-id", SECRETS.accountId, "--json"],
    ]);
    const stage = report.stages.find((s) => s.id === "cf_upgrade");
    expect(stage?.checks.map((c) => [c.name, c.ok])).toEqual([
      ["upgrade_exit_zero", true],
      ["upgrade_all_workers_verified", true],
      ["mcp_token_still_200", true],
      ["write_key_still_accepted", true],
    ]);
  });

  it.each([
    [
      { upgradeExitCode: 1 },
      ["upgrade_exit_zero", "upgrade_all_workers_verified", "upgrade_error_detail"],
    ],
    [{ upgradeVerified: ["ingest", "mcp"] }, ["upgrade_all_workers_verified"]],
    [{ upgradeDropsSecrets: true }, ["mcp_token_still_200", "write_key_still_accepted"]],
  ] as const)("fails cf_upgrade (%j) and still tears down", async (o, failed) => {
    const h = makeHarness(o);
    const report = await runE2e(h.config, h.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toContain("cf_upgrade");
    const stage = report.stages.find((s) => s.id === "cf_upgrade");
    expect(stage?.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(failed);
    expect(report.stages.find((s) => s.id === "cleanup_ttl")?.status).not.toBe("skip");
    expect(report.teardown_ok).toBe(true);
    assertNoSecrets(report);
    for (const half of [SECRETS.apiToken.slice(0, 16), SECRETS.apiToken.slice(16)])
      expect(JSON.stringify(report)).not.toContain(half);
  });

  /** The failing check's detail and the serialized report, for a CLI error on either path. */
  const failedDetail = async (path: "json" | "stderr", text: string) => {
    const h = makeHarness(
      path === "json" ? { quotaSetError: text } : { keysListStderr: `progress\n${text}\n` },
    );
    const report = await runE2e(h.config, h.deps);
    assertNoSecrets(report);
    expect(h.getWrittenReport()).toEqual(report);
    const check = path === "json" ? "quota_set_raised_hourly" : "keys_list_still_has_key";
    const found = report.stages
      .find((s) => s.id === "quota_keys")
      ?.checks.find((c) => c.name === check);
    expect(found?.ok).toBe(false);
    return { detail: found?.detail, serialized: JSON.stringify(report) };
  };

  it("a key missing from keys list fails with only the exit code", async () => {
    const h = makeHarness({ keysListWithoutKey: true });
    const report = await runE2e(h.config, h.deps);
    const stage = report.stages.find((s) => s.id === "quota_keys");
    expect(stage?.checks.find((c) => c.name === "keys_list_still_has_key")?.detail).toBe("exit=0");
  });

  const SAMPLE = "hunt3r2-sample";
  const payloads = [
    ["literal JSON", `request={"body":{"password":"${SAMPLE}"}}`],
    [
      "escaped JSON",
      `request={"body":"{\\"password\\":\\"${SAMPLE}\\"}"} \\"pwd\\":\\"${SAMPLE}\\"`,
    ],
    [
      "URL-encoded body",
      `request body=${encodeURIComponent(JSON.stringify({ password: SAMPLE }))}`,
    ],
    ["URL-encoded query", `url=https://x.test/p?d=${encodeURIComponent(`password=${SAMPLE}`)}`],
  ] as const;
  for (const path of ["json", "stderr"] as const) {
    it.each(payloads)(`keeps no part of a %s payload (${path} path)`, async (_kind, payload) => {
      const { detail, serialized } = await failedDetail(
        path,
        `PATCH /accounts/${SECRETS.accountId}/workers/scripts/w/settings: HTTP 400 (10021 invalid) ${payload}`,
      );
      expect(detail).toBe("exit=1: HTTP 400; code 10021");
      expect(serialized).not.toContain(SAMPLE);
      expect(serialized).not.toContain(encodeURIComponent(SAMPLE));
    });

    it(`keeps the HTTP status and Cloudflare code of a long or multiline message (${path} path)`, async () => {
      for (const message of [
        `field description ${"must be a short field description; ".repeat(24)}`,
        "first\nsecond\nthird\nfourth\nfifth",
      ]) {
        const { detail } = await failedDetail(
          path,
          `GET /accounts/x/workers/scripts/w/settings: HTTP 403 (10000 Authentication error: ${message})`,
        );
        expect(detail).toBe("exit=1: HTTP 403; code 10000");
      }
    });

    it.each([
      ["well-formed", "[QuarantineCounters]", "[QuarantineCounters, WriteKeyQuota]"],
      [
        "malformed, with a password",
        `[a], password=${SAMPLE} ${encodeURIComponent(`{"password":"${SAMPLE}"}`)}, [b`,
        `[${encodeURIComponent(SAMPLE)}]`,
      ],
    ] as const)(
      `records only a marker for a %s class-mismatch refusal (${path} path)`,
      async (_kind, live, wanted) => {
        const { detail, serialized } = await failedDetail(
          path,
          `${INSTANCE}-ingest has Durable Object classes ${live}, but this CLI's ingest config declares ${wanted}. Run hapsu upgrade --name ${INSTANCE} first, then try again.`,
        );
        expect(detail).toBe("exit=1: durable object class mismatch");
        expect(serialized).not.toContain(SAMPLE);
        expect(serialized).not.toContain(encodeURIComponent(SAMPLE));
        expect(serialized).not.toContain("QuarantineCounters");
      },
    );

    it(`keeps only a fixed marker when there is no status or code (${path} path)`, async () => {
      const { detail, serialized } = await failedDetail(
        path,
        `token=${SECRETS.apiToken} Bearer ${SECRETS.apiToken} ${"Z".repeat(40)} password=${SAMPLE}`,
      );
      expect(detail).toBe("exit=1: no status or code in CLI output");
      expect(serialized).not.toContain(SAMPLE);
    });
  }

  it("keeps the status of a 429 without a Cloudflare code", async () => {
    const { detail } = await failedDetail(
      "json",
      `GET failed (HTTP 429) token=${SECRETS.apiToken}`,
    );
    expect(detail).toBe("exit=1: HTTP 429");
  });

  it("a failed rotate skips the later stages, still tears down, and redacts the error", async () => {
    const h = makeHarness({ rotateExitCode: 1 });
    const report = await runE2e(h.config, h.deps);
    expect(report.failed_stages).toEqual(["mcp_token_rotate"]);
    expect(h.cliCalls.some((c) => c[0] === "teardown" && c.includes(INSTANCE))).toBe(true);
    expect(h.mcpTokensSeen).toEqual([]);
    assertNoSecrets(report);
  });

  it("still runs cf_teardown when cf_init fails after printing an instance name, and redacts leaked secrets", async () => {
    const h = makeHarness({ initFailAfterName: true, leakSecretInError: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.ok).toBe(false);
    expect(report.instance).toBe(INSTANCE);
    expect(report.failed_stages).toEqual(["cf_init"]);
    expect(report.teardown_ok).toBe(true);
    expect(h.cliCalls.some((c) => c[0] === "teardown" && c.includes(INSTANCE))).toBe(true);
    expect(h.getStateRemoved()).toBe(true);
    assertNoSecrets(report);
  });

  it("skips teardown cleanly when cf_init fails at preflight before any instance name exists", async () => {
    const h = makeHarness({ initFailBeforeName: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.instance).toBeNull();
    expect(report.failed_stages).toEqual(["cf_init"]);
    expect(h.cliCalls.some((c) => c[0] === "teardown")).toBe(false);
    assertNoSecrets(report);
  });

  it("calls cf_teardown even when ingest throws with secrets in the error message", async () => {
    const h = makeHarness({ ingestStatus: 500, leakSecretInError: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["ingest"]);
    expect(report.teardown_ok).toBe(true);
    expect(h.cliCalls.some((c) => c[0] === "teardown" && c.includes(INSTANCE))).toBe(true);
    assertNoSecrets(report);
  });

  it("calls cf_teardown when visibility polling times out", async () => {
    const h = makeHarness({ visibilityTimeout: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["wait_visibility"]);
    expect(report.teardown_ok).toBe(true);
    expect(h.cliCalls.some((c) => c[0] === "teardown" && c.includes(INSTANCE))).toBe(true);
    assertNoSecrets(report);
  });

  it("fails mcp_checks if SQL guard does not reject missing __ingest_ts, while still running cleanup and teardown", async () => {
    const h = makeHarness({ guardBypassed: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["mcp_checks"]);
    expect(report.stages.find((s) => s.id === "cleanup_ttl")?.status).toBe("pass");
    expect(report.stages.find((s) => s.id === "cleanup_gdpr")?.status).toBe("pass");
    expect(report.stages.find((s) => s.id === "cf_teardown")?.status).toBe("pass");
  });

  it("fails mcp_checks if list_projects does not list the run's project (#334)", async () => {
    const h = makeHarness({ projectMissing: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["mcp_checks"]);
    const check = report.stages
      .find((s) => s.id === "mcp_checks")
      ?.checks.find((c) => c.name === "list_projects_includes_project");
    expect(check?.ok).toBe(false);
    expect(report.stages.find((s) => s.id === "cf_teardown")?.status).toBe("pass");
  });

  it("fails cleanup_ttl if a table does not report noop", async () => {
    const h = makeHarness({ ttlTableStatus: "error" });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["cleanup_ttl"]);
    expect(report.teardown_ok).toBe(true);
  });

  it("fails cleanup_gdpr if compaction is not restored or queue is not drained", async () => {
    const h = makeHarness({ gdprCompactionRestored: false, gdprQueueRemaining: 1 });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["cleanup_gdpr"]);
    expect(report.teardown_ok).toBe(true);
  });

  it("fails overall verdict and retains credential-free state file when teardown leaves leftovers", async () => {
    const h = makeHarness({ teardownLeftovers: [`bucket      ${INSTANCE}`] });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.ok).toBe(false);
    expect(report.teardown_ok).toBe(false);
    expect(report.leftovers).toEqual([`bucket      ${INSTANCE}`]);
    expect(report.failed_stages).toEqual(["cf_teardown"]);
    expect(h.getStateRemoved()).toBe(false);
    // Final persisted state keeps only instance name (no credentials) for CI fallback teardown.
    const lastState = h.stateWrites[h.stateWrites.length - 1];
    expect(lastState?.instance).toBe(INSTANCE);
    expect(lastState).not.toHaveProperty("credentials");
    for (const state of h.stateWrites) {
      expect(Object.keys(state).sort()).toEqual(["created_at", "instance", "run_id"]);
      expect(JSON.stringify(state)).not.toContain(SECRETS.writeKey);
      expect(JSON.stringify(state)).not.toContain(SECRETS.mcpToken);
    }
    assertNoSecrets(report);
  });

  it("populates cf_init metrics.instance from stderr and passes cf_teardown when nothing exists in account", async () => {
    // Reproduces the real-account failure: `cf init` throws `GET /workers/subdomain: fetch failed`
    // (empty stdout) after printing the instance name, and `cf teardown` also hits empty stdout
    // exit=1, while post-listing confirms zero resources of that instance exist.
    const h = makeHarness({
      initFailAfterNameEmptyStdout: true,
      teardownEmptyStdout: true,
      postListingBuckets: ["hapsu-staging"],
    });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.instance).toBe(INSTANCE);
    const initStage = report.stages.find((s) => s.id === "cf_init");
    expect(initStage?.status).toBe("fail");
    expect(initStage?.metrics?.instance).toBe(INSTANCE);

    const teardownStage = report.stages.find((s) => s.id === "cf_teardown");
    expect(teardownStage?.status).toBe("pass");
    expect(teardownStage?.metrics?.post_listing_verified).toBe(true);
    expect(teardownStage?.metrics?.attempts).toBe(2);
    expect(report.teardown_ok).toBe(true);
    expect(report.leftovers).toEqual([]);
    expect(report.failed_stages).toEqual(["cf_init"]);
    expect(h.getStateRemoved()).toBe(true);
    assertNoSecrets(report);
  });

  it("fails cf_teardown when teardown exits 1 with empty stdout and post-listing finds leftover resources", async () => {
    const h = makeHarness({
      initFailAfterNameEmptyStdout: true,
      teardownEmptyStdout: true,
      postListingBuckets: ["hapsu-staging", INSTANCE],
    });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.teardown_ok).toBe(false);
    expect(report.leftovers).toEqual([`bucket      ${INSTANCE}`]);
    expect(report.failed_stages).toEqual(["cf_init", "cf_teardown"]);
    const teardownStage = report.stages.find((s) => s.id === "cf_teardown");
    expect(teardownStage?.checks.find((c) => c.name === "no_leftover_resources")?.ok).toBe(false);
    expect(h.getStateRemoved()).toBe(false);
    assertNoSecrets(report);
  });

  it("fails cf_teardown when teardown exits 1 with empty stdout and post-listing also fails", async () => {
    const h = makeHarness({
      initFailAfterNameEmptyStdout: true,
      teardownEmptyStdout: true,
      postListingFail: true,
    });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("FAIL");
    expect(report.teardown_ok).toBe(false);
    expect(report.failed_stages).toEqual(["cf_init", "cf_teardown"]);
    const noLeftoverCheck = report.stages
      .find((s) => s.id === "cf_teardown")
      ?.checks.find((c) => c.name === "no_leftover_resources");
    expect(noLeftoverCheck?.ok).toBe(false);
    expect(noLeftoverCheck?.detail).toContain("unverified");
    expect(h.getStateRemoved()).toBe(false);
    assertNoSecrets(report);
  });

  it.each(["denied", "leftover"])(
    "keeps recovery state when registry verification is %s",
    async (mode) => {
      const h = makeHarness({
        teardownExitCode: 1,
        teardownEmptyStdout: true,
        imageListFail: mode === "denied",
        images: mode === "leftover" ? [`${INSTANCE}-jobs-jobscontainer`] : [],
      });
      const report = await runE2e(h.config, h.deps);
      expect(report.teardown_ok).toBe(false);
      expect(h.getStateRemoved()).toBe(false);
      const teardown = report.stages.find((s) => s.id === "cf_teardown");
      expect(teardown?.checks.find((c) => c.name === "no_leftover_resources")?.ok).toBe(false);
      if (mode === "denied")
        expect(teardown?.metrics?.verificationErrors).toEqual([
          expect.stringContaining("registry images"),
        ]);
      else expect(report.leftovers).toEqual([`image       ${INSTANCE}-jobs-jobscontainer:latest`]);
    },
  );

  it("checks that the run's own R2 Data Catalog record is gone after teardown (#351)", async () => {
    const h = makeHarness();
    const report = await runE2e(h.config, h.deps);
    const check = report.stages
      .find((s) => s.id === "cf_teardown")
      ?.checks.find((c) => c.name === "catalog_record_removed");
    expect(check).toEqual({
      name: "catalog_record_removed",
      ok: true,
      detail: "GET r2-catalog/<bucket>: no record",
    });
    expect(report.verdict).toBe("PASS");
  });

  it.each([
    ["inactive", "record still there (status inactive)"],
    ["fail", "unverified"],
    ["envelope409", "unverified (HTTP 409 busy)"],
    ["envelope200", "unverified (HTTP 200 busy)"],
  ] as const)("fails cf_teardown when the catalog record is %s", async (catalogRecord, detail) => {
    const h = makeHarness({ catalogRecord });
    const report = await runE2e(h.config, h.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["cf_teardown"]);
    const check = report.stages
      .find((s) => s.id === "cf_teardown")
      ?.checks.find((c) => c.name === "catalog_record_removed");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain(detail);
    // Resources are gone, so no fallback teardown state is kept for the record alone.
    expect(h.getStateRemoved()).toBe(true);
    assertNoSecrets(report);
  });

  it("retries cf_teardown once on transient empty-stdout failure and passes directly when retry succeeds", async () => {
    const h = makeHarness({ teardownTransientOnce: true });
    const report = await runE2e(h.config, h.deps);

    expect(report.verdict).toBe("PASS");
    expect(report.teardown_ok).toBe(true);
    const teardownStage = report.stages.find((s) => s.id === "cf_teardown");
    expect(teardownStage?.metrics?.attempts).toBe(2);
    expect(teardownStage?.metrics?.post_listing_verified).toBeUndefined();
    expect(h.getStateRemoved()).toBe(true);
  });
});

describe("belongsToInstance & listInstanceResources", () => {
  it("follows R2 cursors through an empty page and finds a later instance bucket", async () => {
    const cursors: (string | null)[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/r2/buckets")) {
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        return Response.json({
          success: true,
          result: { buckets: cursor === "last page" ? [{ name: INSTANCE }] : [] },
          result_info: {
            cursor: cursor === null ? "empty page" : cursor === "empty page" ? "last page" : "",
          },
        });
      }
      return Response.json({ success: true, result: [] });
    };
    const found = await listInstanceResources(
      fetchImpl,
      SECRETS.accountId,
      SECRETS.apiToken,
      INSTANCE,
      async () => {},
      new Redactor({}),
    );
    expect(found).toEqual([`bucket      ${INSTANCE}`]);
    expect(cursors).toEqual([null, "empty page", "last page"]);
  });

  it("aborts a slow HTTP request before its 80ms completion", async () => {
    let completed = false;
    const slow: typeof fetch = (_input, init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          completed = true;
          resolve(new Response());
        }, 80);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    await expect(fetchWithDeadline(slow, "https://example.test", {}, 5)).rejects.toThrow(
      /timeout/i,
    );
    expect(completed).toBe(false);
  });
  it("matches only resources belonging to the exact disposable instance", () => {
    expect(belongsToInstance(INSTANCE, INSTANCE)).toBe(true);
    expect(belongsToInstance(`${INSTANCE}-ingest`, INSTANCE)).toBe(true);
    expect(belongsToInstance("hapsu_e2eabc123_events_stream", INSTANCE)).toBe(true);
    expect(belongsToInstance(`${INSTANCE}4`, INSTANCE)).toBe(false);
    expect(belongsToInstance("hapsu-ingest-staging", INSTANCE)).toBe(false);
    expect(belongsToInstance("hapsu-p2-abc123", INSTANCE)).toBe(false);
  });

  it("lists matching resources across all Cloudflare resource types while ignoring foreign ones", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      const ok = (result: unknown) =>
        new Response(JSON.stringify({ success: true, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (url.includes("/r2/buckets")) {
        return ok({ buckets: [{ name: INSTANCE }, { name: "hapsu-staging" }] });
      }
      if (url.includes("/pipelines/v1/streams")) {
        return ok([{ name: "hapsu_e2eabc123_events_stream" }, { name: "events_stream" }]);
      }
      if (url.includes("/pipelines/v1/sinks")) return ok([]);
      if (url.includes("/pipelines/v1/pipelines")) return ok([]);
      if (url.includes("/workers/scripts")) {
        return ok([{ id: `${INSTANCE}-ingest` }, { id: "hapsu-ingest-staging" }]);
      }
      if (url.includes("/workflows")) {
        return ok([{ name: `${INSTANCE}-jobs-ttl` }, { name: "hapsu-jobs-ttl-staging" }]);
      }
      if (url.includes("/workers/durable_objects/namespaces")) {
        return ok([
          {
            id: "ns-1",
            name: `${INSTANCE}-jobs_JobsContainer`,
            script: `${INSTANCE}-jobs`,
          },
          {
            id: "ns-2",
            name: "hapsu-ingest-staging_WriteKeyQuota",
            script: "hapsu-ingest-staging",
          },
        ]);
      }
      if (url.includes("/containers/applications")) {
        return ok([
          { id: "app-1", name: "cleanup-app", durable_objects: { namespace_id: "ns-1" } },
          { id: "app-2", name: "staging-app", durable_objects: { namespace_id: "ns-2" } },
        ]);
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const found = await listInstanceResources(
      fakeFetch,
      SECRETS.accountId,
      SECRETS.apiToken,
      INSTANCE,
      async () => {},
      new Redactor(),
    );
    expect(found).toEqual([
      `bucket      ${INSTANCE}`,
      "stream      hapsu_e2eabc123_events_stream",
      `worker      ${INSTANCE}-ingest`,
      `workflow    ${INSTANCE}-jobs-ttl`,
      `do-namespace ${INSTANCE}-jobs_JobsContainer`,
      "container   cleanup-app",
    ]);
  });
});

describe("evaluateVerdict & helpers", () => {
  const passStage = (id: (typeof REQUIRED_STAGES)[number]): StageResult => ({
    id,
    label: id,
    status: "pass",
    duration_ms: 100,
    checks: [{ name: "ok", ok: true }],
  });

  it("requires every stage to pass and zero leftovers for PASS", () => {
    const allPass = REQUIRED_STAGES.map(passStage);
    expect(evaluateVerdict(allPass, [], true)).toEqual({
      verdict: "PASS",
      ok: true,
      failed_stages: [],
      skipped_stages: [],
      teardown_ok: true,
    });

    // Missing a required stage fails.
    const missingOne = allPass.filter((s) => s.id !== "cleanup_gdpr");
    const vMissing = evaluateVerdict(missingOne, [], true);
    expect(vMissing.verdict).toBe("FAIL");
    expect(vMissing.skipped_stages).toEqual(["cleanup_gdpr"]);

    // Leftovers fail even if stage status says pass.
    const vLeft = evaluateVerdict(allPass, ["bucket hapsu-e2eabc123"], true);
    expect(vLeft.verdict).toBe("FAIL");
    expect(vLeft.teardown_ok).toBe(false);
  });

  it("extracts disposable instance name from cf init stderr", () => {
    expect(extractInitInstanceName("[   0.0s] hapsu init hapsu-e2ez9a1b2 from checkout")).toBe(
      "hapsu-e2ez9a1b2",
    );
    expect(extractInitInstanceName("hapsu init hapsu-e2e-z9a1b2")).toBeNull();
    expect(extractInitInstanceName("hapsu init hapsu-prodz9a1b2")).toBeNull();
  });

  it("parses both plain JSON and SSE MCP RPC responses", () => {
    expect(parseMcpRpcBody('{"jsonrpc":"2.0","result":{"ok":1}}')).toEqual({
      jsonrpc: "2.0",
      result: { ok: 1 },
    });
    expect(parseMcpRpcBody('event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n')).toEqual({
      jsonrpc: "2.0",
      id: 1,
    });
  });

  it("parses workflow outputs and finds steps with Cloudflare numeric suffixes", () => {
    expect(parseWorkflowOutput('{"status":"finalized"}')).toEqual({ status: "finalized" });
    expect(parseWorkflowOutput({ status: "finalized" })).toEqual({ status: "finalized" });
    expect(
      findWorkflowStepOutput(
        {
          steps: [
            { type: "step", name: "plan-1", output: '{"report":{"requests":1}}' },
            { type: "sleep", name: "wait" },
          ],
        },
        "plan",
      ),
    ).toEqual({ report: { requests: 1 } });
  });
});
