import { spawnSync } from "node:child_process";
import path from "node:path";
import { runSeedCommand } from "../import/seed.ts";
import { runSeedAge } from "../import/seed-age.ts";
import { runCiSummary } from "./ci-summary.ts";
import { runDrift } from "./drift.ts";
import { runInventory } from "./inventory.ts";
import { runMeasureCommand } from "./measure-mixpanel.ts";
import { runPreflight } from "./preflight.ts";
import { runQuality } from "./quality.ts";
import { runQualityBasin } from "./quality-basin.ts";
import { runRecordCommand } from "./record.ts";
import { runRowsUpdate } from "./rows-update.ts";
import { runVerify } from "./verify.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function runCheck(args: readonly string[]): number {
  const protocol = parseFlag(args, "--protocol");
  const sender = parseFlag(args, "--sender");
  const fixture = parseFlag(args, "--fixture");
  const res = spawnSync(
    "pnpm",
    [
      "--filter",
      "@hapsu/ingest",
      "exec",
      "vitest",
      "run",
      "test/harness-replay.test.ts",
      "test/harness-conformance.test.ts",
      "test/harness-selftest.test.ts",
    ],
    {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        ...(protocol ? { HARNESS_FILTER_PROTOCOL: protocol } : {}),
        ...(sender ? { HARNESS_FILTER_SENDER: sender } : {}),
        ...(fixture ? { HARNESS_FILTER_FIXTURE: fixture } : {}),
      },
    },
  );
  return res.status ?? 1;
}

function printUsage(): void {
  console.log(
    [
      "Usage: pnpm harness <command> [options]",
      "",
      "Commands:",
      "  preflight [--json] [--templates]",
      "      Check tools, state dir, credentials, and 6-cell grid readiness",
      "  verify <service> ingest|import [--level 1|2|3] [--mode observe|diff] [--out-json PATH]",
      "      Uniform verification entry point (§1). Exit: 0=PASS/OBSERVED, 1=FAIL, 2=BLOCKED/UNAVAILABLE",
      "  check [--protocol P] [--sender S] [--fixture F]",
      "      Run Level 1 replay (Layers 1-3), manifest conformance & §12 self-test",
      "  inventory <protocol|service> [--json] [--refresh-sample --from YYYY-MM-DD --to YYYY-MM-DD --limit N]",
      "      Show wire JSON key paths, normalized column fill rates, and sample shape inventory",
      "  record <protocol> [sender] [--mode payloads|faults] [--upstream stub|worker]",
      "         [--out DIR] [--port N] [--profiles LIST] [--scenario NAME] [--tls|--no-tls]",
      "         [--interactive|--unattended] [--timeout SEC]",
      "      Record SDK or webhook traffic to Format 2 fixtures",
      "  seed <service> [--dry-run] [--allow-midnight] [--force] [--print-launchd]",
      "      Deliver one deterministic UTC day slice to the seeded project (§9.2)",
      "  seed-age [--service NAME] [--json] [--out PATH]",
      "      Print seed age. An unverified horizon prints 'horizon unverified'. Exit: 0=PASS, 2=BLOCKED_STALE_SEED",
      "  seed-age observe --seed-age-json PATH --report PATH --log PATH",
      "      Append one Check D observation (seed day, age, PASS|FAIL) to the log",
      "  measure mixpanel-import [--confirm-live] [--only STEPS] [--out PATH] [--markdown]",
      "      Mixpanel import measurements on mixpanel/scratch (design remote-mixpanel-import §3.8).",
      "      Prints the plan unless --confirm-live. Exit: 0=observed, 1=usage, 2=not run or blocked",
      "  drift [--protocol P] [--sender S] [--candidate-dir DIR] [--baseline-dir DIR]",
      "        [--record-scratch] [--same-pin] [--mode payloads|faults] [--profiles LIST]",
      "        [--no-worker-replay] [--check-versions-only] [--json] [--markdown] [--out-json PATH]",
      "      Check SDK versions, scratch re-recordings, scenario coverage & Worker replay drift (§11)",
      "  rows update --reason <text> [--expect <col1,col2>] [--first-gen] [--protocol P]",
      "      Regenerate golden .rows.json snapshots under per-fixture guard (§7.4)",
      "  quality [--protocol P] [--persons N] [--seed N] [--out DIR] [--json]",
      "      Analysis quality: replay a simulated app, answer product questions with the documented SQL,",
      "      compare with the simulation (harness/quality/README.md). Exit: 0=PASS, 1=FAIL, 2=SQL not run",
      "  quality-basin replay --ingest-url URL --out DIR --confirm-live [--protocol P] [--persons N]",
      "  quality-basin query --out DIR [--protocol P] [--guide PATH]",
      "      Live: the quality questions and the SQL guide's queries on Basin SQL vs DuckDB over the same",
      "      rows (issue #67). Exit: 0=engines agree, 1=discrepancy or failed step, 2=not run",
      "  ci-summary [--base <ref>]",
      "      Print PR waiver deltas & golden-row change summary (default base: origin/main)",
      "",
      "Docs: harness/README.md · docs/designs/protocol-verification-harness.md",
    ].join("\n"),
  );
}

async function main(): Promise<number> {
  const [, , cmd, sub, ...rest] = process.argv;
  const subAndRest = [sub, ...rest].filter((v): v is string => v !== undefined);

  if (cmd === "preflight") return runPreflight(subAndRest);
  if (cmd === "verify") return await runVerify(subAndRest);
  if (cmd === "check") return runCheck(subAndRest);
  if (cmd === "inventory") return await runInventory(subAndRest);
  if (cmd === "record") return await runRecordCommand(subAndRest);
  if (cmd === "seed") return await runSeedCommand(subAndRest);
  if (cmd === "seed-age") return runSeedAge(subAndRest);
  if (cmd === "measure") return await runMeasureCommand(subAndRest);
  if (cmd === "drift") return await runDrift(subAndRest);
  if (cmd === "rows" && sub === "update") return runRowsUpdate(rest);
  if (cmd === "quality") return runQuality(subAndRest);
  if (cmd === "quality-basin") return await runQualityBasin(subAndRest);
  if (cmd === "ci-summary") return runCiSummary(subAndRest);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printUsage();
    return 0;
  }

  printUsage();
  return 1;
}

process.exit(await main());
