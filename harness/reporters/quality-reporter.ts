import fs from "node:fs";
import path from "node:path";
import type { Reporter, TestCase } from "vitest/node";
import type { QualityDump } from "../quality/index.ts";

/**
 * Takes what the analysis quality replay (apps/ingest/test/quality-scenario.test.ts) stored on
 * `task.meta.qualityDump` out of the Worker runtime. Writes only when `QUALITY_OUT_DIR` is set
 * (by `pnpm harness quality`): per protocol, `<dir>/<protocol>/{events,edges}.jsonl` and
 * `run.json` with the run's parameters and row-check results.
 */
export class QualityReporter implements Reporter {
  onTestCaseResult(testCase: TestCase): void {
    const outDir = process.env.QUALITY_OUT_DIR;
    if (!outDir) return;
    const dump = (testCase.meta() as { qualityDump?: QualityDump }).qualityDump;
    if (!dump) return;
    const dir = path.join(outDir, dump.protocol);
    fs.mkdirSync(dir, { recursive: true });
    const lines = (rows: readonly unknown[] | undefined) =>
      (rows ?? []).map((row) => JSON.stringify(row)).join("\n") + (rows?.length ? "\n" : "");
    fs.writeFileSync(path.join(dir, "events.jsonl"), lines(dump.events), "utf8");
    fs.writeFileSync(path.join(dir, "edges.jsonl"), lines(dump.edges), "utf8");
    const { events: _events, edges: _edges, ...run } = dump;
    fs.writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(run, null, 2)}\n`, "utf8");
  }
}
