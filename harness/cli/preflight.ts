import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { NotAvailable, ServiceHarness } from "../core/index.ts";
import { loadSeedAge, type SeedAgeResult } from "../import/seed-age.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";
import { seedAgeProfileFor } from "../services/seed-age-profiles.ts";
import { inspectStateDir, renderStateDirTemplates } from "./state-dir.ts";

/** Seed age with the service's own horizon and measured reads (never another service's). */
function seedAgeFor(service: string, env: NodeJS.ProcessEnv, now: Date): SeedAgeResult {
  const profile = seedAgeProfileFor(service);
  return profile
    ? loadSeedAge({
        env,
        service,
        now,
        horizon: profile.horizon,
        measuredReads: profile.measuredReads,
        closedWindowHours: profile.closedWindowHours,
      })
    : loadSeedAge({ env, service, now, measuredReads: [] });
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function checkCmd(cmd: string, args: readonly string[]): { available: boolean; version?: string } {
  const res = spawnSync(cmd, [...args], { encoding: "utf8" });
  if (res.status !== 0) return { available: false };
  const firstLine = (res.stdout || res.stderr || "").trim().split("\n")[0];
  return { available: true, ...(firstLine ? { version: firstLine } : {}) };
}

function isNotAvailable(v: unknown): v is NotAvailable {
  return typeof v === "object" && v !== null && "state" in v && "reason" in v;
}

export type CellReadiness =
  | "RUNNABLE"
  | "BLOCKED_ENV"
  | "BLOCKED_CREDENTIALS"
  | "BLOCKED_STALE_SEED"
  | "BLOCKED_APPROVAL"
  | "BLOCKED_NEEDS_HUMAN"
  | "UNAVAILABLE";

export interface CellStatus {
  readonly service: string;
  readonly axis: "ingest" | "import";
  readonly level: 1 | 2 | 3;
  readonly state: "ready" | "no tool" | "n/a" | "unverified" | "planned";
  readonly readiness: CellReadiness;
  readonly reason: string;
}

export interface PreflightReport {
  readonly timestamp: string;
  readonly tools: Readonly<Record<string, { available: boolean; version?: string }>>;
  readonly stateDir: {
    readonly path: string;
    readonly exists: boolean;
    readonly projectsValid: boolean;
    readonly projectsErrors: readonly string[];
    readonly credentialsFilePresent: boolean;
    readonly credentialsModeError?: string | undefined;
    readonly credentialCount: number;
    readonly importLevel3Approved: boolean;
    readonly approvalsErrors: readonly string[];
    readonly ledgerEntries: number;
    readonly stateVerdict: "READY" | "BLOCKED_ENV" | "BLOCKED_CREDENTIALS";
  };
  readonly grid: readonly CellStatus[];
  readonly seedAges: readonly SeedAgeResult[];
}

function isValidSeedMeta(
  raw: unknown,
  expectedService: string,
): raw is { readonly origin: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const reqStrings = [
    "origin",
    "service",
    "generatorVersion",
    "seed",
    "day",
    "now",
    "projectId",
  ] as const;
  for (const key of reqStrings) {
    const val = obj[key];
    if (typeof val !== "string" || val.trim().length === 0) return false;
  }
  if (obj.service !== expectedService) return false;
  if (Number.isNaN(Date.parse(obj.now as string))) return false;
  return true;
}

export function summarizeExportFixtures(
  serviceName: string,
  repoRoot: string = REPO_ROOT,
): {
  readonly hasFixtures: boolean;
  readonly reason: string;
} {
  const exportDir = path.join(repoRoot, "fixtures", serviceName, "export");
  if (!fs.existsSync(exportDir)) {
    return {
      hasFixtures: false,
      reason: `No committed export fixtures found under fixtures/${serviceName}/export/`,
    };
  }
  const counts = new Map<string, number>();
  const issues: string[] = [];
  let validPairs = 0;

  for (const versionEntry of fs
    .readdirSync(exportDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!versionEntry.isDirectory()) continue;
    const versionDir = path.join(exportDir, versionEntry.name);
    const jsonlStems = new Set<string>();
    const seedStems = new Set<string>();

    for (const fileEntry of fs.readdirSync(versionDir, { withFileTypes: true })) {
      if (!fileEntry.isFile()) continue;
      if (fileEntry.name.endsWith(".jsonl")) {
        jsonlStems.add(fileEntry.name.slice(0, -".jsonl".length));
      } else if (fileEntry.name.endsWith(".seed.json")) {
        seedStems.add(fileEntry.name.slice(0, -".seed.json".length));
      }
    }

    const allStems = [...new Set([...jsonlStems, ...seedStems])].sort();
    for (const stem of allStems) {
      const label = `${versionEntry.name}/${stem}`;
      if (!seedStems.has(stem)) {
        issues.push(`${label}.jsonl missing sibling .seed.json`);
        continue;
      }
      if (!jsonlStems.has(stem)) {
        issues.push(`${label}.seed.json missing sibling .jsonl`);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(versionDir, `${stem}.seed.json`), "utf8"));
      } catch {
        issues.push(`${label}.seed.json is not valid JSON`);
        continue;
      }
      if (!isValidSeedMeta(parsed, serviceName)) {
        issues.push(`${label}.seed.json has invalid or incomplete metadata`);
        continue;
      }
      validPairs++;
      counts.set(parsed.origin, (counts.get(parsed.origin) ?? 0) + 1);
    }
  }

  if (issues.length > 0) {
    return {
      hasFixtures: false,
      reason: `Invalid export fixture(s) under fixtures/${serviceName}/export/: ${issues.join("; ")}`,
    };
  }
  if (validPairs === 0) {
    return {
      hasFixtures: false,
      reason: `No committed export fixtures found under fixtures/${serviceName}/export/`,
    };
  }
  const breakdown = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([origin, count]) => `${count} ${origin}`)
    .join(", ");
  return {
    hasFixtures: true,
    reason: `Export fixtures replay locally (${validPairs} fixture(s): ${breakdown})`,
  };
}

function hasServiceRoleCredential(
  credentialNames: readonly string[],
  service: string,
  role: "scratch" | "seeded",
): boolean {
  const prefix = `HAPSU_HARNESS_${service.toUpperCase()}_${role.toUpperCase()}_`;
  return credentialNames.some((n) => n.startsWith(prefix));
}

function evaluateServiceGrid(
  service: ServiceHarness,
  tools: Readonly<Record<string, { available: boolean }>>,
  state: ReturnType<typeof inspectStateDir>["state"],
  env: NodeJS.ProcessEnv,
  seedAge: SeedAgeResult | null,
): readonly CellStatus[] {
  const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === service.protocol);
  const cells: CellStatus[] = [];

  // Ingest level 1 (recorded replay)
  if (manifest) {
    const hasAdapter =
      Boolean(manifest.adapter) ||
      fs.existsSync(path.join(REPO_ROOT, "apps/ingest/src/adapters", service.protocol, "index.ts"));
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 1,
      state: "ready",
      readiness: "RUNNABLE",
      reason: hasAdapter
        ? `Recorded replay runnable (${manifest.senders.length} sender(s))`
        : `Wire-only replay runnable (${manifest.senders.length} sender(s); no Worker adapter yet)`,
    });
  } else {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 1,
      state: "planned",
      readiness: "UNAVAILABLE",
      reason: `Protocol manifest "${service.protocol}" not registered yet`,
    });
  }

  // Ingest level 2 (live recording) — agrees with `verify` (B4)
  if (!manifest) {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 2,
      state: "planned",
      readiness: "UNAVAILABLE",
      reason: `Protocol manifest "${service.protocol}" not registered yet`,
    });
  } else {
    const hasVendorSender = manifest.senders.some((s) => s.kind === "vendor");
    const automatedSenders = manifest.senders.filter((s) => s.automated);
    if (hasVendorSender && automatedSenders.length === 0) {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 2,
        state: "ready",
        readiness: "BLOCKED_NEEDS_HUMAN",
        reason: `Local webhook recorder is ready (\`pnpm harness record ${service.protocol}\`); a person must trigger deliveries in the vendor dashboard/sandbox through a tunnel`,
      });
    } else {
      const runnableSenders = automatedSenders.filter((s) => {
        if (s.runtime === "python-uv") return Boolean(s.driverScript && tools.uv?.available);
        if (s.runtime === "web-playwright") {
          return Boolean(s.webDriver && tools.playwright?.available);
        }
        return false;
      });
      if (runnableSenders.length > 0) {
        cells.push({
          service: service.service,
          axis: "ingest",
          level: 2,
          state: "ready",
          readiness: "RUNNABLE",
          reason: `Automated recorder ready for ${runnableSenders.map((s) => s.id).join(", ")} (\`pnpm harness record ${service.protocol} --mode payloads\`); native senders need a person`,
        });
      } else {
        cells.push({
          service: service.service,
          axis: "ingest",
          level: 2,
          state: "ready",
          readiness: "BLOCKED_ENV",
          reason: `Missing required local recording tools (uv / playwright) for ${service.protocol}`,
        });
      }
    }
  }

  // Ingest level 3 (oracle probes)
  if (isNotAvailable(service.oracle)) {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 3,
      state: service.oracle.state,
      readiness: "UNAVAILABLE",
      reason: service.oracle.reason,
    });
  } else {
    const syncPre =
      "preflightSync" in service.oracle && typeof service.oracle.preflightSync === "function"
        ? (
            service.oracle as {
              preflightSync(e?: NodeJS.ProcessEnv): {
                readonly ok: boolean;
                readonly verdict: string;
                readonly detail: string;
              };
            }
          ).preflightSync(env)
        : null;
    if (syncPre) {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 3,
        state: "ready",
        readiness: syncPre.ok
          ? "RUNNABLE"
          : (syncPre.verdict as Exclude<CellReadiness, "RUNNABLE" | "UNAVAILABLE">),
        reason: syncPre.detail,
      });
    } else {
      const hasScratch = state.projects?.projects.some(
        (p) => p.service === service.service && p.role === "scratch",
      );
      if (!state.exists || state.projectsErrors.length > 0 || !hasScratch) {
        cells.push({
          service: service.service,
          axis: "ingest",
          level: 3,
          state: "ready",
          readiness: "BLOCKED_ENV",
          reason: `Missing valid scratch project for "${service.service}" in ${state.projectsPath}`,
        });
      } else if (
        state.credentialsModeError ||
        !hasServiceRoleCredential(state.credentialNames, service.service, "scratch")
      ) {
        cells.push({
          service: service.service,
          axis: "ingest",
          level: 3,
          state: "ready",
          readiness: "BLOCKED_CREDENTIALS",
          reason:
            state.credentialsModeError ??
            `Missing scratch credentials for "${service.service}" in env or ${state.credentialsPath}`,
        });
      } else {
        cells.push({
          service: service.service,
          axis: "ingest",
          level: 3,
          state: "ready",
          readiness: "RUNNABLE",
          reason: "Oracle client, scratch project, and credentials configured",
        });
      }
    }
  }

  // Import levels 1, 2, 3
  for (const level of [1, 2, 3] as const) {
    if (isNotAvailable(service.import)) {
      cells.push({
        service: service.service,
        axis: "import",
        level,
        state: service.import.state,
        readiness: "UNAVAILABLE",
        reason: service.import.reason,
      });
    } else if (level === 1) {
      const summary = summarizeExportFixtures(service.service);
      cells.push({
        service: service.service,
        axis: "import",
        level,
        state: "ready",
        readiness: summary.hasFixtures ? "RUNNABLE" : "BLOCKED_ENV",
        reason: summary.reason,
      });
    } else if (level === 2) {
      const hasSeeded = state.projects?.projects.some(
        (p) => p.service === service.service && p.role === "seeded",
      );
      if (!state.exists || state.projectsErrors.length > 0 || !hasSeeded) {
        cells.push({
          service: service.service,
          axis: "import",
          level,
          state: "ready",
          readiness: "BLOCKED_ENV",
          reason: `Missing valid seeded project for "${service.service}" in ${state.projectsPath}`,
        });
      } else if (
        state.credentialsModeError ||
        !hasServiceRoleCredential(state.credentialNames, service.service, "seeded")
      ) {
        cells.push({
          service: service.service,
          axis: "import",
          level,
          state: "ready",
          readiness: "BLOCKED_CREDENTIALS",
          reason:
            state.credentialsModeError ??
            `Missing seeded credentials for "${service.service}" in env or ${state.credentialsPath}`,
        });
      } else if (seedAge) {
        cells.push({
          service: service.service,
          axis: "import",
          level,
          state: "ready",
          readiness: seedAge.ok ? "RUNNABLE" : "BLOCKED_STALE_SEED",
          reason: seedAge.detail,
        });
      } else {
        const readable = service.import.readableDays(new Date());
        if (!readable.from) {
          cells.push({
            service: service.service,
            axis: "import",
            level,
            state: "ready",
            readiness: "BLOCKED_STALE_SEED",
            reason:
              "Seeded project & credentials configured, but no closed readable seeded day exists yet (wait 48h after UTC day close)",
          });
        } else {
          cells.push({
            service: service.service,
            axis: "import",
            level,
            state: "ready",
            readiness: "RUNNABLE",
            reason: `Seeded project, credentials, and closed day ${readable.from} ready`,
          });
        }
      }
    } else {
      const approved =
        Boolean(state.approvals?.import_level_3) && state.approvalsErrors.length === 0;
      const dockerReady = Boolean(tools.docker?.available);
      let readiness: CellReadiness = !dockerReady
        ? "BLOCKED_ENV"
        : !approved
          ? "BLOCKED_APPROVAL"
          : "RUNNABLE";
      let reason = !dockerReady
        ? "Docker not available for temporary instance check"
        : !approved
          ? `Missing valid cost approval in ${state.approvalsPath}`
          : "Approved and ready for temporary instance check";
      if (seedAge && readiness === "RUNNABLE") {
        readiness = seedAge.ok ? "RUNNABLE" : "BLOCKED_STALE_SEED";
        reason = seedAge.ok
          ? `Approved and ready for temporary instance check. ${seedAge.line}`
          : seedAge.detail;
      }
      cells.push({
        service: service.service,
        axis: "import",
        level,
        state: "ready",
        readiness,
        reason,
      });
    }
  }

  return cells;
}

export function collectPreflight(env: NodeJS.ProcessEnv = process.env): PreflightReport {
  const nodeCheck = checkCmd("node", ["-v"]);
  const uvCheck = checkCmd("uv", ["--version"]);
  const dockerCheck = checkCmd("docker", ["--version"]);
  const gitCheck = checkCmd("git", ["--version"]);
  const pyIcebergPath = path.join(REPO_ROOT, "apps/jobs/container/.venv");
  const playwrightAvailable =
    fs.existsSync(path.join(REPO_ROOT, "harness/recorders/web/node_modules/playwright")) ||
    fs.existsSync(path.join(REPO_ROOT, "node_modules/playwright"));

  const tools = {
    node: nodeCheck,
    uv: uvCheck,
    docker: dockerCheck,
    git: gitCheck,
    pyiceberg_venv: { available: fs.existsSync(pyIcebergPath) },
    playwright: { available: playwrightAvailable },
  };

  const { state } = inspectStateDir(env);
  const now = new Date();
  const projectsValid = state.projects !== null && state.projectsErrors.length === 0;
  const stateVerdict: "READY" | "BLOCKED_ENV" | "BLOCKED_CREDENTIALS" = !projectsValid
    ? "BLOCKED_ENV"
    : state.credentialsModeError || state.credentialNames.length === 0
      ? "BLOCKED_CREDENTIALS"
      : "READY";

  const grid: CellStatus[] = [];
  const seedAges: SeedAgeResult[] = [];
  for (const service of BUILTIN_SERVICES) {
    const seedAge = !isNotAvailable(service.import) ? seedAgeFor(service.service, env, now) : null;
    if (seedAge) seedAges.push(seedAge);
    grid.push(...evaluateServiceGrid(service, tools, state, env, seedAge));
  }

  return {
    timestamp: new Date().toISOString(),
    tools,
    stateDir: {
      path: state.stateDir,
      exists: state.exists,
      projectsValid,
      projectsErrors: state.projectsErrors,
      credentialsFilePresent: state.credentialsFilePresent,
      ...(state.credentialsModeError ? { credentialsModeError: state.credentialsModeError } : {}),
      credentialCount: state.credentialNames.length,
      importLevel3Approved:
        Boolean(state.approvals?.import_level_3) && state.approvalsErrors.length === 0,
      approvalsErrors: state.approvalsErrors,
      ledgerEntries: state.ledgerFiles.length,
      stateVerdict,
    },
    grid,
    seedAges,
  };
}

export function runPreflight(args: readonly string[]): number {
  const jsonMode = args.includes("--json");
  const showTemplates = args.includes("--templates");
  const report = collectPreflight();

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }

  console.log("=== Verification Harness Preflight ===\n");
  console.log("Tools:");
  for (const [name, info] of Object.entries(report.tools)) {
    console.log(
      `  ${info.available ? "[OK]  " : "[MISS]"} ${name}${info.version ? ` (${info.version})` : ""}`,
    );
  }

  console.log(`\nState directory: ${report.stateDir.path} [${report.stateDir.stateVerdict}]`);
  console.log(`  exists: ${report.stateDir.exists ? "yes" : "no"}`);
  console.log(
    `  projects.json: ${report.stateDir.projectsValid ? "valid" : `invalid/missing (${report.stateDir.projectsErrors.join("; ")})`}`,
  );
  console.log(
    `  credentials.env: ${report.stateDir.credentialsFilePresent ? "present" : "missing"}${report.stateDir.credentialsModeError ? ` [ERROR: ${report.stateDir.credentialsModeError}]` : ""}`,
  );
  console.log(`  loaded credentials (env + file): ${report.stateDir.credentialCount} name(s)`);
  console.log(`  request ledger files (ledger/): ${report.stateDir.ledgerEntries}`);
  console.log(
    `  import level 3 approval (approvals.json): ${report.stateDir.importLevel3Approved ? "recorded" : report.stateDir.approvalsErrors.length > 0 ? `invalid (${report.stateDir.approvalsErrors.join("; ")})` : "not recorded"}`,
  );

  console.log("\nSeed age:");
  if (report.seedAges.length === 0) {
    console.log("  no import services configured");
  } else {
    for (const age of report.seedAges) {
      console.log(`  ${age.line}`);
      if (age.unverifiedLine) console.log(`  ${age.unverifiedLine}`);
    }
  }

  console.log("\nVerification Grid (§1 — readiness only, not a test run):");
  for (const cell of report.grid) {
    console.log(
      `  ${cell.service.padEnd(11)} ${cell.axis.padEnd(6)} L${cell.level}  [${cell.state.padEnd(10)}] ${cell.readiness.padEnd(20)} ${cell.reason}`,
    );
  }

  if (report.stateDir.stateVerdict !== "READY" || showTemplates) {
    const templates = renderStateDirTemplates();
    console.log(
      `\nReal-service cells (Ingest L3 / Import L2-L3) status: ${report.stateDir.stateVerdict}`,
    );
    console.log("Expected state directory layout (§9.5):");
    console.log(`  ${report.stateDir.path}/`);
    console.log("    projects.json      # vendor projects & roles (scratch | seeded | sample)");
    console.log(
      "    credentials.env    # mode 0600; vendor credentials (never write tokens for sample)",
    );
    console.log("    approvals.json     # recorded human cost approval for Import L3 (H9)");
    console.log(
      "    ledger/            # per-project hourly request budget counters (harness-managed)",
    );
    console.log(
      "    samples/           # ephemeral raw sample exports, deleted after inventory (§9.6)",
    );
    console.log(`\n  mkdir -p -m 700 "${report.stateDir.path}"`);
    console.log(`  # 1. ${path.join(report.stateDir.path, "projects.json")}`);
    console.log(templates.projectsJson);
    console.log(`  # 2. ${path.join(report.stateDir.path, "credentials.env")} (chmod 600)`);
    console.log(templates.credentialsEnv);
    console.log(`  # 3. ${path.join(report.stateDir.path, "approvals.json")} (for H9)`);
    console.log(templates.approvalsJson);
  }

  return 0;
}
