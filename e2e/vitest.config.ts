import { defineConfig } from "vitest/config";

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
// Without it, Vitest keeps its default reporters.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig({
  test: {
    // The import runner reads the harness state directory: tests never see the real one (#355).
    setupFiles: ["../harness/test/setup-isolated-state.ts"],
    ...(reportDir
      ? {
          reporters: ["default", "json"],
          outputFile: { json: `${reportDir}/hapsu-e2e.json` },
        }
      : {}),
  },
});
