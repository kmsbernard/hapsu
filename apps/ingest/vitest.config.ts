import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import writeKeys from "./test/write-keys.json" with { type: "json" };

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The INGEST_WRITE_KEYS secret for the Worker tests: fake fixture keys only.
      miniflare: { bindings: { INGEST_WRITE_KEYS: JSON.stringify(writeKeys) } },
    }),
  ],
});
