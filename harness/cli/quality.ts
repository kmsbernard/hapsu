import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildScenario,
  type CheckResult,
  FULL_PERSONS,
  QUALITY_RENDERERS,
  QUESTIONS,
  type QualityDump,
  type Row,
  sameRows,
} from "../quality/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

type Outcome = "PASS" | "FAIL" | "KNOWN_GAP" | "GAP_CLOSED" | "NOT_RUN";

interface QuestionOutcome {
  readonly id: string;
  readonly title: string;
  readonly outcome: Outcome;
  readonly got?: readonly Row[] | undefined;
  readonly want: readonly Row[];
  readonly note?: string | undefined;
}

interface ProtocolReport {
  readonly protocol: string;
  readonly persons: number;
  readonly requests: number;
  readonly rowChecks: readonly CheckResult[];
  readonly questions: readonly QuestionOutcome[];
}

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx === -1 ? undefined : args[idx + 1];
}

const brief = (value: unknown): string => {
  const text = JSON.stringify(value);
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
};

/**
 * `pnpm harness quality [--protocol P] [--persons N] [--seed N] [--out DIR] [--json]`
 *
 * Replays the simulated app through the real Worker for each protocol, takes the stored rows
 * out, runs the documented SQL over them and compares the answers with the simulation
 * (harness/quality/README.md). Exit: 0 all answers right, 1 a wrong answer or a closed known
 * gap, 2 the SQL part could not run (`uv` missing): reported as not run, never as passed.
 */
export function runQuality(args: readonly string[]): number {
  const protocol = flag(args, "--protocol");
  const persons = Number(flag(args, "--persons") ?? FULL_PERSONS);
  const seedArg = flag(args, "--seed");
  const outDir = path.resolve(
    flag(args, "--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-quality-")),
  );
  const json = args.includes("--json");
  const renderers = QUALITY_RENDERERS.filter((r) => !protocol || r.protocol === protocol);
  if (renderers.length === 0 || !Number.isInteger(persons) || persons < 20) {
    console.error(
      `Unknown protocol or bad --persons (at least 20). Protocols: ${QUALITY_RENDERERS.map((r) => r.protocol).join(", ")}`,
    );
    return 1;
  }
  for (const r of renderers)
    fs.rmSync(path.join(outDir, r.protocol), { recursive: true, force: true });

  const replay = spawnSync(
    "pnpm",
    ["--filter", "@hapsu/ingest", "exec", "vitest", "run", "test/quality-scenario.test.ts"],
    {
      cwd: REPO_ROOT,
      stdio: json ? "ignore" : "inherit",
      env: {
        ...process.env,
        QUALITY_OUT_DIR: outDir,
        QUALITY_PERSONS: String(persons),
        ...(seedArg ? { QUALITY_SEED: seedArg } : {}),
        ...(protocol ? { QUALITY_PROTOCOL: protocol } : {}),
      },
    },
  );

  const uv = spawnSync("uv", ["--version"], { stdio: "ignore" });
  const haveUv = uv.status === 0;
  const scenario = buildScenario({ persons, ...(seedArg ? { seed: Number(seedArg) } : {}) });
  const reports: ProtocolReport[] = [];
  let missingDump = false;
  let evaluatorFailed = false;

  for (const renderer of renderers) {
    const dir = path.join(outDir, renderer.protocol);
    const runFile = path.join(dir, "run.json");
    if (!fs.existsSync(runFile)) {
      missingDump = true;
      continue;
    }
    const run = JSON.parse(fs.readFileSync(runFile, "utf8")) as QualityDump;
    const ctx = {
      protocol: renderer.protocol,
      projectId: renderer.projectId,
      scenario,
      traits: renderer.traits,
    };
    const queries = QUESTIONS.map((q) => ({ id: q.id, sql: q.sql(ctx) }));
    fs.writeFileSync(path.join(dir, "queries.json"), JSON.stringify(queries, null, 1));

    let results = new Map<string, { rows?: Row[]; error?: string }>();
    fs.rmSync(path.join(dir, "results.json"), { force: true });
    if (haveUv) {
      const evaluated = spawnSync(
        "uv",
        ["run", "-q", "--script", path.join(REPO_ROOT, "harness/quality/evaluate.py"), dir],
        { cwd: REPO_ROOT, stdio: ["ignore", "inherit", "inherit"] },
      );
      if (evaluated.status === 0) {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, "results.json"), "utf8")) as {
          id: string;
          rows?: Row[];
          error?: string;
        }[];
        results = new Map(parsed.map((r) => [r.id, r]));
      } else {
        evaluatorFailed = true;
      }
    }
    const questions = QUESTIONS.map((q): QuestionOutcome => {
      const want = q.expected(ctx);
      const result = results.get(q.id);
      if (!result) return { id: q.id, title: q.title, outcome: "NOT_RUN", want };
      const right = result.rows !== undefined && sameRows(result.rows, want);
      const gap =
        q.knownGap && (q.knownGap.protocols?.includes(renderer.protocol) ?? true)
          ? q.knownGap
          : undefined;
      // A query that does not run is a failure even where a wrong answer is expected.
      const outcome: Outcome =
        result.rows === undefined
          ? "FAIL"
          : gap
            ? right
              ? gap.protocolLimitation
                ? "PASS"
                : "GAP_CLOSED"
              : "KNOWN_GAP"
            : right
              ? "PASS"
              : "FAIL";
      const note =
        result.error ??
        (outcome === "KNOWN_GAP"
          ? `${gap?.protocolLimitation ? "protocol limitation" : "work plan"} (${gap?.task}): ${gap?.reason}`
          : outcome === "GAP_CLOSED"
            ? `answers correctly now: remove knownGap (${gap?.task}) from harness/quality/questions.ts`
            : undefined);
      return { id: q.id, title: q.title, outcome, got: result.rows, want, note };
    });
    reports.push({
      protocol: renderer.protocol,
      persons: run.persons,
      requests: run.requests,
      rowChecks: run.rowChecks,
      questions,
    });
  }

  const outcomes = reports.flatMap((r) => r.questions.map((q) => q.outcome));
  const rowChecksAll = reports.flatMap((r) => r.rowChecks);
  const rowFailures = rowChecksAll.filter(
    (c) => c.outcome === "FAIL" || c.outcome === "GAP_CLOSED",
  );
  const rowKnownGaps = rowChecksAll.filter((c) => c.outcome === "KNOWN_GAP");
  const failed =
    replay.status !== 0 ||
    missingDump ||
    evaluatorFailed ||
    rowFailures.length > 0 ||
    outcomes.some((o) => o === "FAIL" || o === "GAP_CLOSED");
  const notRun = outcomes.some((o) => o === "NOT_RUN");
  const code = failed ? 1 : notRun ? 2 : 0;

  fs.writeFileSync(
    path.join(outDir, "report.json"),
    `${JSON.stringify({ code, reports }, null, 2)}\n`,
  );
  if (json) {
    console.log(JSON.stringify({ code, outDir, reports }, null, 2));
    return code;
  }
  for (const report of reports) {
    console.log(
      `\n=== ${report.protocol}: ${report.persons} persons, ${report.requests} requests ===`,
    );
    console.log("Stored rows (no SQL):");
    for (const c of report.rowChecks) {
      console.log(`  [${c.outcome}] ${c.id} ${c.title}`);
      if (c.outcome === "FAIL" || c.outcome === "KNOWN_GAP") {
        console.log(`         got ${brief(c.got)}\n         want ${brief(c.want)}`);
      }
      if (c.note) console.log(`         ${c.note}`);
    }
    console.log("Questions (documented SQL on the stored rows):");
    for (const q of report.questions) {
      console.log(`  [${q.outcome}] ${q.id} ${q.title}`);
      if (q.outcome === "FAIL" || q.outcome === "KNOWN_GAP") {
        console.log(`         got ${brief(q.got)}\n         want ${brief(q.want)}`);
      }
      if (q.note) console.log(`         ${q.note}`);
    }
  }
  const count = (o: Outcome) => outcomes.filter((x) => x === o).length;
  console.log(
    `\nQuestions: ${count("PASS")} pass, ${count("FAIL")} fail, ${count("KNOWN_GAP")} known gap, ${count("GAP_CLOSED")} gap closed, ${count("NOT_RUN")} not run. Row checks failed: ${rowFailures.length}, known gap: ${rowKnownGaps.length}.`,
  );
  if (missingDump)
    console.log("FAIL: the replay produced no rows for a protocol (see the test output above).");
  if (evaluatorFailed) console.log("FAIL: harness/quality/evaluate.py did not finish (see above).");
  if (notRun && !failed) {
    console.log("BLOCKED_ENV: `uv` is not installed, so the SQL questions were not run.");
  }
  console.log(`Rows, queries and results: ${outDir}`);
  return code;
}
