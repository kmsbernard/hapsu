import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
        },
      },
    }),
  ],
});
