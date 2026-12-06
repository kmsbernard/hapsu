import { spawnSync } from "node:child_process";
import path from "node:path";
import { runSeedCommand } from "../import/seed.ts";
import { runCiSummary } from "./ci-summary.ts";
import { runDrift } from "./drift.ts";
import { runInventory } from "./inventory.ts";
import { runPreflight } from "./preflight.ts";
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
      "  preflight [--json] [--templates]                  Check tools, state dir, credentials, and 6-cell grid readiness",
      "  verify <service> ingest|import [--level 1|2|3]    Uniform verification entry point (§1)",
      "  check [--protocol P] [--sender S] [--fixture F]   Run Level 1 replay, conformance & self-test",
      "  inventory <protocol> [--json]                     Show wire JSON key paths & normalized column fill rates",
      "  record <protocol> [sender] [--mode payloads|faults] [--upstream stub|worker]  Record SDK or webhook traffic to Format 2",
      "  seed <service> [--dry-run] [--force] [--print-launchd]  Deliver one deterministic UTC day slice to the seeded project (§9.2)",
      "  drift [--protocol P] [--sender S] [--check-versions-only] [--json] [--out-json PATH]  Check SDK versions & normalized drift (§11)",
      "  rows update --expect <cols> --reason <text>       Regenerate golden rows under guard (§7.4)",
      "  ci-summary --base <ref>                           Print PR waivers & golden-row change summary",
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
  if (cmd === "drift") return await runDrift(subAndRest);
  if (cmd === "rows" && sub === "update") return runRowsUpdate(rest);
  if (cmd === "ci-summary") return runCiSummary(subAndRest);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printUsage();
    return 0;
  }

  printUsage();
  return 1;
}

process.exit(await main());
