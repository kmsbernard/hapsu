#!/usr/bin/env node
/**
 * CLI entrypoint for the Hapsu nightly staging E2E run.
 *
 * Usage:
 *   pnpm --filter @hapsu/e2e e2e
 *   node e2e/src/run.ts [--report <path>] [--state-file <path>] [--project <id>]
 *                       [--visibility-timeout <s>] [--workflow-timeout <s>]
 */

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { CheckableImportSpec } from "@hapsu/harness/import";
import { BUILTIN_SERVICES } from "@hapsu/harness/services";
import { createNodeCliRunner } from "./clients.ts";
import { formatImportSummaryMarkdown, runImportE2e } from "./import-runner.ts";
import { defaultStateStore, defaultWriteReport, runE2e } from "./runner.ts";
import { formatSummaryMarkdown } from "./types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const CLI_PATH = join(REPO_ROOT, "packages", "cli", "dist", "hapsu.js");

const HELP = `Usage:
  node e2e/src/run.ts [options]

Runs one end-to-end staging check against a disposable Cloudflare instance (hapsu-e2e<random>),
then always tears it down and writes a redacted JSON report.

Options:
  --only <mode>                Optional mode: "import" runs Check D seeded import verification
                               (§9.4) instead of the default nightly staging suite
  --service <name>             Service for \`--only import\` (defaults to first service with an
                               available ImportSpec)
  --report <path>              JSON report output path (default: $RUNNER_TEMP/hapsu-e2e-report.json
                               or poc/.state/hapsu-e2e-report.json)
  --state-file <path>          Temporary instance state file for crash-safe teardown
                               (default: $RUNNER_TEMP/hapsu-e2e-state.json or poc/.state/hapsu-e2e-state.json)
  --project <id>               project_id for test events (default: e2e, or import for --only import)
  --visibility-timeout <sec>   Seconds to wait for Pipelines flush / tables (default: 240)
  --poll-interval <sec>        Seconds between visibility polls (default: 15)
  --workflow-timeout <sec>     Seconds to wait for each cleanup/import workflow (default: 600)
  --workflow-poll <sec>        Seconds between workflow status polls (default: 10)
  -h, --help                   Show this help

Environment (never written to the report):
  CF_API_TOKEN / CLOUDFLARE_API_TOKEN      Cloudflare API token (used with --single-token)
  CF_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID    Cloudflare account ID
`;

function parsePositiveInt(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--${flag} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function resolveEnv(names: readonly string[]): string | undefined {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  return undefined;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      only: { type: "string" },
      service: { type: "string" },
      report: { type: "string" },
      "state-file": { type: "string" },
      project: { type: "string" },
      "visibility-timeout": { type: "string" },
      "poll-interval": { type: "string" },
      "workflow-timeout": { type: "string" },
      "workflow-poll": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const onlyMode = values.only?.trim();
  if (onlyMode && onlyMode !== "import") {
    process.stderr.write(`error: unsupported --only mode "${onlyMode}" (expected "import").\n`);
    return 1;
  }

  const apiToken = resolveEnv(["CF_API_TOKEN", "CLOUDFLARE_API_TOKEN"]);
  const accountId = resolveEnv(["CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID"]);
  const defaultDir = process.env.RUNNER_TEMP?.trim() || join(REPO_ROOT, "poc", ".state");

  if (onlyMode === "import") {
    const isAvailableImport = (v: unknown): v is CheckableImportSpec =>
      typeof v === "object" && v !== null && "cli" in v && "checkTimes" in v;
    const requestedService = values.service?.trim();
    const serviceEntry = requestedService
      ? BUILTIN_SERVICES.find((s) => s.service === requestedService)
      : BUILTIN_SERVICES.find((s) => isAvailableImport(s.import));

    if (!serviceEntry) {
      process.stderr.write(
        `error: unknown or unavailable import service "${requestedService ?? "(default)"}".\n`,
      );
      return 1;
    }
    if (!isAvailableImport(serviceEntry.import)) {
      const state =
        "state" in serviceEntry.import ? String(serviceEntry.import.state) : "unavailable";
      const reason =
        "reason" in serviceEntry.import
          ? String(serviceEntry.import.reason)
          : "ImportSpec does not implement CheckableImportSpec";
      process.stdout.write(
        `UNAVAILABLE[${state}]: ${serviceEntry.service} import level 3 — ${reason}\n`,
      );
      return 2;
    }

    const reportPath = resolve(
      values.report ?? join(defaultDir, `hapsu-import-${serviceEntry.service}-report.json`),
    );
    const statePath = resolve(
      values["state-file"] ?? join(defaultDir, `hapsu-import-${serviceEntry.service}-state.json`),
    );

    const report = await runImportE2e(
      serviceEntry.import,
      {
        accountId: accountId ?? "",
        apiToken: apiToken ?? "",
        project: values.project?.trim() || "import",
        repoRoot: REPO_ROOT,
        reportPath,
        statePath,
        tableTimeoutMs:
          parsePositiveInt("visibility-timeout", values["visibility-timeout"], 240) * 1000,
        pollIntervalMs: parsePositiveInt("poll-interval", values["poll-interval"], 15) * 1000,
        importTimeoutMs:
          parsePositiveInt("workflow-timeout", values["workflow-timeout"], 600) * 1000,
      },
      {
        cli: createNodeCliRunner(CLI_PATH),
        fetch: (input, init) => fetch(input, init),
        now: () => new Date(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        log: (line) => process.stderr.write(`${line}\n`),
        stateStore: defaultStateStore(),
        writeReport(path, data) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
        },
        env: { ...process.env, HAPSU_NO_STORED_AUTH: "1" },
      },
    );

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(`report written to ${reportPath}\n`);
    const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
    if (summaryPath) {
      appendFileSync(summaryPath, formatImportSummaryMarkdown(report), "utf8");
    }
    if (report.verdict === "PASS") return 0;
    if (report.verdict.startsWith("BLOCKED_")) return 2;
    return 1;
  }

  if (!apiToken || !accountId) {
    process.stderr.write(
      "error: set CF_API_TOKEN (or CLOUDFLARE_API_TOKEN) and CF_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID).\n",
    );
    return 2;
  }

  if (!existsSync(CLI_PATH)) {
    process.stderr.write(
      `error: ${CLI_PATH} not found. Run \`pnpm --filter @hapsu/cli build\` first.\n`,
    );
    return 2;
  }

  const reportPath = resolve(values.report ?? join(defaultDir, "hapsu-e2e-report.json"));
  const statePath = resolve(values["state-file"] ?? join(defaultDir, "hapsu-e2e-state.json"));

  const report = await runE2e(
    {
      accountId,
      apiToken,
      project: values.project?.trim() || "e2e",
      repoRoot: REPO_ROOT,
      reportPath,
      statePath,
      visibilityTimeoutMs:
        parsePositiveInt("visibility-timeout", values["visibility-timeout"], 240) * 1000,
      pollIntervalMs: parsePositiveInt("poll-interval", values["poll-interval"], 15) * 1000,
      workflowTimeoutMs:
        parsePositiveInt("workflow-timeout", values["workflow-timeout"], 600) * 1000,
      workflowPollMs: parsePositiveInt("workflow-poll", values["workflow-poll"], 10) * 1000,
    },
    {
      cli: createNodeCliRunner(CLI_PATH),
      fetch: (input, init) => fetch(input, init),
      now: () => new Date(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => process.stderr.write(`${line}\n`),
      stateStore: defaultStateStore(),
      writeReport: defaultWriteReport,
      env: { ...process.env, HAPSU_NO_STORED_AUTH: "1" },
    },
  );

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(`report written to ${reportPath}\n`);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (summaryPath) {
    appendFileSync(summaryPath, formatSummaryMarkdown(report), "utf8");
  }

  return report.ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
