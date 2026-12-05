import { spawnSync } from "node:child_process";
import path from "node:path";
import { runCiSummary } from "./ci-summary.ts";
import { runRowsUpdate } from "./rows-update.ts";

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
      "  check [--protocol P] [--sender S] [--fixture F]   Run Level 1 replay, conformance & self-test",
      "  rows update --expect <cols> --reason <text>       Regenerate golden rows under guard (§7.4)",
      "  ci-summary --base <ref>                           Print PR waivers & golden-row change summary",
    ].join("\n"),
  );
}

const [, , cmd, sub, ...rest] = process.argv;

if (cmd === "check") {
  process.exit(runCheck([sub, ...rest].filter((v): v is string => v !== undefined)));
} else if (cmd === "rows" && sub === "update") {
  process.exit(runRowsUpdate(rest));
} else if (cmd === "ci-summary") {
  process.exit(runCiSummary([sub, ...rest].filter((v): v is string => v !== undefined)));
} else {
  printUsage();
  process.exit(cmd ? 1 : 0);
}
