import { spawnSync } from "node:child_process";
import path from "node:path";
import type { NotAvailable } from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function isNotAvailable(v: unknown): v is NotAvailable {
  return typeof v === "object" && v !== null && "state" in v && "reason" in v;
}

function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

/**
 * Uniform entry point (§1, §4.1, §4.2):
 *   pnpm harness verify <service> ingest|import [--level 1|2|3]
 *
 * Exit codes:
 *   0 = PASS
 *   1 = FAIL
 *   2 = BLOCKED_* / cell unavailable (never reported as passed)
 */
export function runVerify(args: readonly string[]): number {
  const positional = args.filter((a, i) => !a.startsWith("-") && args[i - 1] !== "--level");
  const [serviceName, axis] = positional;
  const levelRaw = parseFlag(args, "--level") ?? "1";
  const level = Number(levelRaw);

  if (!serviceName || (axis !== "ingest" && axis !== "import") || ![1, 2, 3].includes(level)) {
    console.error(
      [
        "Usage: pnpm harness verify <service> ingest|import [--level 1|2|3]",
        `Services: ${BUILTIN_SERVICES.map((s) => s.service).join(", ")}`,
      ].join("\n"),
    );
    return 1;
  }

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
        `BLOCKED_ENV: ${service.service} ingest level 1 is [planned] — protocol manifest "${service.protocol}" not built yet.`,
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
    return res.status ?? 1;
  }

  if (axis === "ingest" && level === 2) {
    const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === service.protocol);
    if (!manifest) {
      console.log(
        `BLOCKED_ENV: ${service.service} ingest level 2 is [planned] — protocol manifest "${service.protocol}" not built yet.`,
      );
      return 2;
    }
    const automated = manifest.senders.filter((s) => s.automated);
    if (automated.length === 0) {
      console.log(
        `BLOCKED_NEEDS_HUMAN: ${service.service} ingest level 2 has no automated senders (must be triggered by a person in the vendor dashboard or on a device).`,
      );
      return 2;
    }
    console.log(
      `BLOCKED_ENV: ${service.service} ingest level 2 live recording CLI is wired in H2a/H2b (run \`pnpm harness record ${service.protocol} --mode payloads\`).`,
    );
    return 2;
  }

  if (axis === "ingest" && level === 3) {
    if (isNotAvailable(service.oracle)) {
      console.log(
        `BLOCKED_ENV: ${service.service} ingest level 3 is [${service.oracle.state}] — ${service.oracle.reason}`,
      );
      return 2;
    }
    console.log(`BLOCKED_ENV: Oracle runner built in H5.`);
    return 2;
  }

  // Import levels 1..3
  if (isNotAvailable(service.import)) {
    console.log(
      `BLOCKED_ENV: ${service.service} import level ${level} is [${service.import.state}] — ${service.import.reason}`,
    );
    return 2;
  }
  console.log(`BLOCKED_ENV: Import checks built in H6a/H9.`);
  return 2;
}
