import fs from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { miniflareBindingsFromCredentials } from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { DriftReplayReporter } from "@hapsu/harness/reporters/drift-replay";
import { HarnessLevel1Reporter } from "@hapsu/harness/reporters/level1";
import { QualityReporter } from "@hapsu/harness/reporters/quality";
import { defineConfig } from "vitest/config";

const DRIFT_REPLAY_VIRTUAL_ID = "virtual:hapsu-drift-replay-input";
const DRIFT_REPLAY_RESOLVED_ID = `\0${DRIFT_REPLAY_VIRTUAL_ID}`;

function driftReplayInputPlugin() {
  return {
    name: "hapsu-drift-replay-input",
    resolveId(id: string) {
      if (id === DRIFT_REPLAY_VIRTUAL_ID) return DRIFT_REPLAY_RESOLVED_ID;
      return null;
    },
    load(id: string) {
      if (id !== DRIFT_REPLAY_RESOLVED_ID) return null;
      const inputPath = process.env.HAPSU_DRIFT_REPLAY_INPUT_PATH;
      if (!inputPath || !fs.existsSync(inputPath)) {
        return "export const driftReplayInput = null;\n";
      }
      const raw = fs.readFileSync(inputPath, "utf8");
      // Validate JSON before embedding in virtual module.
      const parsed = JSON.parse(raw) as unknown;
      return `export const driftReplayInput = ${JSON.stringify(parsed)};\n`;
    },
  };
}

const harnessTestConfig = {
  skipGolden: process.env.HARNESS_SKIP_GOLDEN === "1",
  dumpActual: Boolean(process.env.HARNESS_DUMP_ACTUAL_PATH),
  filterProtocol: process.env.HARNESS_FILTER_PROTOCOL || undefined,
  filterSender: process.env.HARNESS_FILTER_SENDER || undefined,
  filterFixture: process.env.HARNESS_FILTER_FIXTURE || undefined,
  importService: process.env.HAPSU_HARNESS_IMPORT_SERVICE || undefined,
  // Analysis quality check (harness/quality/README.md), set by `pnpm harness quality`.
  qualityPersons: process.env.QUALITY_PERSONS ? Number(process.env.QUALITY_PERSONS) : undefined,
  qualitySeed: process.env.QUALITY_SEED ? Number(process.env.QUALITY_SEED) : undefined,
  qualityProtocol: process.env.QUALITY_PROTOCOL || undefined,
  qualityDump: Boolean(process.env.QUALITY_OUT_DIR),
};

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;
const reporters = process.env.GITHUB_ACTIONS
  ? [
      "default",
      "github-actions",
      new HarnessLevel1Reporter(),
      new QualityReporter(),
      new DriftReplayReporter(),
    ]
  : ["default", new HarnessLevel1Reporter(), new QualityReporter(), new DriftReplayReporter()];

export default defineConfig({
  plugins: [
    driftReplayInputPlugin(),
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Single test-credentials file: fake SDK write keys and webhook tokens/signing secrets.
      miniflare: {
        bindings: {
          ...miniflareBindingsFromCredentials(credentials),
          HARNESS_TEST_CONFIG: JSON.stringify(harnessTestConfig),
        },
      },
    }),
  ],
  test: {
    reporters: reportDir ? [...reporters, "json"] : reporters,
    ...(reportDir ? { outputFile: { json: `${reportDir}/hapsu-ingest.json` } } : {}),
  },
});
