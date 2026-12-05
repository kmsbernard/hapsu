import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { miniflareBindingsFromCredentials } from "@hapsu/harness/core";
import credentials from "@hapsu/harness/credentials.json" with { type: "json" };
import { HarnessLevel1Reporter } from "@hapsu/harness/reporters/level1";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Single test-credentials file: fake SDK write keys and webhook tokens/signing secrets.
      miniflare: {
        bindings: miniflareBindingsFromCredentials(credentials),
      },
    }),
  ],
  test: {
    reporters: ["default", new HarnessLevel1Reporter()],
  },
});
