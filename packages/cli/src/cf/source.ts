/** Deployment assets come from the checkout or the npm release next to dist/hapsu.js.
 * Both use the same per-instance config and the release's pinned Wrangler version.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { UsageError } from "../io.ts";
import { parseJsonc } from "./jsonc.ts";
import { WORKER_MARKER_VAR } from "./marker.ts";
import { APPS, type App, type InstanceNames, TABLES, type Table } from "./naming.ts";
import { checkoutWranglerCommand, npxCommand, type SpawnHost } from "./wrangler.ts";

export interface DeploySource {
  readonly kind: "repo" | "package";
  /** For messages: where the Workers come from. */
  readonly description: string;
  /** Wrangler entry, run with the arguments appended. */
  readonly wranglerCommand: readonly string[];
  /** Whether deploying needs a local Docker (the jobs image is built from a Dockerfile). */
  readonly needsDocker: boolean;
  schemaFile(table: Table): string;
  /** Directory Wrangler runs in for this app (resolves its node_modules when bundling). */
  appDir(app: App): string;
  /**
   * The app's committed wrangler.jsonc (top level, the production shape). The mcp config also
   * carries RELEASE_VERSION_VAR: the version of the release or checkout being deployed, which can
   * differ from the running CLI's own version with `--repo`.
   */
  baseConfig(app: App): Record<string, unknown>;
  /** Optional local pre-deploy build hook (e.g. bundling `stage.mjs` before Docker build). */
  prepareApp?(app: App): void;
}

/** mcp Worker var with the deployed Hapsu release, reported as MCP `serverInfo.version`. */
export const RELEASE_VERSION_VAR = "HAPSU_VERSION";

/** jobs Worker var listing the imports it can run (apps/jobs/wrangler.jsonc). */
export const IMPORT_SOURCES_VAR = "HAPSU_IMPORT_SOURCES";

const REPO_MARKERS = [
  "apps/ingest/wrangler.jsonc",
  "apps/mcp/wrangler.jsonc",
  "apps/jobs/wrangler.jsonc",
  "packages/schema/streams/events.schema.json",
];

function isRepo(dir: string): boolean {
  return REPO_MARKERS.every((m) => existsSync(join(dir, m)));
}

function findUp(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (isRepo(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function repoSource(root: string, host?: SpawnHost): DeploySource {
  const wranglerCommand = checkoutWranglerCommand(root, host);
  const configs = new Map<App, Record<string, unknown>>();
  return {
    kind: "repo",
    description: `checkout ${root}`,
    wranglerCommand,
    needsDocker: true,
    schemaFile: (table) => join(root, "packages", "schema", "streams", `${table}.schema.json`),
    appDir: (app) => join(root, "apps", app),
    baseConfig(app) {
      let config = configs.get(app);
      if (!config) {
        const path = join(root, "apps", app, "wrangler.jsonc");
        config = readObject(path);
        if (app === "mcp") {
          // Packaged configs get the same var from build.mjs.
          const { version } = readObject(join(root, "packages", "cli", "package.json"));
          config.vars = { ...(config.vars as object | undefined), [RELEASE_VERSION_VAR]: version };
        }
        configs.set(app, config);
      }
      return structuredClone(config);
    },
    prepareApp(app) {
      if (app !== "jobs") return;
      const script = join(root, "apps", "jobs", "container", "build-stage.mjs");
      if (!existsSync(script)) return;
      execFileSync(process.execPath, [script], { cwd: root, stdio: "pipe" });
    },
  };
}

function readObject(path: string): Record<string, unknown> {
  const text = readFileSync(path, "utf8");
  let value: unknown;
  try {
    value = parseJsonc(text);
  } catch {
    throw new UsageError(`invalid JSON in ${path}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`expected a JSON object in ${path}`);
  return value as Record<string, unknown>;
}

/** A release is self-contained except for pinned Wrangler and the pre-published container image. */
export function packageSource(
  distDir: string,
  imageOverride?: string,
  host?: SpawnHost,
): DeploySource {
  const { wranglerVersion, ...source } = readPackage(distDir, imageOverride);
  // Outside readPackage: a missing npx is not a broken package, and reinstalling would not help.
  return { ...source, wranglerCommand: npxCommand(["--yes", `wrangler@${wranglerVersion}`], host) };
}

function readPackage(
  distDir: string,
  imageOverride: string | undefined,
): Omit<DeploySource, "wranglerCommand"> & { readonly wranglerVersion: string } {
  try {
    const manifest = readObject(join(distDir, "package-manifest.json"));
    const version = manifest.wranglerVersion;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))
      throw new Error("package-manifest.json needs an exact wranglerVersion");
    const image = imageOverride ?? manifest.jobsImage;
    if (
      typeof image !== "string" ||
      !/^[a-z0-9.-]+\.[a-z]+\/[a-z0-9._/-]+(?::[\w.-]+|@sha256:[a-f0-9]{64})$/i.test(image)
    )
      throw new Error(
        "jobsImage / HAPSU_JOBS_IMAGE must be a fully qualified registry image with a tag or digest",
      );
    const appDir = (app: App) => resolve(distDir, "workers", app);
    const schemaFile = (table: Table) => resolve(distDir, "streams", `${table}.schema.json`);
    for (const table of TABLES) {
      const { fields } = readObject(schemaFile(table));
      if (!Array.isArray(fields) || !fields.length)
        throw new Error(`invalid schema: ${schemaFile(table)}`);
    }
    const configs = new Map<App, Record<string, unknown>>();
    for (const app of APPS) {
      const config = readObject(join(appDir(app), "wrangler.jsonc"));
      if (config.no_bundle !== true || typeof config.main !== "string" || isAbsolute(config.main))
        throw new Error(`${app}: expected no_bundle and a relative main`);
      const main = resolve(appDir(app), config.main);
      const stat = main.startsWith(appDir(app) + sep) ? statSync(main) : undefined;
      if (!stat?.isFile() || stat.size === 0) throw new Error(`invalid Worker bundle: ${main}`);
      if (app === "jobs") {
        if (!Array.isArray(config.containers) || !config.containers.length)
          throw new Error("jobs: missing containers");
        for (const container of config.containers) {
          container.image = image;
          delete container.image_build_context;
        }
      }
      configs.set(app, config);
    }
    return {
      kind: "package",
      description: `npm package ${distDir}`,
      wranglerVersion: version,
      needsDocker: false,
      appDir,
      schemaFile,
      baseConfig: (app) => structuredClone(configs.get(app) as Record<string, unknown>),
    };
  } catch (err) {
    throw new UsageError(
      `Cannot use packaged Workers in ${distDir}: ${err instanceof Error ? err.message : err}. Reinstall the package, run the checkout's build:package, or pass --repo <path>.`,
    );
  }
}

export function resolveSource(
  repoFlag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  kind?: "repo" | "package",
  distDir = import.meta.dirname,
  host: SpawnHost = { env },
): DeploySource {
  if (kind === "package") {
    if (repoFlag !== undefined) throw new UsageError("use either --source package or --repo");
    return packageSource(distDir, env.HAPSU_JOBS_IMAGE, host);
  }
  const explicit = repoFlag?.trim() || env.HAPSU_REPO?.trim();
  if (explicit) {
    const root = resolve(cwd, explicit);
    if (!isRepo(root)) {
      throw new UsageError(
        `--repo ${explicit}: not a Hapsu checkout (missing ${REPO_MARKERS.join(", ")})`,
      );
    }
    return repoSource(root, host);
  }
  const found = findUp(cwd);
  if (found) return repoSource(found, host);
  if (kind === "repo") throw new UsageError("cannot find a Hapsu checkout; pass --repo <path>");
  return packageSource(distDir, env.HAPSU_JOBS_IMAGE, host);
}

/** Runtime values the generated configs need. */
export interface DeployValues {
  readonly streamIds: Readonly<Record<Table, string>>;
  /** Per-key byte budgets for the ingest Worker's quota; absent keeps the committed vars. */
  readonly quota?: QuotaBudgets;
}

export interface QuotaBudgets {
  readonly dailyBytes?: number;
  readonly hourlyBytes?: number;
}

/** The ingest Worker's quota binding and class (apps/ingest/wrangler.jsonc). */
export const QUOTA_BINDING = "WRITE_KEY_QUOTA";
/** The ingest Worker's quarantine counter binding and class (shared read-only with mcp). */
export const QUARANTINE_BINDING = "QUARANTINE_COUNTERS";
export const QUARANTINE_CLASS = "QuarantineCounters";

/** The per-key budgets an ingest config deploys, read back from its vars. */
export function quotaBudgets(config: Record<string, unknown>): {
  dailyBytes: number;
  hourlyBytes: number;
} {
  const vars = (config.vars ?? {}) as Record<string, unknown>;
  return {
    dailyBytes: Number(vars.QUOTA_DAILY_BYTES),
    hourlyBytes: Number(vars.QUOTA_HOURLY_BYTES),
  };
}

const LIMITER_NAMESPACE: Readonly<Record<string, keyof InstanceNames["rateLimitNamespaces"]>> = {
  KEY_RATE_LIMITER: "key",
  IP_RATE_LIMITER: "ip",
  KEY_BYTES_LIMITER: "bytes",
};

const STREAM_BINDING: Readonly<Record<string, Table>> = {
  EVENTS_STREAM: "events",
  IDENTITY_EDGES_STREAM: "identity_edges",
};

/**
 * The Wrangler config deployed for one app of one instance: the committed top-level config with
 * the instance's names, real stream IDs and per-instance rate-limit namespaces, and every path
 * made absolute (the file is written outside the app directory). Contains no secret and no
 * account ID.
 */
export function workerConfig(
  app: App,
  source: DeploySource,
  names: InstanceNames,
  values: DeployValues,
): Record<string, unknown> {
  const config = source.baseConfig(app);
  const dir = source.appDir(app);
  const abs = (p: unknown, field: string): string => {
    if (typeof p !== "string" || p === "")
      throw new UsageError(`apps/${app}/wrangler.jsonc: ${field} is missing`);
    return isAbsolute(p) || /^[a-z0-9.-]+\.[a-z]+\//i.test(p) ? p : resolve(dir, p);
  };
  delete config.$schema;
  delete config.env;
  config.name = names.worker[app];
  config.main = abs(config.main, "main");
  // Worker ownership marker (docs/designs/instance-naming.md §3.3): written on every deploy.
  config.vars = {
    ...((config.vars ?? {}) as Record<string, string>),
    [WORKER_MARKER_VAR]: names.instance,
  };

  if (app === "ingest") {
    const pipelines = (config.pipelines ?? []) as { binding?: string; stream?: string }[];
    config.pipelines = pipelines.map((p) => {
      const table = STREAM_BINDING[p.binding ?? ""];
      if (!table)
        throw new UsageError(`apps/ingest/wrangler.jsonc: unknown pipelines binding ${p.binding}`);
      return { ...p, stream: values.streamIds[table] };
    });
    const limiters = (config.ratelimits ?? []) as { name?: string; namespace_id?: string }[];
    config.ratelimits = limiters.map((l) => {
      const which = LIMITER_NAMESPACE[l.name ?? ""];
      if (!which)
        throw new UsageError(`apps/ingest/wrangler.jsonc: unknown rate limiter ${l.name}`);
      return { ...l, namespace_id: names.rateLimitNamespaces[which] };
    });
    // The quota is the spend bound: refuse to deploy an ingest config without it. Class names
    // are per Worker, so the binding and export deploy unchanged; the namespace is created
    // from `exports` on the first deploy and deleted with the Worker.
    const objects = (config.durable_objects ?? {}) as {
      bindings?: { name?: string; class_name?: string }[];
    };
    const binding = objects.bindings?.find((b) => b.name === QUOTA_BINDING);
    const exported = (config.exports ?? {}) as Record<string, { type?: string; storage?: string }>;
    const cls = binding?.class_name;
    if (!cls || exported[cls]?.type !== "durable-object" || exported[cls]?.storage !== "sqlite") {
      throw new UsageError(
        `apps/ingest/wrangler.jsonc: the ${QUOTA_BINDING} Durable Object binding and its SQLite ` +
          "export are required (the per-key ingest cap)",
      );
    }
    const quarantineBinding = objects.bindings?.find((b) => b.name === QUARANTINE_BINDING);
    const quarantineCls = quarantineBinding?.class_name;
    if (
      !quarantineCls ||
      quarantineCls !== QUARANTINE_CLASS ||
      exported[quarantineCls]?.type !== "durable-object" ||
      exported[quarantineCls]?.storage !== "sqlite"
    ) {
      throw new UsageError(
        `apps/ingest/wrangler.jsonc: the ${QUARANTINE_BINDING} Durable Object binding and its SQLite ` +
          `export (${QUARANTINE_CLASS}) are required`,
      );
    }
    const vars = { ...((config.vars ?? {}) as Record<string, string>) };
    if (values.quota?.dailyBytes !== undefined)
      vars.QUOTA_DAILY_BYTES = String(values.quota.dailyBytes);
    if (values.quota?.hourlyBytes !== undefined)
      vars.QUOTA_HOURLY_BYTES = String(values.quota.hourlyBytes);
    config.vars = vars;
  }

  if (app === "mcp") {
    const objects = (config.durable_objects ?? {}) as {
      bindings?: { name?: string; class_name?: string; script_name?: string }[];
    };
    const bindings = objects.bindings ?? [];
    const hasQuarantine = bindings.some(
      (b) => b.name === QUARANTINE_BINDING && b.class_name === QUARANTINE_CLASS,
    );
    if (!hasQuarantine) {
      throw new UsageError(
        `apps/mcp/wrangler.jsonc: the ${QUARANTINE_BINDING} cross-script Durable Object binding ` +
          `(${QUARANTINE_CLASS}) is required`,
      );
    }
    config.durable_objects = {
      ...objects,
      bindings: bindings.map((b) =>
        b.name === QUARANTINE_BINDING ? { ...b, script_name: names.worker.ingest } : b,
      ),
    };
  }

  if (app === "jobs") {
    const workflows = (config.workflows ?? []) as { name?: string }[];
    // Named by what the committed config calls them (hapsu-jobs-ttl, hapsu-jobs-gdpr, hapsu-jobs-import).
    config.workflows = workflows.map((w) => {
      const name = w.name?.endsWith("-ttl")
        ? names.ttlWorkflow
        : w.name?.endsWith("-gdpr")
          ? names.gdprWorkflow
          : w.name?.endsWith("-import")
            ? names.importWorkflow
            : undefined;
      if (!name) {
        throw new UsageError(`apps/jobs/wrangler.jsonc: unknown Workflow ${w.name}`);
      }
      return { ...w, name };
    });
    const containers = (config.containers ?? []) as {
      image?: string;
      image_build_context?: string;
    }[];
    config.containers = containers.map((c) => ({
      ...c,
      image: abs(c.image, "containers[].image"),
      ...(c.image_build_context
        ? { image_build_context: abs(c.image_build_context, "image_build_context") }
        : {}),
    }));
  }
  return config;
}
