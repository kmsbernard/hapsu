import type { CheckableImportSpec } from "@hapsu/harness/import";
import { TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  buildSyntheticPostHogExportLines,
  createPurePostHogImportSpec,
} from "../../harness/services/posthog/import-spec.ts";
import {
  CHECK_D_COST_BASIS,
  estimateCheckDCostUsd,
  formatImportSummaryMarkdown,
  type ImportE2eConfig,
  type ImportE2eDeps,
  type ImportE2eReport,
  runImportE2e,
} from "../src/import-runner.ts";
import { CLI_TAIL_MAX_CHARS, Redactor, scrubCliTail } from "../src/redact.ts";
import type { InstanceStateFile } from "../src/types.ts";

const FAKE_TOKEN = "cf_secret_import_token_12345";
const FAKE_ACCOUNT = "acc_import_1234567890abcdef";
const FAKE_VENDOR_KEY = "phx_fake_read_only_import_key_999";
const FAKE_VENDOR_PROJECT = "999888777";
const FAKE_INSTANCE = "hapsu-importabc123";
const SEED_DAY = "2026-12-05";

async function buildSeededTableRows(projectId: string) {
  const pure = createPurePostHogImportSpec();
  const lines = buildSyntheticPostHogExportLines({
    generatorVersion: "v2",
    seed: "hapsu-seed-v2",
    day: SEED_DAY,
    now: new Date("2026-12-05T12:00:00.000Z"),
  });
  const events: (Record<string, unknown> & { __ingest_ts: string })[] = [];
  const edges: (Record<string, unknown> & { __ingest_ts: string })[] = [];

  for (const line of lines) {
    const out = await pure.normalizeStored(JSON.parse(line), { projectId });
    for (const ev of out.events) {
      events.push({ ...ev, __ingest_ts: ev.received_at });
    }
    for (const ed of out.identityEdges) {
      edges.push({ ...ed, __ingest_ts: ed.received_at });
    }
  }
  return { events, edges };
}

function makeFakeSpec(overrides?: Partial<CheckableImportSpec>): CheckableImportSpec {
  const pure = createPurePostHogImportSpec();
  return {
    ...pure,
    readableDays: () => ({ from: SEED_DAY, to: SEED_DAY }),
    preflightCheckB: async () => ({ ok: true, verdict: "PASS", detail: "ready" }),
    seed: async () => ({ day: SEED_DAY, generatorVersion: "v2", eventCount: 0 }),
    exportDay: async function* () {
      // Not used by Check D (Check D runs remote `hapsu import`).
    },
    resolveSeededCliTarget: () => ({
      extraArgs: [
        "--posthog-project",
        FAKE_VENDOR_PROJECT,
        "--posthog-host",
        "https://us.posthog.com",
      ],
      extraEnv: { POSTHOG_API_KEY: FAKE_VENDOR_KEY },
      redactValues: [FAKE_VENDOR_KEY, FAKE_VENDOR_PROJECT],
    }),
    ...overrides,
  };
}

function mcpRpcResponse(envelope: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

interface HarnessRigOptions {
  readonly approved?: boolean;
  readonly mutateEvents?: (rows: (Record<string, unknown> & { __ingest_ts: string })[]) => void;
  readonly mutateEdges?: (rows: (Record<string, unknown> & { __ingest_ts: string })[]) => void;
  readonly importRunFail?: boolean;
  readonly initFail?: boolean;
  readonly initStderr?: string;
  readonly verifyFail?: boolean;
  readonly rerunAddsEvents?: number;
  readonly rerunAddsEdges?: number;
  readonly stagingLeftovers?: readonly string[];
  readonly teardownLeftovers?: readonly string[];
}

async function createRig(opts: HarnessRigOptions = {}) {
  const project = "import";
  const { events, edges } = await buildSeededTableRows(project);
  opts.mutateEvents?.(events);
  opts.mutateEdges?.(edges);

  let rerunExecuted = false;
  const cliCalls: { args: readonly string[]; env: Readonly<Record<string, string | undefined>> }[] =
    [];
  const persistedStates: (InstanceStateFile | null)[] = [];
  let writtenReport: ImportE2eReport | null = null;
  let clock = Date.parse("2026-12-08T12:00:00.000Z");

  const eventCols = [...TABLES.events.fields.map((f) => f.name), "__ingest_ts"];
  const edgeCols = [...TABLES.identity_edges.fields.map((f) => f.name), "__ingest_ts"];

  const config: ImportE2eConfig = {
    accountId: FAKE_ACCOUNT,
    apiToken: FAKE_TOKEN,
    project,
    repoRoot: "/repo",
    reportPath: "/tmp/import-report.json",
    statePath: "/tmp/import-state.json",
    tableTimeoutMs: 10_000,
    pollIntervalMs: 10,
    importTimeoutMs: 60_000,
    runId: "test-check-d-run",
  };

  const deps: ImportE2eDeps = {
    cli: async (args, runOpts) => {
      cliCalls.push({ args: [...args], env: runOpts.env });
      const cmd = args[0];
      if (cmd === "init") {
        runOpts.onStderrChunk?.(`hapsu init ${FAKE_INSTANCE}\n`);
        if (opts.initFail) {
          return {
            code: 1,
            stdout: JSON.stringify({ ok: false }),
            stderr: opts.initStderr ?? "init failed",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            instance: FAKE_INSTANCE,
            urls: {
              ingest: `https://${FAKE_INSTANCE}-ingest.example.workers.dev`,
              mcp: `https://${FAKE_INSTANCE}-mcp.example.workers.dev`,
            },
            credentials: {
              write_key: "wk_secret_import_e2e",
              mcp_token: "mcp_secret_import_e2e",
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "teardown") {
        const leftovers = opts.teardownLeftovers ?? [];
        return {
          code: leftovers.length === 0 ? 0 : 1,
          stdout: JSON.stringify({
            ok: leftovers.length === 0,
            deleted: ["bucket", "worker"],
            leftovers,
            verificationErrors: [],
          }),
          stderr: "",
        };
      }
      if (cmd === "import") {
        if (args.includes("--verify")) {
          return {
            code: opts.verifyFail ? 1 : 0,
            stdout: JSON.stringify({ ok: !opts.verifyFail, verify: { ok: !opts.verifyFail } }),
            stderr: "",
          };
        }
        if (args.includes("--no-watermark")) {
          rerunExecuted = true;
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        }
        return {
          code: opts.importRunFail ? 1 : 0,
          stdout: JSON.stringify({ ok: !opts.importRunFail }),
          stderr: opts.importRunFail ? `import error using ${FAKE_VENDOR_KEY}` : "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected cli command: ${args.join(" ")}` };
    },
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params?: { name?: string; arguments?: { sql?: string } };
      };
      const sql = body.params?.arguments?.sql ?? "";
      if (sql.startsWith("SELECT COUNT(*)")) {
        if (sql.includes("hapsu.events")) {
          const extra = rerunExecuted ? (opts.rerunAddsEvents ?? 0) : 0;
          return mcpRpcResponse({ ok: true, columns: ["n"], rows: [[events.length + extra]] });
        }
        if (sql.includes("hapsu.identity_edges")) {
          const extra = rerunExecuted ? (opts.rerunAddsEdges ?? 0) : 0;
          return mcpRpcResponse({ ok: true, columns: ["n"], rows: [[edges.length + extra]] });
        }
      }
      if (sql.includes("FROM hapsu.events")) {
        return mcpRpcResponse({
          ok: true,
          columns: eventCols,
          rows: events.map((row) =>
            eventCols.map((c) => {
              const v = row[c];
              return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
            }),
          ),
        });
      }
      if (sql.includes("FROM hapsu.identity_edges")) {
        return mcpRpcResponse({
          ok: true,
          columns: edgeCols,
          rows: edges.map((row) => edgeCols.map((c) => row[c])),
        });
      }
      return mcpRpcResponse({ ok: false, error: { code: "unexpected_sql", message: sql } });
    },
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
    sleep: async () => {},
    log: () => {},
    stateStore: {
      write: (_p, s) => persistedStates.push(s),
      remove: () => persistedStates.push(null),
    },
    writeReport: (_p, r) => {
      writtenReport = r;
    },
    env: {},
    checkApproval: () =>
      opts.approved === false
        ? { ok: false, detail: "No human cost approval in approvals.json" }
        : {
            ok: true,
            detail: "Approved by tester",
            approvedBy: "tester",
            approvedAt: "2026-12-06",
            maxCostUsdPerRun: 1.5,
          },
    listStagingObjects: async () => opts.stagingLeftovers ?? [],
  };

  return { config, deps, cliCalls, persistedStates, getWrittenReport: () => writtenReport };
}

describe("H9 Check D protocol-agnostic import runner (§9.4, §12)", () => {
  it("returns BLOCKED_APPROVAL with zero Cloudflare calls when approval is missing", async () => {
    const rig = await createRig({ approved: false });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("BLOCKED_APPROVAL");
    expect(report.ok).toBe(false);
    expect(report.stages).toEqual([]);
    expect(rig.cliCalls).toEqual([]);
  });

  it("returns BLOCKED_STALE_SEED with zero Cloudflare calls when no closed seeded day exists", async () => {
    const rig = await createRig();
    const spec = makeFakeSpec({
      preflightCheckB: async () => ({
        ok: false,
        verdict: "BLOCKED_STALE_SEED",
        detail: "No closed readable day yet",
      }),
    });
    const report = await runImportE2e(spec, rig.config, rig.deps);
    expect(report.verdict).toBe("BLOCKED_STALE_SEED");
    expect(report.ok).toBe(false);
    expect(rig.cliCalls).toEqual([]);
  });

  it("returns BLOCKED_STALE_SEED_SUSPECTED when Check D fails after seed-age said fresh", async () => {
    const rig = await createRig({
      mutateEvents: (rows) => {
        rows.length = 0;
      },
    });
    const spec = makeFakeSpec({
      preflightCheckB: async () => ({
        ok: true,
        verdict: "PASS",
        detail:
          "seed-age: service=example day=2026-12-05 age_days=3 days_remaining=none horizon_days=3 verdict=PASS",
      }),
    });
    const report = await runImportE2e(spec, rig.config, rig.deps);
    expect(report.verdict).toBe("BLOCKED_STALE_SEED_SUSPECTED");
    expect(report.detail).toContain("BLOCKED_STALE_SEED_SUSPECTED");
    expect(report.detail).not.toContain("horizon unverified");
  });

  it("keeps FAIL, not SUSPECTED, when only a stage that never reads the vendor fails (cf_init, #114)", async () => {
    const rig = await createRig({ initFail: true });
    const spec = makeFakeSpec({
      preflightCheckB: async () => ({
        ok: true,
        verdict: "PASS",
        detail:
          "seed-age: service=example day=2026-12-05 age_days=4 days_remaining=none horizon_days=3 verdict=PASS",
      }),
    });
    const report = await runImportE2e(spec, rig.config, rig.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["cf_init"]);
    expect(report.detail).not.toContain("SUSPECTED");
    expect(report.teardown_ok).toBe(true);
    // An instance name was captured, so resources may exist: the bound is not zero.
    expect(report.instance).toBe(FAKE_INSTANCE);
    expect(report.estimated_cost_usd).toBe(
      estimateCheckDCostUsd(report.total_duration_ms / 1000, true),
    );
    expect(report.estimated_cost_usd).toBeGreaterThan(0);
  });

  it("keeps a bounded, redacted cf_init stderr tail in the report on failure (#114)", async () => {
    const cfLikeToken = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AB";
    const hexSecret = "0123456789abcdef0123456789abcdef0123";
    const noisy = Array.from({ length: 80 }, (_, i) => `progress line ${i}`).join("\n");
    const rig = await createRig({
      initFail: true,
      initStderr: [
        `hapsu init ${FAKE_INSTANCE}`,
        noisy,
        `\u001b[31mError:\u001b[0m deploy failed for accounts/${"f".repeat(32)}/workers`,
        `Authorization: Bearer ${cfLikeToken}`,
        `CF_API_TOKEN=${FAKE_TOKEN} POSTHOG_API_KEY=${FAKE_VENDOR_KEY}`,
        `token phc_abcdefghijklmnop leaked, secret ${hexSecret}`,
        "container image push failed: 503 Service Unavailable",
      ].join("\n"),
    });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    const init = report.stages.find((s) => s.id === "cf_init");
    const tail = String(init?.metrics?.stderr_tail ?? "");
    expect(report.verdict).toBe("FAIL");
    expect(tail).toContain("container image push failed: 503 Service Unavailable");
    expect(tail).toContain("Error: deploy failed for accounts/<account-id>/workers");
    expect(tail).not.toContain("progress line 0\n");
    expect(tail.split("\n").length).toBeLessThanOrEqual(30);
    expect(tail.length).toBeLessThanOrEqual(CLI_TAIL_MAX_CHARS);
    const serialized = JSON.stringify(report);
    for (const secret of [
      cfLikeToken,
      hexSecret,
      FAKE_TOKEN,
      FAKE_VENDOR_KEY,
      "phc_abcdefghijklmnop",
      "\u001b[",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("scrubs every credential form from a CLI tail and redacts before truncating", () => {
    const redactor = new Redactor({ "cf-api-token": "literal_secret_value_42" });
    const out = scrubCliTail(
      [
        "uses literal_secret_value_42 here",
        "X-Auth-Key: 1234567890abcdef",
        'HAPSU_DATA_TOKEN="short1" R2_SECRET_ACCESS_KEY: abc12345',
        "header Bearer abcdefghijklmnopqrstuvwxyz",
        "phx_readonlykey123 and phs_another_key_99",
        `id ${"a1".repeat(20)} end`,
        "plain diagnostic stays",
      ].join("\n"),
      redactor,
    );
    expect(out).toBe(
      [
        "uses <cf-api-token> here",
        "X-Auth-Key: <redacted>",
        'HAPSU_DATA_TOKEN="<redacted>" R2_SECRET_ACCESS_KEY: <redacted>',
        "header Bearer <redacted>",
        "<posthog-key> and <posthog-key>",
        "id <redacted-secret> end",
        "plain diagnostic stays",
      ].join("\n"),
    );
    // A secret straddling the cut is redacted first, so no fragment survives truncation.
    const long = `${"x ".repeat(50)}${"Z".repeat(40)} tail`;
    const cut = scrubCliTail(long, new Redactor(), 30, 40);
    expect(cut.length).toBeLessThanOrEqual(40);
    expect(cut).not.toMatch(/Z{2,}/);
    expect(scrubCliTail("", new Redactor())).toBe("");
  });

  it("estimates the Check D cost upper bound row by row (#75)", () => {
    const rows: readonly [number, boolean, number][] = [
      [0, false, 0],
      [362.2, false, 0],
      [0, true, 0.07],
      // Run 48131106549: 362.2 s -> 2 x (1 vCPU + 6 GiB + 12 GB) x 362.2 s + $0.07.
      [362.2, true, 0.096],
      [60, true, 0.0744],
      // The workflow job limit (35 min) stays far under the $1/run ceiling.
      [35 * 60, true, 0.2206],
      [-5, true, 0.07],
    ];
    for (const [seconds, created, expected] of rows) {
      expect(estimateCheckDCostUsd(seconds, created)).toBe(expected);
    }
  });

  it("records a zero cost estimate when no instance was created (BLOCKED before Cloudflare)", async () => {
    const rig = await createRig({ approved: false });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.estimated_cost_usd).toBe(0);
    expect(report.estimated_cost_basis).toBe(CHECK_D_COST_BASIS);
  });

  it("passes full Check D happy path with 0 leftovers, clean state removal, and redacted secrets", async () => {
    const rig = await createRig();
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);

    expect(report.verdict).toBe("PASS");
    expect(report.ok).toBe(true);
    expect(report.teardown_ok).toBe(true);
    expect(report.leftovers).toEqual([]);
    expect(report.instance).toBe(FAKE_INSTANCE);
    expect(report.approval_ceiling_usd).toBe(1.5);
    expect(report.estimated_cost_usd).toBe(
      estimateCheckDCostUsd(report.total_duration_ms / 1000, true),
    );
    expect(report.estimated_cost_usd).toBeLessThanOrEqual(report.approval_ceiling_usd ?? 0);
    expect(report.estimated_cost_basis).toBe(CHECK_D_COST_BASIS);
    expect(report.stages.map((s) => `${s.id}:${s.status}`)).toEqual([
      "cf_init:pass",
      "wait_tables:pass",
      "import_run:pass",
      "verify_rows:pass",
      "import_verify:pass",
      "import_rerun:pass",
      "cf_teardown:pass",
    ]);
    // State file was written on init and removed on clean teardown.
    expect(rig.persistedStates.at(-1)).toBeNull();
    // Redacted report contains zero raw secrets or account/vendor project IDs.
    const serialized = JSON.stringify(rig.getWrittenReport());
    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(serialized).not.toContain(FAKE_ACCOUNT);
    expect(serialized).not.toContain(FAKE_VENDOR_KEY);
    expect(serialized).not.toContain(FAKE_VENDOR_PROJECT);
    expect(formatImportSummaryMarkdown(report)).toContain("**PASS**");
    expect(formatImportSummaryMarkdown(report)).toContain("Estimated Cost (upper bound):** $0.");
  });

  it("catches a deliberately broken import: missing row (§12)", async () => {
    const rig = await createRig({
      mutateEvents: (rows) => {
        const idx = rows.findIndex((r) => r.event_name === "order_completed");
        if (idx >= 0) rows.splice(idx, 1);
      },
    });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toContain("verify_rows");
    expect(report.teardown_ok).toBe(true);
  });

  it("catches a deliberately broken import: unexpected extra row (§12)", async () => {
    const rig = await createRig({
      mutateEvents: (rows) => {
        const first = rows[0];
        if (!first) throw new Error("expected seeded rows");
        rows.push({ ...first, event_id: "unexpected-extra-event-id" });
      },
    });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toContain("verify_rows");
    expect(report.teardown_ok).toBe(true);
  });

  it("catches a deliberately broken import: missing identity edge (§12)", async () => {
    const rig = await createRig({
      mutateEdges: (rows) => {
        rows.length = 0;
      },
    });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toContain("verify_rows");
    expect(report.teardown_ok).toBe(true);
  });

  it("catches a deliberately broken import: checkTimes violation (__ingest_ts != received_at) (§12)", async () => {
    const rig = await createRig({
      mutateEvents: (rows) => {
        const first = rows[0];
        if (!first) throw new Error("expected seeded rows");
        first.__ingest_ts = "2026-12-06T00:00:00.000Z";
      },
    });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toContain("verify_rows");
    const verifyStage = report.stages.find((s) => s.id === "verify_rows");
    expect(verifyStage?.checks.find((c) => c.name === "time_columns_valid")?.ok).toBe(false);
    expect(report.teardown_ok).toBe(true);
  });

  it("catches cli.verify() failure, rerun adding physical rows, and leftover staging objects (§9.4, §12)", async () => {
    const verifyRig = await createRig({ verifyFail: true });
    const verifyReport = await runImportE2e(makeFakeSpec(), verifyRig.config, verifyRig.deps);
    expect(verifyReport.verdict).toBe("FAIL");
    expect(verifyReport.failed_stages).toContain("import_verify");
    expect(verifyReport.teardown_ok).toBe(true);

    const dupRig = await createRig({ rerunAddsEvents: 1 });
    const dupReport = await runImportE2e(makeFakeSpec(), dupRig.config, dupRig.deps);
    expect(dupReport.verdict).toBe("FAIL");
    expect(dupReport.failed_stages).toContain("import_rerun");
    expect(dupReport.teardown_ok).toBe(true);

    const stagingRig = await createRig({ stagingLeftovers: ["run-1/chunk-0001.ndjson"] });
    const stagingReport = await runImportE2e(makeFakeSpec(), stagingRig.config, stagingRig.deps);
    expect(stagingReport.verdict).toBe("FAIL");
    expect(stagingReport.failed_stages).toContain("import_rerun");
    expect(stagingReport.teardown_ok).toBe(true);
  });

  it("always tears down the disposable instance even when import_run fails", async () => {
    const rig = await createRig({ importRunFail: true });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("FAIL");
    expect(report.failed_stages).toEqual(["import_run"]);
    expect(report.teardown_ok).toBe(true);
    expect(rig.cliCalls.some((c) => c.args[0] === "teardown")).toBe(true);
  });

  it("returns BLOCKED_CREDENTIALS and BLOCKED_ENV (missing CF token) with zero Cloudflare calls, and fails when teardown leaves leftovers (N9)", async () => {
    const credRig = await createRig();
    const credSpec = makeFakeSpec({
      preflightCheckB: async () => ({
        ok: false,
        verdict: "BLOCKED_CREDENTIALS",
        detail: "Missing seeded export API key",
      }),
    });
    const credReport = await runImportE2e(credSpec, credRig.config, credRig.deps);
    expect(credReport.verdict).toBe("BLOCKED_CREDENTIALS");
    expect(credRig.cliCalls).toEqual([]);

    const envRig = await createRig();
    const envReport = await runImportE2e(
      makeFakeSpec(),
      { ...envRig.config, apiToken: "" },
      envRig.deps,
    );
    expect(envReport.verdict).toBe("BLOCKED_ENV");
    expect(envRig.cliCalls).toEqual([]);

    const leftoverRig = await createRig({ teardownLeftovers: ["bucket hapsu-importabc123"] });
    const leftoverReport = await runImportE2e(makeFakeSpec(), leftoverRig.config, leftoverRig.deps);
    expect(leftoverReport.verdict).toBe("FAIL");
    expect(leftoverReport.teardown_ok).toBe(false);
    expect(leftoverReport.leftovers).toEqual(["bucket hapsu-importabc123"]);
  });
});
