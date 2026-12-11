// Bundles the CLI into one runnable ES module, dist/hapsu.js.
//
// Workspace code (@hapsu/schema, @hapsu/core, the MCP tool registry and SQL guard from
// apps/mcp) is private and never published, so it is bundled in. Published npm packages the
// CLI uses (zod, aws4fetch) stay external and are installed from `dependencies`.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const cliDir = fileURLToPath(new URL(".", import.meta.url));
const dist = join(cliDir, "dist");
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

await build({
  entryPoints: [join(cliDir, "src/bin.ts")],
  outfile: join(dist, "hapsu.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.12",
  external: [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ],
  define: { HAPSU_VERSION: JSON.stringify(pkg.version) },
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "none",
  logLevel: "warning",
});

// Only release builds need the Worker bundles. Use the same pinned Wrangler compiler as
// deployment, including its Workers-specific module and nodejs_compat handling.
if (process.argv.includes("--with-workers")) {
  const root = resolve(cliDir, "../..");
  const require = createRequire(join(root, "package.json"));
  const { experimental_readRawConfig } = require("wrangler");
  const wranglerPkgPath = require.resolve("wrangler/package.json");
  const wranglerPkg = require(wranglerPkgPath);
  const wrangler = resolve(wranglerPkgPath, "..", wranglerPkg.bin.wrangler);
  const jobsImage =
    process.env.HAPSU_JOBS_IMAGE || `docker.io/kmsbernard/hapsu-jobs:${pkg.version}`;
  const stage = mkdtempSync(join(cliDir, ".package-build-"));
  try {
    for (const app of ["ingest", "mcp", "jobs"]) {
      const appDir = join(root, "apps", app);
      const { rawConfig: config } = experimental_readRawConfig({
        config: join(appDir, "wrangler.jsonc"),
      });
      delete config.env;
      delete config.$schema;
      // Reported as MCP serverInfo.version (RELEASE_VERSION_VAR in src/cf/source.ts).
      if (app === "mcp") config.vars = { ...config.vars, HAPSU_VERSION: pkg.version };
      if (app === "jobs") {
        for (const container of config.containers) {
          container.image = jobsImage;
          delete container.image_build_context;
        }
      }
      const workerDir = join(stage, "workers", app);
      const bundleDir = join(workerDir, "bundle");
      mkdirSync(workerDir, { recursive: true });
      const configPath = join(workerDir, "wrangler.jsonc");
      // A separate config keeps Wrangler's caches and output out of the source checkout.
      config.main = resolve(appDir, config.main);
      writeFileSync(configPath, JSON.stringify(config));
      execFileSync(
        process.execPath,
        [wrangler, "deploy", "--dry-run", "--config", configPath, "--outdir", bundleDir],
        {
          cwd: stage,
          stdio: "inherit",
          env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
        },
      );
      rmSync(join(workerDir, ".wrangler"), { recursive: true, force: true });
      rmSync(join(bundleDir, "README.md"), { force: true });
      config.main = `bundle/${parse(config.main).name}.js`;
      // Wrangler records the build machine's absolute path in sourceRoot. Keep stack
      // traces useful after installation by storing checkout-relative source names instead.
      const mapPath = join(workerDir, `${config.main}.map`);
      const map = JSON.parse(readFileSync(mapPath, "utf8"));
      map.sources = map.sources.map((file) =>
        relative(root, resolve(map.sourceRoot || bundleDir, file))
          .split(sep)
          .join("/"),
      );
      delete map.sourceRoot;
      writeFileSync(mapPath, JSON.stringify(map));
      config.no_bundle = true;
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    }
    cpSync(join(root, "packages/schema/streams"), join(stage, "streams"), { recursive: true });
    writeFileSync(
      join(stage, "package-manifest.json"),
      `${JSON.stringify({ wranglerVersion: wranglerPkg.version, jobsImage }, null, 2)}\n`,
    );
    for (const name of ["streams", "workers", "package-manifest.json"]) {
      rmSync(join(dist, name), { recursive: true, force: true });
      renameSync(join(stage, name), join(dist, name));
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
