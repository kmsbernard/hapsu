import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { NotAvailable, ServiceHarness } from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";
import { inspectStateDir, renderStateDirTemplates } from "./state-dir.ts";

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

export interface CellStatus {
  readonly service: string;
  readonly axis: "ingest" | "import";
  readonly level: 1 | 2 | 3;
  readonly state: "ready" | "no tool" | "n/a" | "unverified" | "planned";
  readonly verdict:
    | "PASS"
    | "BLOCKED_ENV"
    | "BLOCKED_CREDENTIALS"
    | "BLOCKED_APPROVAL"
    | "BLOCKED_NEEDS_HUMAN"
    | "UNAVAILABLE";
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
  };
  readonly grid: readonly CellStatus[];
}

function evaluateServiceGrid(
  service: ServiceHarness,
  tools: Readonly<Record<string, { available: boolean }>>,
  state: ReturnType<typeof inspectStateDir>["state"],
): readonly CellStatus[] {
  const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === service.protocol);
  const cells: CellStatus[] = [];

  // Ingest level 1
  if (manifest) {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 1,
      state: "ready",
      verdict: "PASS",
      reason: `Recorded replay ready (${manifest.senders.length} sender(s))`,
    });
  } else {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 1,
      state: "planned",
      verdict: "UNAVAILABLE",
      reason: `Protocol manifest "${service.protocol}" not registered yet`,
    });
  }

  // Ingest level 2
  if (!manifest) {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 2,
      state: "planned",
      verdict: "UNAVAILABLE",
      reason: `Protocol manifest "${service.protocol}" not registered yet`,
    });
  } else {
    const hasAutomated = manifest.senders.some((s) => s.automated);
    if (!hasAutomated) {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 2,
        state: "ready",
        verdict: "BLOCKED_NEEDS_HUMAN",
        reason: "All senders require human action (device/emulator or vendor dashboard)",
      });
    } else if (!tools.uv?.available) {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 2,
        state: "ready",
        verdict: "BLOCKED_ENV",
        reason: "`uv` not found on PATH for automated Python SDK recording",
      });
    } else {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 2,
        state: "ready",
        verdict: "PASS",
        reason: "Automated senders can record locally (native/vendor senders still need a person)",
      });
    }
  }

  // Ingest level 3
  if (isNotAvailable(service.oracle)) {
    cells.push({
      service: service.service,
      axis: "ingest",
      level: 3,
      state: service.oracle.state,
      verdict: "UNAVAILABLE",
      reason: service.oracle.reason,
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
        verdict: "BLOCKED_ENV",
        reason: `Missing valid scratch project for "${service.service}" in ${state.projectsPath}`,
      });
    } else if (state.credentialsModeError) {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 3,
        state: "ready",
        verdict: "BLOCKED_CREDENTIALS",
        reason: state.credentialsModeError,
      });
    } else {
      cells.push({
        service: service.service,
        axis: "ingest",
        level: 3,
        state: "ready",
        verdict: "PASS",
        reason: "Oracle client and scratch project configured",
      });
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
        verdict: "UNAVAILABLE",
        reason: service.import.reason,
      });
    } else if (level === 1) {
      cells.push({
        service: service.service,
        axis: "import",
        level,
        state: "ready",
        verdict: "PASS",
        reason: "Recorded export fixtures replay locally",
      });
    } else if (level === 2) {
      const hasSeeded = state.projects?.projects.some(
        (p) => p.service === service.service && p.role === "seeded",
      );
      cells.push({
        service: service.service,
        axis: "import",
        level,
        state: "ready",
        verdict: hasSeeded && !state.credentialsModeError ? "PASS" : "BLOCKED_ENV",
        reason: hasSeeded
          ? "Seeded project listed; run verify to check export readiness"
          : `Missing seeded project for "${service.service}" in ${state.projectsPath}`,
      });
    } else {
      const approved = Boolean(state.approvals?.import_level_3);
      cells.push({
        service: service.service,
        axis: "import",
        level,
        state: "ready",
        verdict: !tools.docker?.available ? "BLOCKED_ENV" : !approved ? "BLOCKED_APPROVAL" : "PASS",
        reason: !tools.docker?.available
          ? "Docker not available for temporary instance check"
          : !approved
            ? `Missing cost approval in ${state.approvalsPath}`
            : "Approved and ready for temporary instance check",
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
    fs.existsSync(path.join(REPO_ROOT, "poc/5/web-recorder/node_modules/playwright")) ||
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
  const grid: CellStatus[] = [];
  for (const service of BUILTIN_SERVICES) {
    grid.push(...evaluateServiceGrid(service, tools, state));
  }

  return {
    timestamp: new Date().toISOString(),
    tools,
    stateDir: {
      path: state.stateDir,
      exists: state.exists,
      projectsValid: state.projects !== null && state.projectsErrors.length === 0,
      projectsErrors: state.projectsErrors,
      credentialsFilePresent: state.credentialsFilePresent,
      ...(state.credentialsModeError ? { credentialsModeError: state.credentialsModeError } : {}),
      credentialCount: state.credentialNames.length,
      importLevel3Approved: Boolean(state.approvals?.import_level_3),
    },
    grid,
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

  console.log(`\nState directory: ${report.stateDir.path}`);
  console.log(`  exists: ${report.stateDir.exists ? "yes" : "no"}`);
  console.log(
    `  projects.json: ${report.stateDir.projectsValid ? "valid" : `invalid/missing (${report.stateDir.projectsErrors.join("; ")})`}`,
  );
  console.log(
    `  credentials.env: ${report.stateDir.credentialsFilePresent ? "present" : "missing"}${report.stateDir.credentialsModeError ? ` [ERROR: ${report.stateDir.credentialsModeError}]` : ""}`,
  );
  console.log(`  loaded credentials (env + file): ${report.stateDir.credentialCount} name(s)`);
  console.log(
    `  import level 3 approval: ${report.stateDir.importLevel3Approved ? "recorded" : "not recorded"}`,
  );

  console.log("\nVerification Grid (§1):");
  for (const cell of report.grid) {
    console.log(
      `  ${cell.service.padEnd(11)} ${cell.axis.padEnd(6)} L${cell.level}  [${cell.state.padEnd(10)}] ${cell.verdict.padEnd(20)} ${cell.reason}`,
    );
  }

  if (!report.stateDir.projectsValid || showTemplates) {
    const templates = renderStateDirTemplates();
    console.log("\nExpected state directory layout (§9.5):");
    console.log(`  mkdir -p -m 700 "${report.stateDir.path}"`);
    console.log(`  # 1. ${path.join(report.stateDir.path, "projects.json")}`);
    console.log(templates.projectsJson);
    console.log(`  # 2. ${path.join(report.stateDir.path, "credentials.env")} (chmod 600)`);
    console.log(templates.credentialsEnv);
    if (showTemplates) {
      console.log(`  # 3. ${path.join(report.stateDir.path, "approvals.json")} (for H9)`);
      console.log(templates.approvalsJson);
    }
  }

  return 0;
}
