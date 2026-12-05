import fs from "node:fs";
import path from "node:path";
import type { Reporter, TestCase } from "vitest/node";
import type { Level1Report } from "../core/types.ts";

/**
 * Vitest reporter that extracts the Level 1 report stored on `task.meta.harnessReport`
 * and writes it on every run (to `HARNESS_REPORT_PATH` if set, else `.harness-report.json`
 * in the current package directory, gitignored) (§4.2).
 *
 * When `HARNESS_DUMP_ACTUAL_PATH` is set (used by `pnpm harness rows update`), also writes
 * the actual replay rows collected in the Miniflare replay environment (§7.1, §7.4).
 */
export class HarnessLevel1Reporter implements Reporter {
  private latestReport: Level1Report | undefined;
  private latestActualRows: unknown;

  onTestCaseResult(testCase: TestCase): void {
    const meta = testCase.meta() as
      | { harnessReport?: Level1Report; harnessActualRows?: unknown }
      | undefined;
    if (meta?.harnessReport && meta.harnessReport.level === 1) {
      this.latestReport = meta.harnessReport;
    }
    if (meta?.harnessActualRows !== undefined) {
      this.latestActualRows = meta.harnessActualRows;
    }
  }

  onTestRunEnd(): void {
    if (this.latestReport) {
      const outPath = process.env.HARNESS_REPORT_PATH || path.resolve(".harness-report.json");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(this.latestReport, null, 2)}\n`, "utf8");
    }
    const dumpPath = process.env.HARNESS_DUMP_ACTUAL_PATH;
    if (dumpPath && this.latestActualRows !== undefined) {
      fs.mkdirSync(path.dirname(dumpPath), { recursive: true });
      fs.writeFileSync(dumpPath, `${JSON.stringify(this.latestActualRows, null, 2)}\n`, "utf8");
    }
  }
}
