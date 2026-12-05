import { spawnSync } from "node:child_process";
import path from "node:path";
import type { NotAvailable } from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function isNotAvailable(v: unknown): v is NotAvailable {
  return typeof v === "object" && v !== null && "state" in v && "reason" in v;
}

export interface ParsedVerifyArgs {
  readonly ok: true;
  readonly service: string;
  readonly axis: "ingest" | "import";
  readonly level: 1 | 2 | 3;
}

export interface VerifyArgsError {
  readonly ok: false;
  readonly error: string;
}

/**
 * Strictly parses `verify <service> ingest|import [--level 1|2|3 | --level=1|2|3]` (B1).
 * Rejects unknown flags, bare `--level` with no value, or invalid levels.
 */
export function parseVerifyArgs(args: readonly string[]): ParsedVerifyArgs | VerifyArgsError {
  const positional: string[] = [];
  let levelRaw: string | undefined;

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

  return { ok: true, service, axis, level };
}

/**
 * Uniform entry point (§1, §4.1, §4.2):
 *   pnpm harness verify <service> ingest|import [--level 1|2|3]
 *
 * Exit codes:
 *   0 = PASS
 *   1 = FAIL / invalid arguments
 *   2 = BLOCKED_* / cell unavailable (never reported as passed)
 */
export function runVerify(args: readonly string[]): number {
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
    const code = res.status ?? 1;
    console.log(`${code === 0 ? "PASS" : "FAIL"} ${service.service} ingest level 1`);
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
        `BLOCKED_NEEDS_HUMAN: ${service.service} ingest level 2 — start \`pnpm harness record ${service.protocol}\`, expose via tunnel, and trigger deliveries in the vendor dashboard/sandbox.`,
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
    const res = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(REPO_ROOT, "apps/ingest/contract/run.ts"),
        service.protocol,
        "--mode",
        "payloads",
        "--upstream",
        "worker",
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
    console.log(
      `UNAVAILABLE[planned]: ${service.service} ingest level 3 — oracle runner built in H5.`,
    );
    return 2;
  }

  // Import levels 1..3
  if (isNotAvailable(service.import)) {
    console.log(
      `UNAVAILABLE[${service.import.state}]: ${service.service} import level ${level} — ${service.import.reason}`,
    );
    return 2;
  }
  console.log(
    `UNAVAILABLE[planned]: ${service.service} import level ${level} — import checks built in H6a/H9.`,
  );
  return 2;
}
