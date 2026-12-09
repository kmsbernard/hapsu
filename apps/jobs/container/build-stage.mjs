// Bundles the container-side Node stager (`src/stage/bin.ts`) into one zero-externals
// standalone ES module at `apps/jobs/container/stage/stage.mjs` for the `hapsu-jobs` Docker image.
//
// Why zero externals? The `hapsu-jobs` image copies only `/usr/local/bin/node` (no `node_modules`)
// onto `python:3.12.13-slim-bookworm`. All npm dependencies (`zod`, `aws4fetch`) and workspace code
// (`@hapsu/core`, `@hapsu/schema`, `@hapsu/ingest` stored PostHog normalizer, `@hapsu/mcp` Basin SQL
// client, and shared import helpers) are bundled into one ~1 MB file.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const containerDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(containerDir, "../../..");
const require = createRequire(join(repoRoot, "packages/cli/package.json"));
const { build } = require("esbuild");

const outFile = join(containerDir, "stage", "stage.mjs");
mkdirSync(dirname(outFile), { recursive: true });

await build({
  entryPoints: [join(containerDir, "src/stage/bin.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  nodePaths: [join(repoRoot, "packages/cli/node_modules")],
  legalComments: "none",
  logLevel: "warning",
});
