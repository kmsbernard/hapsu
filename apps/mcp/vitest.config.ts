import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Fake secrets, so the tests can check they never reach logs or responses. Basin SQL
      // calls are intercepted with a global fetch spy (test/mcp/helpers.ts).
      miniflare: {
        d1Databases: ["SQL_REGRESSION_DB"],
        bindings: {
          MCP_AUTH_TOKENS:
            "tok-current-6b1f0c9e2d7a4c58b3e91f06a2d4c7e8, tok-next-0f3a9d2c7b6e4a1f8c5d2e9b7a6f3c10",
          BASIN_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
          BASIN_BUCKET: "hapsu-test",
          BASIN_SQL_TOKEN: "basin-secret-9d8c7b6a5f4e3d2c1b0a",
        },
      },
    }),
  ],
  ...(reportDir
    ? {
        test: {
          reporters: ["default", "json"],
          outputFile: { json: `${reportDir}/hapsu-mcp.json` },
        },
      }
    : {}),
});
