import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attributedScenario,
  buildScenario,
  type CheckResult,
  deliver,
  FULL_PERSONS,
  limitationReasons,
  QUALITY_RENDERERS,
  QUESTIONS,
  type QualityDump,
  type Question,
  type QuestionContext,
  type Row,
  sameRows,
} from "../quality/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export type Outcome = "PASS" | "FAIL" | "KNOWN_GAP" | "GAP_CLOSED" | "NOT_RUN";

export interface QuestionOutcome {
  readonly id: string;
  readonly title: string;
  readonly outcome: Outcome;
  readonly got?: readonly Row[] | undefined;
  readonly want: readonly Row[];
  readonly note?: string | undefined;
}

export interface ProtocolReport {
  readonly protocol: string;
  readonly persons: number;
  readonly requests: number;
  readonly rowChecks: readonly CheckResult[];
  readonly questions: readonly QuestionOutcome[];
}

export interface EvaluatedQueryResult {
  readonly rows?: readonly Row[];
  readonly error?: string;
}

/**
 * Classifies one evaluated SQL question against the simulation ground truth (`question.expected`).
 * When a protocol-limitation `knownGap` declares `expectedUnderLimitation`, disagreement with
 * ground truth is classified as `KNOWN_GAP` ONLY when the SQL result equals that constrained
 * prediction; arbitrary wrong answers are `FAIL`.
 *
 * The identity situations no protocol can show (`identity-limitation.ts`: a phone kept without a
 * reset, a browser linked by the backend alone on PostHog) are predicted for every question the
 * same way: the expectation (or the protocol-limitation prediction) recomputed on the scenario
 * rewritten to the person each row is attributed to. A wrong answer equal to that is
 * `KNOWN_GAP`; any other wrong answer is `FAIL`.
 */
export function classifyQuestionOutcome(
  question: Question,
  ctx: QuestionContext,
  result: EvaluatedQueryResult | undefined,
): QuestionOutcome {
  const want = question.expected(ctx);
  if (!result) return { id: question.id, title: question.title, outcome: "NOT_RUN", want };
  const right = result.rows !== undefined && sameRows(result.rows, want);
  const gap =
    question.knownGap && (question.knownGap.protocols?.includes(ctx.protocol) ?? true)
      ? question.knownGap
      : undefined;

  // Tried only when neither the truth nor a protocol limitation alone explains the answer.
  const limited = attributedScenario(ctx.scenario, ctx.traits);
  const matchesProtocolGap =
    result.rows !== undefined &&
    gap?.expectedUnderLimitation !== undefined &&
    sameRows(result.rows, gap.expectedUnderLimitation(ctx));
  let identityGap: string | undefined;
  if (!right && !matchesProtocolGap && result.rows !== undefined && limited !== ctx.scenario) {
    const limitedCtx: QuestionContext = { ...ctx, scenario: limited };
    const predicted = gap?.expectedUnderLimitation
      ? gap.expectedUnderLimitation(limitedCtx)
      : question.expected(limitedCtx);
    if (sameRows(result.rows, predicted)) {
      identityGap = [
        ...limitationReasons(ctx.scenario, ctx.traits),
        ...(gap?.expectedUnderLimitation
          ? [`protocol limitation (${gap.task}): ${gap.reason}`]
          : []),
      ].join("; ");
    }
  }

  let outcome: Outcome;
  if (result.rows === undefined) {
    // A query that does not run is a failure even where a wrong answer is expected.
    outcome = "FAIL";
  } else if (identityGap !== undefined) {
    outcome = "KNOWN_GAP";
  } else if (gap) {
    if (gap.expectedUnderLimitation) {
      if (right) {
        outcome = "PASS";
      } else {
        const constrained = gap.expectedUnderLimitation(ctx);
        outcome = sameRows(result.rows, constrained) ? "KNOWN_GAP" : "FAIL";
      }
    } else {
      outcome = right ? "GAP_CLOSED" : "KNOWN_GAP";
    }
  } else {
    outcome = right ? "PASS" : "FAIL";
  }

  const note =
    result.error ??
    (identityGap !== undefined
      ? identityGap
      : outcome === "KNOWN_GAP"
        ? `${gap?.expectedUnderLimitation ? "protocol limitation" : "work plan"} (${gap?.task}): ${gap?.reason}`
        : outcome === "GAP_CLOSED"
          ? `answers correctly now: remove knownGap (${gap?.task}) from harness/quality/questions.ts`
          : outcome === "FAIL" && gap?.expectedUnderLimitation && result.rows !== undefined
            ? `disagrees with both simulation truth and bounded ${gap.task} protocol limitation`
            : undefined);

  return { id: question.id, title: question.title, outcome, got: result.rows, want, note };
}

/** Computes the CLI exit code (0=pass/bounded-known-gap, 1=fail/gap-closed, 2=SQL not run). */
export function computeQualityExitCode(
  reports: readonly ProtocolReport[],
  flags: {
    readonly replayFailed?: boolean;
    readonly missingDump?: boolean;
    readonly evaluatorFailed?: boolean;
  } = {},
): number {
  const outcomes = reports.flatMap((r) => r.questions.map((q) => q.outcome));
  const rowFailures = reports.flatMap((r) =>
    r.rowChecks.filter((c) => c.outcome === "FAIL" || c.outcome === "GAP_CLOSED"),
  );
  const failed =
    Boolean(flags.replayFailed) ||
    Boolean(flags.missingDump) ||
    Boolean(flags.evaluatorFailed) ||
    rowFailures.length > 0 ||
    outcomes.some((o) => o === "FAIL" || o === "GAP_CLOSED");
  const notRun = outcomes.some((o) => o === "NOT_RUN");
  return failed ? 1 : notRun ? 2 : 0;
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
    const batches = deliver(scenario, renderer.delivery);
    const ctx: QuestionContext = {
      protocol: renderer.protocol,
      projectId: renderer.projectId,
      scenario,
      traits: renderer.traits,
      batches,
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
    const questions = QUESTIONS.map((q) => classifyQuestionOutcome(q, ctx, results.get(q.id)));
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
  const code = computeQualityExitCode(reports, {
    replayFailed: replay.status !== 0,
    missingDump,
    evaluatorFailed,
  });
  const failed = code === 1;
  const notRun = outcomes.some((o) => o === "NOT_RUN");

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
