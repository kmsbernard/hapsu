import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CheckableImportSpec } from "@hapsu/harness/import";
import { TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  buildSyntheticMixpanelEngageRecords,
  buildSyntheticMixpanelExportLines,
  createPureMixpanelImportSpec,
  MIXPANEL_DEFAULT_SEED_V1,
} from "../../harness/services/mixpanel/import-spec.ts";
import {
  buildSyntheticPostHogExportLines,
  createPurePostHogImportSpec,
} from "../../harness/services/posthog/import-spec.ts";
import { KNOWN_REMEDIATION_CODES } from "../src/cli-failure.ts";
import type { ImportStageId } from "../src/import-runner.ts";
import {
  CHECK_D_COST_BASIS,
  CHECK_D_COST_BASIS_INVALID_RUNTIME,
  CHECK_D_COST_BASIS_NO_INSTANCE,
  CHECK_D_COST_BASIS_TEARDOWN_INCOMPLETE,
  classifyCheckDVerdict,
  estimateCheckDCost,
  estimateCheckDCostUsd,
  formatImportSummaryMarkdown,
  IMPORT_REQUIRED_STAGES,
  type ImportE2eConfig,
  type ImportE2eDeps,
  type ImportE2eReport,
  runImportE2e,
} from "../src/import-runner.ts";
import {
  CLI_TAIL_MAX_CHARS,
  Redactor,
  scrubCliTail,
  stripTerminalControls,
} from "../src/redact.ts";
import type { InstanceStateFile } from "../src/types.ts";

const FAKE_TOKEN = "cf_secret_import_token_12345";
const FAKE_ACCOUNT = "acc_import_1234567890abcdef";
const FAKE_VENDOR_KEY = "phx_fake_read_only_import_key_999";
const FAKE_VENDOR_PROJECT = "999888777";
const FAKE_INSTANCE = "hapsu-importabc123";
const SEED_DAY = "2026-12-05";
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** Registered in the runner's redactor as the CF token (FAKE_TOKEN) or in unit tests directly. */
const REGISTERED_TOKEN = FAKE_TOKEN;

interface LeakCase {
  readonly name: string;
  readonly input: string;
  /** Synthetic secret material that must not appear in any output. */
  readonly fragments: readonly string[];
  readonly expected?: string;
}

/** The nine credential forms the PR #177 review reproduced, plus wrapped-token variants. */
function credentialLeakCases(): readonly LeakCase[] {
  const t = REGISTERED_TOKEN;
  const head = t.slice(0, 14);
  const rest = t.slice(14);
  return [
    {
      name: "url userinfo",
      input: "fetch https://synthetic-user:synthpass-a1@example.invalid/path",
      fragments: ["synthetic-user", "synthpass-a1"],
      expected: "fetch https://[REDACTED]@example.invalid/path",
    },
    {
      name: "json basic header",
      input: '{"Authorization":"Basic dTpw"}',
      fragments: ["dTpw"],
      expected: '{"Authorization":"<redacted>"}',
    },
    {
      name: "json bearer header",
      input: '{"Authorization":"Bearer short-secret-b2"}',
      fragments: ["short-secret-b2"],
      expected: '{"Authorization":"<redacted>"}',
    },
    {
      name: "bare KEY/PASS/PWD/AUTH",
      input: "KEY=keysecret-c3 PASS=passsecret-c4 PWD=pwdsecret-c5 AUTH=authsecret-c6",
      fragments: ["keysecret-c3", "passsecret-c4", "pwdsecret-c5", "authsecret-c6"],
      expected: "KEY=<redacted> PASS=<redacted> PWD=<redacted> AUTH=<redacted>",
    },
    {
      name: "percent-encoded query key",
      input: "GET https://example.invalid/?%74oken=querysecret-d4&page=2",
      fragments: ["querysecret-d4"],
      expected: "GET https://example.invalid/?%74oken=[REDACTED]&page=2",
    },
    {
      name: "json escaped value",
      input: JSON.stringify({ token: 'first-e5"second-e5\\third-e5' }),
      fragments: ["first-e5", "second-e5", "third-e5"],
      expected: '{"token":"<redacted>"}',
    },
    {
      name: "registered literal split over two lines",
      input: `${head}\n${rest}`,
      fragments: [head, rest],
    },
    {
      name: "registered literal wrapped after Bearer",
      input: `Authorization: Bearer ${head}\n${rest}`,
      fragments: [head, rest],
    },
    {
      name: "unregistered token wrapped after Bearer",
      input: "Bearer wrapsecret-f6\ncontinuation-f7",
      fragments: ["wrapsecret-f6", "continuation-f7"],
    },
    {
      name: "astral emoji before a registered literal split over lines at EOF",
      input: `🔑🔑 note ${head}\n${rest}`,
      fragments: [head, rest],
    },
    {
      name: "astral emoji before a registered literal split by whitespace at EOF",
      input: `🔑 ${head} ${rest}`,
      fragments: [head, rest],
    },
    {
      name: "bearer value wrapped over three lines",
      input: "Authorization: Bearer wrap3-part1\nwrap3-part2\nwrap3-part3",
      fragments: ["wrap3-part1", "wrap3-part2", "wrap3-part3"],
    },
    {
      name: "basic value wrapped over three lines",
      input: "Basic basic3-p1\nbasic3-p2\nbasic3-p3",
      fragments: ["basic3-p1", "basic3-p2", "basic3-p3"],
    },
    {
      name: "bare KEY= value wrapped",
      input: "KEY=keywrap-g1\nkeywrap-g2\nkeywrap-g3",
      fragments: ["keywrap-g1", "keywrap-g2", "keywrap-g3"],
    },
    {
      name: "bare PASS= value wrapped",
      input: "PASS=passwrap-h1\npasswrap-h2",
      fragments: ["passwrap-h1", "passwrap-h2"],
    },
    {
      name: "registered literal split by CSI private mode",
      input: `${head}${ESC}[?25l${rest}`,
      fragments: [head, rest],
    },
    {
      name: "registered literal split by OSC (BEL and ST)",
      input: `${head}${ESC}]0;title${BEL}${rest} ${head}${ESC}]0;t${ESC}\\${rest}`,
      fragments: [head, rest],
    },
  ];
}

type TableRow = Record<string, unknown> & { __ingest_ts: string };

/** Mixpanel rows as a Check D run lands them: the seeded day's events plus its profile snapshot. */
async function buildMixpanelTableRows(projectId: string) {
  const pure = createPureMixpanelImportSpec();
  const opts = {
    generatorVersion: "v1",
    seed: MIXPANEL_DEFAULT_SEED_V1,
    day: SEED_DAY,
    now: new Date(`${SEED_DAY}T12:00:00.000Z`),
  };
  const events: TableRow[] = [];
  const edges: TableRow[] = [];
  for (const line of buildSyntheticMixpanelExportLines(opts)) {
    const out = await pure.normalizeStored(JSON.parse(line), { projectId });
    for (const ev of out.events) events.push({ ...ev, __ingest_ts: ev.received_at });
    for (const ed of out.identityEdges) edges.push({ ...ed, __ingest_ts: ed.received_at });
  }
  // The stager keeps the earliest edge per (from_id, to_id) per day (spec 6.9.mixpanel).
  edges.sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
  const seenPairs = new Set<string>();
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i] as TableRow;
    const pair = JSON.stringify([e.from_id, e.to_id, e.__ingest_ts.slice(0, 10)]);
    if (seenPairs.has(pair)) edges.splice(i--, 1);
    else seenPairs.add(pair);
  }
  // The snapshot also holds an earlier seeded day's profile, as a live seeded project would.
  const earlier = buildSyntheticMixpanelEngageRecords({ ...opts, day: "2026-12-04" });
  for (const line of [...buildSyntheticMixpanelEngageRecords(opts), ...earlier]) {
    const out = await pure.profiles?.normalizeProfile(JSON.parse(line), {
      projectId,
      snapshotDay: SEED_DAY,
    });
    for (const ev of out?.events ?? []) events.push({ ...ev, __ingest_ts: ev.received_at });
  }
  return { events, edges };
}

function makeMixpanelSpec(overrides?: Partial<CheckableImportSpec>): CheckableImportSpec {
  return {
    ...createPureMixpanelImportSpec(),
    readableDays: () => ({ from: SEED_DAY, to: SEED_DAY }),
    preflightCheckB: async () => ({ ok: true, verdict: "PASS", detail: "ready" }),
    seed: async () => ({ day: SEED_DAY, generatorVersion: "v1", eventCount: 0 }),
    exportDay: async function* () {
      // Not used by Check D (Check D runs remote `hapsu import`).
    },
    resolveSeededCliTarget: () => ({
      extraArgs: ["--mixpanel-project", FAKE_VENDOR_PROJECT, "--mixpanel-region", "us"],
      extraEnv: {
        MIXPANEL_SERVICE_ACCOUNT_USERNAME: "fake-sa.user",
        MIXPANEL_SERVICE_ACCOUNT_SECRET: FAKE_VENDOR_KEY,
      },
      redactValues: [FAKE_VENDOR_KEY, FAKE_VENDOR_PROJECT, "fake-sa.user"],
    }),
    ...overrides,
  };
}

async function buildSeededTableRows(
  projectId: string,
  service: "posthog" | "mixpanel" = "posthog",
) {
  if (service === "mixpanel") return buildMixpanelTableRows(projectId);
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
  readonly importRunStderr?: string;
  /** Replaces the failed import's stdout (the CLI's final `--json` object). */
  readonly importRunStdout?: string;
  readonly initFail?: boolean;
  readonly initStderr?: string;
  readonly verifyFail?: boolean;
  readonly rerunAddsEvents?: number;
  readonly rerunAddsEdges?: number;
  /** Profile snapshot rows the rerun adds (copies of the seeded day's profile row). */
  readonly rerunAddsProfileRows?: number;
  /** Replaces the Mixpanel rerun's `output.profiles` summary; `null` leaves it out. */
  readonly rerunProfilesSummary?: Record<string, unknown> | null;
  readonly stagingLeftovers?: readonly string[];
  readonly teardownLeftovers?: readonly string[];
  readonly service?: "posthog" | "mixpanel";
}

/**
 * What `hapsu init` writes to the same project on the run day (`packages/cli/src/cf/init.ts`): one
 * track event over `/v1/track` and one PostHog `$identify` with its identity edge.
 */
function initTrafficRows(projectId: string, receivedAt: string) {
  const base = { project_id: projectId, received_at: receivedAt, __ingest_ts: receivedAt };
  return {
    events: [
      {
        ...base,
        event_id: "init-track",
        event_kind: "track",
        event_name: "hapsu_init_check",
        source_protocol: "segment",
      },
      {
        ...base,
        event_id: "init-identify",
        event_kind: "identify",
        event_name: "$identify",
        source_protocol: "posthog",
      },
    ] as TableRow[],
    edges: [
      {
        ...base,
        from_id: "init-anon",
        to_id: "init-user",
        edge_type: "observed",
        source_protocol: "posthog",
      },
    ] as TableRow[],
  };
}

/** Applies the `source_protocol` and `__ingest_ts` window filters a Check D query carries. */
function applySqlFilters(sql: string, rows: readonly TableRow[]): TableRow[] {
  const protocol = /source_protocol = '([^']+)'/.exec(sql)?.[1];
  const window = /__ingest_ts >= TIMESTAMP '([^']+)' AND __ingest_ts < TIMESTAMP '([^']+)'/.exec(
    sql,
  );
  return rows.filter((r) => {
    if (protocol !== undefined && r.source_protocol !== protocol) return false;
    if (window) {
      const t = Date.parse(r.__ingest_ts);
      if (t < Date.parse(window[1] as string) || t >= Date.parse(window[2] as string)) return false;
    }
    return true;
  });
}

async function createRig(opts: HarnessRigOptions = {}) {
  const project = "import";
  const { events, edges } = await buildSeededTableRows(project, opts.service);
  opts.mutateEvents?.(events);
  opts.mutateEdges?.(edges);
  const init = initTrafficRows(project, "2026-12-08T12:00:05.000Z");
  events.push(...init.events);
  edges.push(...init.edges);

  let rerunExecuted = false;
  const cliCalls: { args: readonly string[]; env: Readonly<Record<string, string | undefined>> }[] =
    [];
  const persistedStates: (InstanceStateFile | null)[] = [];
  const logs: string[] = [];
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
          // A Mixpanel rerun fetches the profiles again and loads them on the snapshot day.
          const summary =
            opts.rerunProfilesSummary !== undefined
              ? opts.rerunProfilesSummary
              : { snapshotDay: SEED_DAY, since: null, fetched: 2, rowsLoaded: 2 };
          const output = opts.service === "mixpanel" && summary ? { profiles: summary } : {};
          return { code: 0, stdout: JSON.stringify({ ok: true, output }), stderr: "" };
        }
        return {
          code: opts.importRunFail ? 1 : 0,
          stdout:
            opts.importRunFail && opts.importRunStdout !== undefined
              ? opts.importRunStdout
              : JSON.stringify({ ok: !opts.importRunFail }),
          stderr: opts.importRunFail
            ? (opts.importRunStderr ?? `import error using ${FAKE_VENDOR_KEY}`)
            : "",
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
          const n = applySqlFilters(sql, events).length + extra;
          return mcpRpcResponse({ ok: true, columns: ["n"], rows: [[n]] });
        }
        if (sql.includes("hapsu.identity_edges")) {
          const extra = rerunExecuted ? (opts.rerunAddsEdges ?? 0) : 0;
          const n = applySqlFilters(sql, edges).length + extra;
          return mcpRpcResponse({ ok: true, columns: ["n"], rows: [[n]] });
        }
      }
      if (sql.startsWith("SELECT source_protocol, event_name, received_at, __ingest_ts FROM")) {
        const cols = ["source_protocol", "event_name", "received_at", "__ingest_ts"];
        const rows = applySqlFilters(sql, events);
        const profileRow = rows.find((r) => r.event_name === "$identify");
        const extra = rerunExecuted && profileRow ? (opts.rerunAddsProfileRows ?? 0) : 0;
        for (let i = 0; i < extra; i++) rows.push(profileRow as TableRow);
        return mcpRpcResponse({
          ok: true,
          columns: cols,
          rows: rows.map((r) => cols.map((c) => r[c])),
        });
      }
      if (sql.includes("FROM hapsu.events")) {
        return mcpRpcResponse({
          ok: true,
          columns: eventCols,
          rows: applySqlFilters(sql, events).map((row) =>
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
          rows: applySqlFilters(sql, edges).map((row) => edgeCols.map((c) => row[c])),
        });
      }
      return mcpRpcResponse({ ok: false, error: { code: "unexpected_sql", message: sql } });
    },
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
    sleep: async () => {},
    log: (line) => logs.push(line),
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

  return {
    config,
    deps,
    cliCalls,
    persistedStates,
    logs,
    getWrittenReport: () => writtenReport,
  };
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

  it("keeps a bounded, redacted cf_init stderr tail in the log and report on failure (#114)", async () => {
    const leaks: readonly LeakCase[] = [
      { name: "registered token", input: "", fragments: [FAKE_TOKEN] },
    ];
    const noisy = Array.from({ length: 80 }, (_, i) => `progress line ${i}`).join("\n");
    const rig = await createRig({
      initFail: true,
      initStderr: [
        `hapsu init ${FAKE_INSTANCE}`,
        noisy,
        `${ESC}[31mError:${ESC}[0m deploy failed for accounts/${"f".repeat(32)}/workers`,
        `Authorization: Bearer ${FAKE_TOKEN}`,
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
    const logText = rig.logs.join("\n");
    expect(logText).toContain("cf_init stderr tail");
    const serialized = JSON.stringify(report);
    for (const surface of [logText, serialized, tail]) {
      expect(surface).not.toContain(ESC);
      for (const fragment of leaks.flatMap((c) => c.fragments)) {
        expect(surface).not.toContain(fragment);
      }
    }
  });

  // Synthetic identifiers no redaction rule knows: a short project ID and a distinct_id.
  const SHORT_PROJECT = "40417";
  const DISTINCT_ID = "dist-x9q2";
  const vendorBody = `{"error":"unknown distinct_id ${DISTINCT_ID} in project ${SHORT_PROJECT}"}`;
  const progressOnlyStderr = [
    "[import] Mixpanel project timezone: UTC (from --mixpanel-timezone)",
    "Checking the service account against Mixpanel and reading recent events for the timezone check (can take a minute on a busy project)...",
    `[import] Fetch time:   unknown (profiles not counted: Mixpanel profile count: HTTP 400 (${vendorBody}))`,
    "[import] Waiting 30s for MIXPANEL_SERVICE_ACCOUNT to reach hapsu-fake-jobs...",
  ].join("\n");

  async function failedImportRun(stdout: string, stderr: string) {
    const rig = await createRig({
      service: "mixpanel",
      importRunFail: true,
      importRunStdout: stdout,
      importRunStderr: stderr,
    });
    const report = await runImportE2e(makeMixpanelSpec(), rig.config, rig.deps);
    expect(report.failed_stages).toEqual(["import_run"]);
    const metrics = report.stages.find((s) => s.id === "import_run")?.metrics ?? {};
    const logText = rig.logs.join("\n");
    for (const surface of [logText, JSON.stringify(report)]) {
      expect(surface).not.toContain(SHORT_PROJECT);
      expect(surface).not.toContain(DISTINCT_ID);
      expect(surface).not.toContain(FAKE_VENDOR_KEY);
      expect(surface).not.toContain(FAKE_TOKEN);
      expect(surface).not.toContain(ESC);
      expect(surface).not.toContain("stderr_tail");
    }
    return { metrics, logText };
  }

  it("keeps only the recognized fields of an errored-instance JSON and stderr step markers", async () => {
    const instanceId = "mixpanel-20261215T170705Z-0a1b2c3d-w4e5f6a7b";
    const { metrics, logText } = await failedImportRun(
      JSON.stringify(
        {
          ok: false,
          status: "errored",
          instance: FAKE_INSTANCE,
          workflow: "hapsu-fake-import",
          instance_id: instanceId,
          error_code: "export_failed",
          error: `stage batch 2026-12-12: [export_failed] Mixpanel export: HTTP 400 (${vendorBody})`,
        },
        null,
        2,
      ),
      progressOnlyStderr,
    );
    expect(metrics.cli_failure).toEqual({
      ok: false,
      status: "errored",
      error_code: "export_failed",
      instance_id: instanceId,
    });
    expect(metrics.stderr_context).toEqual([
      "mixpanel_timezone",
      "mixpanel_probe",
      "notice",
      "secret_propagation_wait",
    ]);
    expect(logText).toContain('import_run failure: {"ok":false,"status":"errored"');
    expect(logText).toContain(
      "stderr steps: mixpanel_timezone > mixpanel_probe > notice > secret_propagation_wait",
    );
  });

  it("keeps the remediation code of a blocker JSON with progress-only stderr", async () => {
    const { metrics } = await failedImportRun(
      JSON.stringify(
        {
          ok: false,
          error: "Mixpanel check failed",
          detail: `Mixpanel export: HTTP 503 (${vendorBody})`,
          remediation: { code: "mixpanel_check_failed", title: "Mixpanel check failed", fix: "x" },
        },
        null,
        2,
      ),
      progressOnlyStderr.split("\n").slice(0, 3).join("\n"),
    );
    expect(metrics.cli_failure).toEqual({ ok: false, remediation_code: "mixpanel_check_failed" });
    expect(metrics.stderr_context).toEqual(["mixpanel_timezone", "mixpanel_probe", "notice"]);
  });

  it("keeps the method, templated path and status of a Cloudflare API error on stderr", async () => {
    const { metrics } = await failedImportRun(
      "",
      [
        progressOnlyStderr.split("\n").slice(0, 3).join("\n"),
        `error: PUT /workers/scripts/hapsu-fake-jobs/secrets: HTTP 500 (internal; ${DISTINCT_ID} ${SHORT_PROJECT}) (after 4 attempts)`,
      ].join("\n"),
    );
    expect(metrics.cli_failure).toBeNull();
    expect(metrics.stderr_context).toEqual([
      "mixpanel_timezone",
      "mixpanel_probe",
      "notice",
      "error PUT /workers/scripts/<id>/secrets HTTP 500",
    ]);
  });

  it("records unrecognized codes, statuses and instance IDs as unrecognized, never their value", async () => {
    const { metrics } = await failedImportRun(
      JSON.stringify({
        ok: false,
        status: DISTINCT_ID,
        error_code: `user_${SHORT_PROJECT}`,
        instance_id: DISTINCT_ID,
        last_status: SHORT_PROJECT,
        remediation: { code: DISTINCT_ID },
        error: `POST /workflows/${DISTINCT_ID}/instances: HTTP 429`,
      }),
      `error: ${vendorBody}\nunexpected ${DISTINCT_ID}\nunexpected ${SHORT_PROJECT}`,
    );
    expect(metrics.cli_failure).toEqual({
      ok: false,
      status: "unrecognized",
      error_code: "unrecognized",
      remediation_code: "unrecognized",
      instance_id: "unrecognized",
      last_status: "unrecognized",
      http: { method: "POST", path: "/workflows/<id>/instances", status: 429 },
    });
    expect(metrics.stderr_context).toEqual(["error", "other x2"]);
    // A passing import keeps no failure summary.
    const ok = await createRig({ service: "mixpanel" });
    const okReport = await runImportE2e(makeMixpanelSpec(), ok.config, ok.deps);
    const okMetrics = okReport.stages.find((s) => s.id === "import_run")?.metrics;
    expect(okMetrics).not.toHaveProperty("cli_failure");
    expect(okMetrics).not.toHaveProperty("stderr_context");
  });

  it("knows every BlockerCode of the CLI as a remediation code", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../packages/cli/src/cf/blockers.ts", import.meta.url)),
      "utf8",
    );
    const union = /export type BlockerCode =([^;]*);/.exec(src)?.[1] ?? "";
    const codes = [...union.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(10);
    expect([...KNOWN_REMEDIATION_CODES].sort()).toEqual([...codes].sort());
  });

  it("redacts every credential form at the end of a failed cf_init stderr, in log and report", async () => {
    for (const c of credentialLeakCases()) {
      const rig = await createRig({
        initFail: true,
        // The case is last, so a secret that ends the stream (EOF) is covered too.
        initStderr: [`hapsu init ${FAKE_INSTANCE}`, "Error: deploy failed", c.input].join("\n"),
      });
      const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
      const init = report.stages.find((s) => s.id === "cf_init");
      const tail = String(init?.metrics?.stderr_tail ?? "");
      expect(tail, c.name).toContain("Error: deploy failed");
      const logText = rig.logs.join("\n");
      expect(logText, c.name).toContain("cf_init stderr tail");
      for (const surface of [logText, JSON.stringify(report), tail]) {
        expect(surface, c.name).not.toContain(ESC);
        for (const fragment of c.fragments) {
          expect(surface, c.name).not.toContain(fragment);
        }
      }
    }
  });

  it("removes every reproduced credential form from a CLI tail (F1 regression rows)", () => {
    const redactor = new Redactor({ "cf-api-token": REGISTERED_TOKEN });
    for (const c of credentialLeakCases()) {
      const out = scrubCliTail(c.input, redactor);
      for (const fragment of c.fragments) {
        expect(out, c.name).not.toContain(fragment);
      }
      if (c.expected !== undefined) expect(out, c.name).toBe(c.expected);
    }
  });

  it("scrubs assignment, header and token forms exactly and redacts before truncating", () => {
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
        "HAPSU_DATA_TOKEN=<redacted> R2_SECRET_ACCESS_KEY: <redacted>",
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

  it("strips every terminal control form before matching", () => {
    const rows: readonly [string, string][] = [
      [`a${ESC}[31mb${ESC}[0m`, "ab"],
      [`a${ESC}[?25lb${ESC}[?25h`, "ab"],
      [`a${ESC}]0;title${BEL}b`, "ab"],
      [`a${ESC}]8;;https://x.invalid${ESC}\\b`, "ab"],
      [`a${ESC}cb`, "ab"],
      [`a${ESC}7b${ESC}8`, "ab"],
      [`a${String.fromCharCode(0x9b)}2Kb`, "ab"],
      [`a\r\nb\rc`, "a\nb\nc"],
      [`a${BEL}${String.fromCharCode(0)}b`, "ab"],
    ];
    for (const [input, expected] of rows) {
      expect(stripTerminalControls(input)).toBe(expected);
    }
  });

  it("models the Check D usage cost row by row, null when unknown (#75)", () => {
    const rows: readonly [number, boolean, boolean, number | null, string][] = [
      [0, false, true, 0, CHECK_D_COST_BASIS_NO_INSTANCE],
      [362.2, false, true, 0, CHECK_D_COST_BASIS_NO_INSTANCE],
      [0, true, true, 0.07, CHECK_D_COST_BASIS],
      // Run 48131106549: 362.2 s -> 2 x (1 vCPU + 6 GiB + 12 GB) x 362.2 s + $0.07.
      [362.2, true, true, 0.096, CHECK_D_COST_BASIS],
      [60, true, true, 0.0744, CHECK_D_COST_BASIS],
      [2100, true, true, 0.2206, CHECK_D_COST_BASIS],
      // Leftovers keep billing after the job: unknown, never a finite number.
      [362.2, true, false, null, CHECK_D_COST_BASIS_TEARDOWN_INCOMPLETE],
      [0, true, false, null, CHECK_D_COST_BASIS_TEARDOWN_INCOMPLETE],
      [Number.NaN, true, true, null, CHECK_D_COST_BASIS_INVALID_RUNTIME],
      [Number.POSITIVE_INFINITY, true, true, null, CHECK_D_COST_BASIS_INVALID_RUNTIME],
      [Number.NEGATIVE_INFINITY, true, true, null, CHECK_D_COST_BASIS_INVALID_RUNTIME],
      [-5, true, true, null, CHECK_D_COST_BASIS_INVALID_RUNTIME],
      [Number.NaN, false, true, null, CHECK_D_COST_BASIS_INVALID_RUNTIME],
    ];
    for (const [seconds, created, teardownOk, usd, basis] of rows) {
      expect(estimateCheckDCost(seconds, created, teardownOk)).toEqual({ usd, basis });
      expect(estimateCheckDCostUsd(seconds, created, teardownOk)).toBe(usd);
    }
    expect(CHECK_D_COST_BASIS).toContain("approximate modeled linear usage cost");
    expect(CHECK_D_COST_BASIS).toContain("not an invoice bound");
    expect(CHECK_D_COST_BASIS).toContain("whole-unit billing rounding");
    expect(CHECK_D_COST_BASIS).toContain("shared monthly account allowances");
    expect(CHECK_D_COST_BASIS).toContain("omits DO active duration");
  });

  it("reports an unknown (null) cost when teardown leaves resources behind", async () => {
    const rig = await createRig({ teardownLeftovers: ["worker:hapsu-importabc123-ingest"] });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.teardown_ok).toBe(false);
    expect(report.estimated_cost_usd).toBeNull();
    expect(report.estimated_cost_basis).toBe(CHECK_D_COST_BASIS_TEARDOWN_INCOMPLETE);
    expect(formatImportSummaryMarkdown(report)).toContain("_unknown_");
  });

  it("records a zero cost estimate when no instance was created (BLOCKED before Cloudflare)", async () => {
    const rig = await createRig({ approved: false });
    const report = await runImportE2e(makeFakeSpec(), rig.config, rig.deps);
    expect(report.estimated_cost_usd).toBe(0);
    expect(report.estimated_cost_basis).toBe(CHECK_D_COST_BASIS_NO_INSTANCE);
  });

  it("classifies every stage row by row under a fresh seed-age line (#114)", () => {
    const fresh =
      "seed-age: service=example day=2026-12-05 age_days=3 days_remaining=none horizon_days=3 verdict=PASS";
    const expected: Record<ImportStageId, string> = {
      cf_init: "FAIL",
      wait_tables: "FAIL",
      import_run: "BLOCKED_STALE_SEED_SUSPECTED",
      verify_rows: "BLOCKED_STALE_SEED_SUSPECTED",
      import_verify: "BLOCKED_STALE_SEED_SUSPECTED",
      import_rerun: "BLOCKED_STALE_SEED_SUSPECTED",
      cf_teardown: "FAIL",
    };
    expect(Object.keys(expected)).toEqual([...IMPORT_REQUIRED_STAGES]);
    for (const id of IMPORT_REQUIRED_STAGES) {
      expect(
        classifyCheckDVerdict({
          ok: false,
          failedStages: [id],
          seedAgeOk: true,
          seedAgeDetail: fresh,
        }),
        id,
      ).toBe(expected[id]);
    }
    const mixed: readonly [readonly ImportStageId[], boolean, string, string][] = [
      [["import_run", "cf_teardown"], true, fresh, "BLOCKED_STALE_SEED_SUSPECTED"],
      [["cf_init", "cf_teardown"], true, fresh, "FAIL"],
      [["verify_rows"], false, fresh, "FAIL"],
      [["verify_rows"], true, "ready", "FAIL"],
      [[], true, fresh, "PASS"],
    ];
    for (const [failedStages, seedAgeOk, seedAgeDetail, verdict] of mixed) {
      expect(
        classifyCheckDVerdict({
          ok: failedStages.length === 0,
          failedStages,
          seedAgeOk,
          seedAgeDetail,
        }),
        failedStages.join("+"),
      ).toBe(verdict);
    }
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
    expect(formatImportSummaryMarkdown(report)).toContain(
      "Modeled Usage Cost (approximate, not an invoice bound):** $0.",
    );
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

  it("passes Mixpanel Check D with events plus a profile snapshot that also holds other profiles", async () => {
    const rig = await createRig({ service: "mixpanel" });
    const report = await runImportE2e(makeMixpanelSpec(), rig.config, rig.deps);
    expect(report.verdict).toBe("PASS");
    const verify = report.stages.find((s) => s.id === "verify_rows");
    expect(verify?.checks.find((c) => c.name === "profile_snapshot_valid")?.ok).toBe(true);
    expect(verify?.metrics).toMatchObject({
      expected_events: 5,
      expected_profiles: 1,
      snapshot_rows: 2,
      other_profiles: 1,
    });
    const importCall = rig.cliCalls.find((c) => c.args[0] === "import" && c.args[1] === "mixpanel");
    expect(importCall?.args).toEqual(
      expect.arrayContaining(["--from", SEED_DAY, "--to", SEED_DAY, "--mixpanel-region", "us"]),
    );
    expect(importCall?.env.MIXPANEL_SERVICE_ACCOUNT_SECRET).toBe(FAKE_VENDOR_KEY);
    const serialized = JSON.stringify(rig.getWrittenReport());
    expect(serialized).not.toContain(FAKE_VENDOR_KEY);
    expect(serialized).not.toContain(FAKE_VENDOR_PROJECT);
  });

  it("counts and asserts imported rows only, leaving out the hapsu init traffic (#282)", async () => {
    for (const service of ["posthog", "mixpanel"] as const) {
      const rig = await createRig({ service });
      const spec = service === "mixpanel" ? makeMixpanelSpec() : makeFakeSpec();
      const sqls: string[] = [];
      const fetchRows = rig.deps.fetch;
      rig.deps = {
        ...rig.deps,
        fetch: async (input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            params?: { arguments?: { sql?: string } };
          };
          sqls.push(body.params?.arguments?.sql ?? "");
          return fetchRows(input, init);
        },
      };
      const report = await runImportE2e(spec, rig.config, rig.deps);
      expect(report.verdict, service).toBe("PASS");
      // Every row and count query of verify_rows and import_rerun selects the imported rows only.
      const rowQueries = sqls.filter(
        (q) =>
          q.includes("FROM hapsu.") &&
          !q.includes("INTERVAL '1 hour'") &&
          !/^SELECT COUNT\(\*\) AS n FROM hapsu.identity_edges$/.test(q),
      );
      // 2 row queries, 2 counts before and after the rerun; Mixpanel adds its profile rows twice.
      expect(rowQueries.length, service).toBe(service === "mixpanel" ? 8 : 6);
      for (const q of rowQueries) {
        expect(q, service).toContain(`source_protocol = '${service}'`);
        expect(q, service).toContain("__ingest_ts >= TIMESTAMP '2026-12-04T00:00:00Z'");
      }
      const rerun = report.stages.find((st) => st.id === "import_rerun");
      const verify = report.stages.find((st) => st.id === "verify_rows");
      if (service === "mixpanel") {
        // 5 seed events + 2 snapshot rows; 1 stored edge. Init adds 2 events and 1 edge, not counted.
        expect(rerun?.metrics).toMatchObject({
          events_before: 7,
          events_after: 7,
          edges_before: 1,
          edges_after: 1,
        });
        expect(verify?.metrics).toMatchObject({
          imported_events: 5,
          imported_edges: 1,
          expected_stored_edges: 1,
        });
        expect(verify?.checks.find((c) => c.name === "stored_identity_edges_exact")).toMatchObject({
          ok: true,
          detail: "expected=1, stored=1, duplicate_pairs=0",
        });
      }
    }
  });

  it("records the rerun's profile counts and fails a rerun that adds a profile row", async () => {
    const clean = await createRig({ service: "mixpanel" });
    const cleanReport = await runImportE2e(makeMixpanelSpec(), clean.config, clean.deps);
    expect(cleanReport.verdict).toBe("PASS");
    const rerun = cleanReport.stages.find((st) => st.id === "import_rerun");
    expect(rerun?.metrics).toMatchObject({
      profiles_fetched: 2,
      profile_rows_loaded: 2,
      profile_rows_before: 2,
      profile_rows_after: 2,
    });
    expect(rerun?.checks.find((c) => c.name === "zero_physical_rows_added_profiles")?.ok).toBe(
      true,
    );

    const added = await createRig({ service: "mixpanel", rerunAddsProfileRows: 1 });
    const addedReport = await runImportE2e(makeMixpanelSpec(), added.config, added.deps);
    expect(addedReport.verdict).toBe("FAIL");
    expect(addedReport.failed_stages).toEqual(["import_rerun"]);
    const check = addedReport.stages
      .find((st) => st.id === "import_rerun")
      ?.checks.find((c) => c.name === "zero_physical_rows_added_profiles");
    expect(check).toMatchObject({
      ok: false,
      detail: "before=2, after=3, fetched=2 (expected >= 1), rows_loaded=2",
    });

    // A rerun whose profile pass fetched nothing, or reported no count, fails even with rows unchanged.
    for (const rerunProfilesSummary of [
      { snapshotDay: SEED_DAY, since: null, fetched: 0, rowsLoaded: 0 },
      { snapshotDay: SEED_DAY, since: null, rowsLoaded: 2 },
      null,
    ]) {
      const vacuous = await createRig({ service: "mixpanel", rerunProfilesSummary });
      const vacuousReport = await runImportE2e(makeMixpanelSpec(), vacuous.config, vacuous.deps);
      const label = JSON.stringify(rerunProfilesSummary);
      expect(vacuousReport.verdict, label).toBe("FAIL");
      expect(vacuousReport.failed_stages, label).toEqual(["import_rerun"]);
      const vacuousCheck = vacuousReport.stages
        .find((st) => st.id === "import_rerun")
        ?.checks.find((c) => c.name === "zero_physical_rows_added_profiles");
      expect(vacuousCheck?.ok, label).toBe(false);
      expect(vacuousCheck?.detail, label).toMatch(
        /^before=2, after=2, fetched=(0|null) \(expected >= 1\)/,
      );
    }

    // A service without a profile snapshot records no profile counts.
    const posthog = await createRig();
    const posthogReport = await runImportE2e(makeFakeSpec(), posthog.config, posthog.deps);
    const posthogRerun = posthogReport.stages.find((st) => st.id === "import_rerun");
    expect(posthogRerun?.metrics).not.toHaveProperty("profiles_fetched");
    expect(posthogRerun?.checks.map((c) => c.name)).not.toContain(
      "zero_physical_rows_added_profiles",
    );
  });

  it("fails Mixpanel Check D on a duplicate stored edge pair or a missing stored edge (#282)", async () => {
    const duplicate = await createRig({
      service: "mixpanel",
      mutateEdges: (rows) => {
        const first = rows[0];
        if (!first) throw new Error("expected the seed edge");
        rows.push({ ...first, event_id: "later-event" });
      },
    });
    const dupReport = await runImportE2e(makeMixpanelSpec(), duplicate.config, duplicate.deps);
    expect(dupReport.verdict).toBe("FAIL");
    const dupCheck = dupReport.stages
      .find((st) => st.id === "verify_rows")
      ?.checks.find((c) => c.name === "stored_identity_edges_exact");
    expect(dupCheck).toMatchObject({
      ok: false,
      detail: "expected=1, stored=2, duplicate_pairs=1",
    });

    const missing = await createRig({
      service: "mixpanel",
      mutateEdges: (rows) => {
        rows.length = 0;
      },
    });
    const missingReport = await runImportE2e(makeMixpanelSpec(), missing.config, missing.deps);
    expect(missingReport.verdict).toBe("FAIL");
    expect(
      missingReport.stages
        .find((st) => st.id === "verify_rows")
        ?.checks.find((c) => c.name === "stored_identity_edges_exact")?.ok,
    ).toBe(false);
  });

  it("asserts distinct_id_kind on every imported Mixpanel seed row: unmerged, merged, wrong (#283)", async () => {
    const userId = `seed-user-${SEED_DAY}`;
    const kindCheck = (report: ImportE2eReport) =>
      report.stages
        .find((st) => st.id === "verify_rows")
        ?.checks.find((c) => c.name === "distinct_id_kind_valid");

    const unmerged = await createRig({ service: "mixpanel" });
    const unmergedReport = await runImportE2e(makeMixpanelSpec(), unmerged.config, unmerged.deps);
    expect(unmergedReport.verdict).toBe("PASS");
    expect(kindCheck(unmergedReport)?.ok).toBe(true);
    expect(
      unmergedReport.stages.find((st) => st.id === "verify_rows")?.metrics?.distinct_id_kinds,
    ).toEqual({
      [`${SEED_DAY}#1`]: "anonymous",
      [`${SEED_DAY}#2`]: "user",
      [`${SEED_DAY}#3`]: "user",
      [`${SEED_DAY}#4`]: "user",
      [`${SEED_DAY}#marker`]: "user",
    });

    const mergeFirst = (rows: TableRow[], patch: Record<string, unknown>) => {
      const row = rows.find((r) => r.event_name === "product_viewed");
      if (!row) throw new Error("expected event #1");
      Object.assign(row, patch);
    };
    const merged = await createRig({
      service: "mixpanel",
      mutateEvents: (rows) =>
        mergeFirst(rows, { distinct_id: userId, user_id: userId, distinct_id_kind: "user" }),
    });
    const mergedReport = await runImportE2e(makeMixpanelSpec(), merged.config, merged.deps);
    expect(mergedReport.verdict).toBe("PASS");
    expect(kindCheck(mergedReport)?.detail).toContain(`${SEED_DAY}#1=user`);

    // The merged ID with the unmerged kind, and a kind no event carries.
    for (const patch of [
      { distinct_id: userId, user_id: userId, distinct_id_kind: "anonymous" },
      { distinct_id_kind: "unknown" },
    ]) {
      const wrong = await createRig({
        service: "mixpanel",
        mutateEvents: (rows) => mergeFirst(rows, patch),
      });
      const wrongReport = await runImportE2e(makeMixpanelSpec(), wrong.config, wrong.deps);
      expect(wrongReport.verdict).toBe("FAIL");
      expect(kindCheck(wrongReport)?.ok).toBe(false);
      expect(kindCheck(wrongReport)?.detail).toContain(`Event "${SEED_DAY}#1"`);
    }
  });

  it("fails Mixpanel Check D when the seeded day's profile is missing or its traits drift", async () => {
    const missing = await createRig({
      service: "mixpanel",
      mutateEvents: (rows) => {
        const idx = rows.findIndex(
          (r) => r.distinct_id === `seed-user-${SEED_DAY}` && r.event_name === "$identify",
        );
        if (idx >= 0) rows.splice(idx, 1);
      },
    });
    const missingReport = await runImportE2e(makeMixpanelSpec(), missing.config, missing.deps);
    expect(missingReport.verdict).toBe("FAIL");
    expect(missingReport.failed_stages).toContain("verify_rows");
    expect(missingReport.teardown_ok).toBe(true);

    const drift = await createRig({
      service: "mixpanel",
      mutateEvents: (rows) => {
        for (const r of rows) {
          if (r.event_name === "$identify") r.traits = { ...(r.traits as object), plan: "free" };
        }
      },
    });
    const driftReport = await runImportE2e(makeMixpanelSpec(), drift.config, drift.deps);
    expect(driftReport.verdict).toBe("FAIL");
    const check = driftReport.stages
      .find((s) => s.id === "verify_rows")
      ?.checks.find((c) => c.name === "profile_snapshot_valid");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("profiles_trait");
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
