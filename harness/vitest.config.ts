import { defineConfig } from "vitest/config";

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
// Without it, Vitest keeps its default reporters.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig({
  test: {
    // Points HAPSU_HARNESS_STATE_DIR at a fresh empty directory for every test file (#355).
    setupFiles: ["./test/setup-isolated-state.ts"],
    ...(reportDir
      ? {
          reporters: ["default", "json"],
          outputFile: { json: `${reportDir}/hapsu-harness.json` },
        }
      : {}),
  },
});
