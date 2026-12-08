import { defineConfig } from "vitest/config";

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
// Without it, Vitest keeps its defaults (this file must not change local runs).
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig(
  reportDir
    ? {
        test: {
          reporters: ["default", "json"],
          outputFile: { json: `${reportDir}/hapsu-harness.json` },
        },
      }
    : {},
);
