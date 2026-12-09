import fs from "node:fs";
import path from "node:path";
import type { Reporter, TestCase } from "vitest/node";

/**
 * Extracts offline Miniflare Worker replay output stored on `task.meta.driftReplayOutput`
 * by `apps/ingest/test/drift-replay.test.ts` and writes it to `HAPSU_DRIFT_REPLAY_OUT_PATH`
 * when invoked by `pnpm harness drift` (H7, design §11).
 */
export class DriftReplayReporter implements Reporter {
  private latestOutput: unknown;

  onTestCaseResult(testCase: TestCase): void {
    const meta = testCase.meta() as { driftReplayOutput?: unknown } | undefined;
    if (meta?.driftReplayOutput !== undefined) {
      this.latestOutput = meta.driftReplayOutput;
    }
  }

  onTestRunEnd(): void {
    const outPath = process.env.HAPSU_DRIFT_REPLAY_OUT_PATH;
    if (outPath && this.latestOutput !== undefined) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(this.latestOutput, null, 2)}\n`, "utf8");
    }
  }
}
