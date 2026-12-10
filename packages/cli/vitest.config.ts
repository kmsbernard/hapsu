import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig({
  define: { HAPSU_VERSION: JSON.stringify(pkg.version) },
  ...(reportDir
    ? {
        test: {
          reporters: ["default", "json"],
          outputFile: { json: `${reportDir}/hapsu-cli.json` },
        },
      }
    : {}),
});
