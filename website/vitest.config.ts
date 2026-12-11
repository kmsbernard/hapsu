import { defineConfig } from "vitest/config";

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    ...(reportDir
      ? { reporters: ["default", "json"], outputFile: { json: `${reportDir}/hapsu-website.json` } }
      : {}),
  },
});
