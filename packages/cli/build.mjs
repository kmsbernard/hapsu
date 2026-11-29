// Bundles the CLI into one runnable ES module, dist/hapsu.js.
//
// Workspace code (@hapsu/schema, @hapsu/core, the MCP tool registry and SQL guard from
// apps/mcp) is private and never published, so it is bundled in. Published npm packages the
// CLI uses (zod, aws4fetch) stay external and are installed from `dependencies`.
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

await build({
  entryPoints: [new URL("./src/bin.ts", import.meta.url).pathname],
  outfile: new URL("./dist/hapsu.js", import.meta.url).pathname,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.12",
  external: Object.keys(pkg.dependencies ?? {}),
  define: { HAPSU_VERSION: JSON.stringify(pkg.version) },
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "none",
  logLevel: "warning",
});
