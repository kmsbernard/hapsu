import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CheckAOracleExtension, NotAvailable } from "../core/index.ts";
import { type CheckableImportSpec, runCheckB } from "../import/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";
import { executeIngestLevel3 } from "./verify-level3.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function isNotAvailable(v: unknown): v is NotAvailable {
  return typeof v === "object" && v !== null && "state" in v && "reason" in v;
}

export function hasProtocolAdapter(
  manifest: { readonly adapter?: unknown } | undefined,
  protocol: string,
  repoRoot: string = REPO_ROOT,
): boolean {
  return (
    Boolean(manifest?.adapter) ||
    fs.existsSync(path.join(repoRoot, "apps/ingest/src/adapters", protocol, "index.ts"))
  );
}

export interface ParsedVerifyArgs {
  readonly ok: true;
  readonly service: string;
  readonly axis: "ingest" | "import";
  readonly level: 1 | 2 | 3;
  readonly mode?: "observe" | "diff" | undefined;
  readonly outJson?: string | undefined;
}

export interface VerifyArgsError {
  readonly ok: false;
  readonly error: string;
}

/**
 * Strictly parses `verify <service> ingest|import [--level 1|2|3 | --level=1|2|3] [--mode observe|diff] [--out-json PATH]` (B1).
 * Rejects unknown flags, bare flags with no value, or invalid levels.
 */
export function parseVerifyArgs(args: readonly string[]): ParsedVerifyArgs | VerifyArgsError {
  const positional: string[] = [];
  let levelRaw: string | undefined;
  let modeRaw: "observe" | "diff" | undefined;
  let outJson: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--level") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "--level requires a value (1, 2, or 3)" };
      }
      levelRaw = next;
      i++;
    } else if (arg.startsWith("--level=")) {
      levelRaw = arg.slice("--level=".length);
      if (levelRaw.length === 0) {
        return { ok: false, error: "--level= requires a value (1, 2, or 3)" };
      }
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = arg === "--mode" ? args[++i] : arg.slice("--mode=".length);
      if (val !== "observe" && val !== "diff") {
        return { ok: false, error: `Invalid --mode "${val ?? ""}" (expected observe or diff)` };
      }
      modeRaw = val;
    } else if (arg === "--out-json" || arg.startsWith("--out-json=")) {
      const val = arg === "--out-json" ? args[++i] : arg.slice("--out-json=".length);
      if (!val) return { ok: false, error: "--out-json requires a file path" };
      outJson = val;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    } else {
      positional.push(arg);
    }
  }

  const [service, axis] = positional;
  if (!service || (axis !== "ingest" && axis !== "import") || positional.length > 2) {
    return {
      ok: false,
      error: `Usage: pnpm harness verify <service> ingest|import [--level 1|2|3]\nServices: ${BUILTIN_SERVICES.map((s) => s.service).join(", ")}`,
    };
  }

  const level = levelRaw === undefined ? 1 : Number(levelRaw);
  if (level !== 1 && level !== 2 && level !== 3) {
    return { ok: false, error: `Invalid --level "${levelRaw ?? ""}" (expected 1, 2, or 3)` };
  }

  return {
    ok: true,
    service,
    axis,
    level,
    ...(modeRaw ? { mode: modeRaw } : {}),
    ...(outJson ? { outJson } : {}),
  };
}

/**
 * Uniform entry point (§1, §4.1, §4.2):
 *   pnpm harness verify <service> ingest|import [--level 1|2|3] [--mode observe|diff]
 *
 * Exit codes:
 *   0 = PASS / OBSERVED
 *   1 = FAIL / invalid arguments
 *   2 = BLOCKED_* / cell unavailable (never reported as passed)
 */
export async function runVerify(args: readonly string[]): Promise<number> {
  const parsed = parseVerifyArgs(args);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 1;
  }

  const { service: serviceName, axis, level } = parsed;
  const service = BUILTIN_SERVICES.find((s) => s.service === serviceName);
  if (!service) {
    console.error(
      `Unknown service "${serviceName}". Available: ${BUILTIN_SERVICES.map((s) => s.service).join(", ")}`,
    );
    return 1;
  }

  if (axis === "ingest" && level === 1) {
    const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === service.protocol);
    if (!manifest) {
      console.log(
        `UNAVAILABLE[planned]: ${service.service} ingest level 1 — protocol manifest "${service.protocol}" not built yet.`,
      );
      return 2;
    }
    const res = spawnSync(
      "pnpm",
      [
        "--filter",
        "@hapsu/ingest",
        "exec",
        "vitest",
        "run",
        "test/harness-replay.test.ts",
        "test/harness-conformance.test.ts",
        "test/harness-selftest.test.ts",
      ],
      {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: { ...process.env, HARNESS_FILTER_PROTOCOL: service.protocol },
      },
    );
    const hasAdapter = hasProtocolAdapter(manifest, service.protocol);
    const code = res.status ?? 1;
    const scopeNote = hasAdapter ? "" : " (wire-only; no adapter registered yet)";
    console.log(`${code === 0 ? "PASS" : "FAIL"} ${service.service} ingest level 1${scopeNote}`);
    return code;
  }

  if (axis === "ingest" && level === 2) {
    const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === service.protocol);
    if (!manifest) {
      console.log(
        `UNAVAILABLE[planned]: ${service.service} ingest level 2 — protocol manifest "${service.protocol}" not built yet.`,
      );
      return 2;
    }
    const hasVendor = manifest.senders.some((s) => s.kind === "vendor");
    const automated = manifest.senders.filter((s) => s.automated);
    if (hasVendor && automated.length === 0) {
      console.log(
        `BLOCKED_NEEDS_HUMAN: ${service.service} ingest level 2 — start \`pnpm harness record ${service.protocol} --unattended --confirm-live --port N --out DIR\` (after the tunnel approval; \`--dry-run\` prints the plan), expose it via tunnel, and trigger deliveries in the vendor dashboard/sandbox.`,
      );
      return 2;
    }
    const pythonSender = automated.find((s) => s.runtime === "python-uv" && s.driverScript);
    const manualSenders = manifest.senders.filter((s) => !s.automated);
    const otherAutomated = automated.filter((s) => s !== pythonSender);
    const uvCheck = spawnSync("uv", ["--version"], { encoding: "utf8" });
    if (!pythonSender) {
      console.log(
        `BLOCKED_ENV: ${service.service} ingest level 2 — no python-uv driver registered (use \`pnpm harness record ${service.protocol} <sender>\`).`,
      );
      return 2;
    }
    if (uvCheck.error || uvCheck.status !== 0) {
      console.log(
        `BLOCKED_ENV: ${service.service} ingest level 2 — \`uv\` is required for automated Python SDK recording.`,
      );
      return 2;
    }
    const hasAdapter = hasProtocolAdapter(manifest, service.protocol);
    const upstream = hasAdapter ? "worker" : "stub";
    const res = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(REPO_ROOT, "apps/ingest/contract/run.ts"),
        service.protocol,
        "--mode",
        "payloads",
        "--upstream",
        upstream,
      ],
      { cwd: REPO_ROOT, stdio: "inherit" },
    );
    const code = res.status ?? 1;
    const notRunNotes: string[] = [];
    if (otherAutomated.length > 0) {
      notRunNotes.push(
        `not run here: ${otherAutomated.map((s) => s.id).join(", ")} (run \`pnpm harness record ${service.protocol} <sender>\`)`,
      );
    }
    if (manualSenders.length > 0) {
      notRunNotes.push(`BLOCKED_NEEDS_HUMAN: ${manualSenders.map((s) => s.id).join(", ")}`);
    }
    const suffix = notRunNotes.length > 0 ? ` (${notRunNotes.join("; ")})` : "";
    console.log(
      `${code === 0 ? "PASS" : "FAIL"} ${service.service} ingest level 2 [sender=${pythonSender.id}, mode=payloads]${suffix}`,
    );
    return code;
  }

  if (axis === "ingest" && level === 3) {
    if (isNotAvailable(service.oracle)) {
      console.log(
        `UNAVAILABLE[${service.oracle.state}]: ${service.service} ingest level 3 — ${service.oracle.reason}`,
      );
      return 2;
    }
    const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === service.protocol);
    const hasAdapter = hasProtocolAdapter(manifest, service.protocol);
    const defaultMode: "observe" | "diff" = hasAdapter ? "diff" : "observe";
    const mode = parsed.mode ?? defaultMode;
    if (mode === "diff" && !hasAdapter) {
      console.log(
        `BLOCKED_ENV: ${service.service} ingest level 3 diff mode requires a registered protocol adapter; run with --mode observe.`,
      );
      return 2;
    }
    const report = await executeIngestLevel3({
      service: service.service,
      oracle: service.oracle as CheckAOracleExtension,
      mode,
      outJsonPath: parsed.outJson,
    });
    console.log(JSON.stringify(report, null, 2));
    console.log(`${report.verdict} ${service.service} ingest level 3 (${mode}): ${report.detail}`);
    if (report.verdict === "PASS" || report.verdict === "OBSERVED") return 0;
    if (report.verdict.startsWith("BLOCKED_")) return 2;
    return 1;
  }

  // Import levels 1..3
  if (isNotAvailable(service.import)) {
    console.log(
      `UNAVAILABLE[${service.import.state}]: ${service.service} import level ${level} — ${service.import.reason}`,
    );
    return 2;
  }

  if (level === 1) {
    const res = spawnSync(
      "pnpm",
      ["--filter", "@hapsu/ingest", "exec", "vitest", "run", "test/harness-import-replay.test.ts"],
      {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: { ...process.env, HAPSU_HARNESS_IMPORT_SERVICE: service.service },
      },
    );
    const code = res.status ?? 1;
    console.log(`${code === 0 ? "PASS" : "FAIL"} ${service.service} import level 1`);
    return code;
  }

  if (level === 2) {
    const report = await runCheckB(service.import as CheckableImportSpec);
    if (parsed.outJson) {
      fs.writeFileSync(parsed.outJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    console.log(JSON.stringify(report, null, 2));
    console.log(`${report.verdict} ${service.service} import level 2 (check B): ${report.detail}`);
    if (report.verdict === "PASS") return 0;
    if (report.verdict.startsWith("BLOCKED_")) return 2;
    return 1;
  }

  const e2eArgs = [
    path.join(REPO_ROOT, "e2e/src/run.ts"),
    "--only",
    "import",
    "--service",
    service.service,
    ...(parsed.outJson ? ["--report", parsed.outJson] : []),
  ];
  const res = spawnSync(process.execPath, e2eArgs, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: { ...process.env, HAPSU_NO_STORED_AUTH: "1" },
  });
  return res.status ?? 1;
}
