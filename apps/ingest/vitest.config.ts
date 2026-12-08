import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { miniflareBindingsFromCredentials } from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { HarnessLevel1Reporter } from "@hapsu/harness/reporters/level1";
import { QualityReporter } from "@hapsu/harness/reporters/quality";
import { defineConfig } from "vitest/config";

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
  ? ["default", "github-actions", new HarnessLevel1Reporter(), new QualityReporter()]
  : ["default", new HarnessLevel1Reporter(), new QualityReporter()];

export default defineConfig({
  plugins: [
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
