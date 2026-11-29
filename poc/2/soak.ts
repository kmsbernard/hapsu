// PoC 2 soak harness: one command to start, one to resume, one to verify and write the report.
//
//   node --experimental-transform-types --no-warnings poc/2/soak.ts start [--short] [--set k=v ...]
//   node --experimental-transform-types --no-warnings poc/2/soak.ts resume --run-dir <dir>
//   node --experimental-transform-types --no-warnings poc/2/soak.ts verify --run-dir <dir> [--out <dir>]
//   node --experimental-transform-types --no-warnings poc/2/soak.ts all [--short]   # start, wait, verify
//
// Inputs come from the environment only (README "Inputs"); nothing secret is written to disk.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BasinSqlClient } from "../../apps/mcp/src/sql/basin.ts";
import type { QueryEngine } from "../../apps/mcp/src/sql/engine.ts";
import { envInputs, makeConfig, type RunConfig, redact, secretValues } from "./lib/config.ts";
import { Generator } from "./lib/generator.ts";
import { newRunId } from "./lib/ids.ts";
import { Ledger, readLedger } from "./lib/ledger.ts";
import { pipelineMetrics, readTail, workerMetrics } from "./lib/metrics.ts";
import { reconcile } from "./lib/reconcile.ts";
import { reportJson, reportMarkdown } from "./lib/report.ts";
import { RunState } from "./lib/state.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const STATE_ROOT = join(REPO_ROOT, "poc", ".state", "p2");
const inputs = envInputs();
const secrets = secretValues(inputs);
const log = (line: string) => console.log(redact(line, secrets));

interface Args {
  command: string;
  short: boolean;
  runDir: string | null;
  out: string | null;
  noSql: boolean;
  set: Record<string, unknown>;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: argv[0] ?? "",
    short: false,
    runDir: null,
    out: null,
    noSql: false,
    set: {},
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--short") args.short = true;
    else if (a === "--no-sql") args.noSql = true;
    else if (a === "--run-dir") args.runDir = resolve(argv[++i] ?? "");
    else if (a === "--out") args.out = resolve(argv[++i] ?? "");
    else if (a === "--set") {
      const [k, ...rest] = (argv[++i] ?? "").split("=");
      const raw = rest.join("=");
      let value: unknown = raw;
      try {
        value = JSON.parse(raw);
      } catch {
        // A plain string.
      }
      if (k) args.set[k] = value;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function engine(): QueryEngine | null {
  if (!inputs.accountId || !inputs.sqlToken || !inputs.bucket) return null;
  return new BasinSqlClient({
    accountId: inputs.accountId,
    bucket: inputs.bucket,
    token: inputs.sqlToken,
  });
}

function need(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function loadState(runDir: string): RunState {
  const { records, badLines } = readLedger(join(runDir, "ledger.jsonl"));
  if (records.length === 0) throw new Error(`no ledger in ${runDir}`);
  if (badLines > 1) log(`[p2] warning: ${badLines} unreadable ledger lines`);
  return RunState.fromRecords(records);
}

async function runGenerator(runDir: string, state: RunState): Promise<"complete" | "interrupted"> {
  const ledger = new Ledger(join(runDir, "ledger.jsonl"));
  try {
    const sql = engine();
    if (!sql) log("[p2] no SQL credentials: freshness probes are sent but not polled");
    return await new Generator(state, ledger, {
      runDir,
      inputs,
      engine: sql,
      log,
      repoRoot: REPO_ROOT,
    }).run();
  } finally {
    ledger.close();
  }
}

async function start(args: Args): Promise<string> {
  const runId = newRunId();
  const runDir = args.runDir ?? join(STATE_ROOT, runId);
  mkdirSync(runDir, { recursive: true });
  if (existsSync(join(runDir, "ledger.jsonl")))
    throw new Error(`${runDir} already holds a run: use resume`);
  const config = makeConfig({
    runId,
    mode: args.short ? "short" : "full",
    startedAt: Date.now(),
    ingestUrl: need("P2_INGEST_URL", inputs.ingestUrl),
    sendfailUrl: inputs.sendfailUrl ?? null,
    projectId: need("P2_PROJECT_ID", inputs.projectId),
    namespace: inputs.namespace ?? "hapsu",
    overrides: args.set as Partial<RunConfig>,
  });
  need("P2_WRITE_KEY", inputs.writeKey);
  writeFileSync(join(runDir, "run.json"), `${JSON.stringify(config, null, 2)}\n`);
  const ledger = new Ledger(join(runDir, "ledger.jsonl"));
  ledger.append({ t: "run", at: config.startedAt, config });
  ledger.close();
  log(`[p2] run ${runId} (${config.mode}, ${config.durationS} s) in ${runDir}`);
  log(
    `[p2] resume with: node --experimental-transform-types --no-warnings poc/2/soak.ts resume --run-dir ${runDir}`,
  );
  const result = await runGenerator(runDir, loadState(runDir));
  log(`[p2] generator ${result}`);
  return runDir;
}

async function resumeRun(args: Args): Promise<string> {
  const runDir = need("--run-dir", args.runDir ?? undefined);
  const state = loadState(runDir);
  if (state.completed()) {
    log("[p2] run already complete: nothing to resume");
    return runDir;
  }
  const c = state.config as RunConfig;
  const now = Date.now();
  const ledger = new Ledger(join(runDir, "ledger.jsonl"));
  const resume = {
    t: "resume" as const,
    at: now,
    eSeq: state.next.e,
    elapsedMs: now - c.startedAt,
  };
  ledger.append(resume);
  ledger.close();
  state.apply(resume);
  log(
    `[p2] resuming ${c.runId} at t=${Math.round(resume.elapsedMs / 1000)} s, ${state.unfinished().length} open requests`,
  );
  const result = await runGenerator(runDir, state);
  log(`[p2] generator ${result}`);
  return runDir;
}

async function verify(args: Args, runDirIn?: string): Promise<number> {
  const runDir = runDirIn ?? need("--run-dir", args.runDir ?? undefined);
  const state = loadState(runDir);
  const c = state.config as RunConfig;
  const endMs = state.lastRecordAt;
  if (Date.now() < endMs + c.lateMarginS * 1000) {
    log(
      `[p2] warning: verifying less than ${c.lateMarginS} s after the last request; late rows may count as missing`,
    );
  }
  const sql = args.noSql ? null : engine();
  let recon = null;
  let reconError: string | null = sql
    ? null
    : "SQL 자격 증명 없음 (CF_ACCOUNT_ID, P2_SQL_TOKEN, P2_BUCKET)";
  if (sql) {
    const windows = [
      ...state.deploys
        .filter((d) => d.phase === "start")
        .map((d) => {
          const end = state.deploys.find((e) => e.phase === "end" && e.index === d.index);
          return { label: `deploy ${d.index}`, startMs: d.at, endMs: (end?.at ?? d.at) + 60_000 };
        }),
      ...state.faults
        .filter((f) => f.phase === "start" && f.kind === "send_failure")
        .map((f) => {
          const end = state.faults.find((e) => e.phase === "end" && e.index === f.index);
          return {
            label: `send_failure ${f.index}`,
            startMs: f.at,
            endMs: (end?.at ?? f.at) + 60_000,
          };
        }),
    ];
    try {
      recon = await reconcile(state, sql, { windows });
    } catch (err) {
      reconError = redact(String(err), secrets);
    }
  }
  const startMs = c.startedAt;
  const cf =
    inputs.accountId && inputs.apiToken
      ? { accountId: inputs.accountId, token: inputs.apiToken }
      : null;
  const workers =
    cf && inputs.workerScript && !args.noSql
      ? await workerMetrics(cf, inputs.workerScript, startMs, endMs).catch((e) => ({
          available: false,
          errors: [redact(String(e), secrets)],
          hours: [],
        }))
      : null;
  const pipelines =
    cf && !args.noSql
      ? await pipelineMetrics(cf, inputs.pipelineIds, startMs, endMs + 10 * 60_000).catch((e) => ({
          available: false,
          errors: [redact(String(e), secrets)],
          userErrors: {},
          userErrorsTotal: 0,
          decodeErrors: 0,
          recordsIn: 0,
          recordsWritten: 0,
          uncompressedBytesWritten: 0,
          pipelines: [],
        }))
      : null;
  const tail = readTail(join(runDir, "tail.jsonl"), c.projectId);
  const json = reportJson({
    state,
    recon,
    reconError,
    tail,
    workers,
    pipelines,
    generatedAt: new Date(),
  });
  const outDir = args.out ?? (c.mode === "full" ? join(REPO_ROOT, "poc", "2") : runDir);
  mkdirSync(outDir, { recursive: true });
  const text = redact(JSON.stringify(json, null, 2), secrets);
  writeFileSync(join(outDir, "report.json"), `${text}\n`);
  writeFileSync(join(outDir, "report.md"), redact(reportMarkdown(JSON.parse(text)), secrets));
  const v = json.verdict as { code: string; failed_checks: string[] };
  log(
    `[p2] verdict ${v.code} (${v.failed_checks.join(", ") || "no failed checks"}); wrote ${outDir}/report.{json,md}`,
  );
  return v.code.startsWith("GO") || v.code === "REHEARSAL_OK" ? 0 : 1;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case "start":
      await start(args);
      return 0;
    case "resume":
      await resumeRun(args);
      return 0;
    case "verify":
      return verify(args);
    case "all": {
      const runDir = await start(args);
      const state = loadState(runDir);
      if (!state.completed()) return 1;
      const c = state.config as RunConfig;
      const waitMs = state.lastRecordAt + c.lateMarginS * 1000 - Date.now();
      if (waitMs > 0 && !args.noSql) {
        log(`[p2] waiting ${Math.round(waitMs / 1000)} s (late margin) before verifying`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
      return verify(args, runDir);
    }
    default:
      console.error(
        readFileSync(fileURLToPath(import.meta.url), "utf8")
          .split("\n")
          .slice(0, 8)
          .join("\n"),
      );
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(redact(String(err instanceof Error ? (err.stack ?? err.message) : err), secrets));
    process.exit(1);
  },
);
