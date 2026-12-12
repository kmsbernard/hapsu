import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// CI sets HAPSU_VITEST_REPORT_DIR so the skip guard can see skipped tests.
const reportDir = process.env.HAPSU_VITEST_REPORT_DIR;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Fake secrets, so the tests can check they never reach logs or step output.
      miniflare: {
        bindings: {
          HAPSU_CATALOG_TOKEN: "test-token-5f2c9a7e",
          HAPSU_CATALOG_URI:
            "https://catalog.cloudflarestorage.com/0123456789abcdef0123456789abcdef/hapsu-test",
          HAPSU_CATALOG_WAREHOUSE: "0123456789abcdef0123456789abcdef_hapsu-test",
          POSTHOG_API_KEY: "phx_test_secret_9a8b7c6d",
          MIXPANEL_SERVICE_ACCOUNT: "importer.test.mp-service-account:mp_test_secret_4f3e2d1c",
        },
      },
    }),
  ],
  ...(reportDir
    ? {
        test: {
          reporters: ["default", "json"],
          outputFile: { json: `${reportDir}/hapsu-jobs.json` },
        },
      }
    : {}),
});
