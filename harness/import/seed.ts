/**
 * Protocol-agnostic CLI dispatcher for `pnpm harness seed <service>` (§9.2, H6a).
 *
 * ZERO hardcoded protocol, vendor, or SDK names — resolves the service's `CheckableImportSpec`
 * from `BUILTIN_SERVICES`, builds the deterministic `currentGeneratorVersion` slice (on `render`),
 * enforces the UTC midnight ±10 min guard and per-day ledger idempotency, and delivers through
 * `spec.seed(slice, day)`.
 */
import path from "node:path";
import { acquireSeedDayLock, readSeedLedger, writeSeedLedgerRecord } from "../cli/ledger.ts";
import { inspectStateDir } from "../cli/state-dir.ts";
import { type NotAvailable, OracleBlockedError } from "../core/index.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";
import type { CheckableImportSpec } from "./check-types.ts";

function isNotAvailable(value: unknown): value is NotAvailable {
  return typeof value === "object" && value !== null && "state" in value && "reason" in value;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderServiceSeedLaunchdPlist(
  service: string,
  repoRoot: string,
  stateDir?: string,
): string {
  const safeService = escapeXml(service);
  const nodeBin = escapeXml(process.execPath);
  const cliPath = escapeXml(path.join(repoRoot, "harness/cli/index.ts"));
  const safeRepo = escapeXml(repoRoot);
  const logDir = escapeXml(
    path.join(
      stateDir ?? path.join(process.env.HOME ?? "/tmp", ".local/state/hapsu-harness"),
      "logs",
    ),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.hapsu.harness.seed-${safeService}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>--experimental-strip-types</string>
    <string>${cliPath}</string>
    <string>seed</string>
    <string>${safeService}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${safeRepo}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HAPSU_NO_STORED_AUTH</key>
    <string>1</string>
  </dict>
  <!-- Runs daily at 21:00 local time (12:00 UTC in KST), well away from UTC midnight (§9.2). -->
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>21</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${logDir}/seed-${safeService}.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/seed-${safeService}.err.log</string>
</dict>
</plist>
`;
}

export interface ParsedSeedArgs {
  readonly ok: true;
  readonly service: string;
  readonly dryRun: boolean;
  readonly allowMidnight: boolean;
  readonly force: boolean;
  readonly printLaunchd: boolean;
}

export interface SeedArgsError {
  readonly ok: false;
  readonly error: string;
}

export function parseSeedArgs(args: readonly string[]): ParsedSeedArgs | SeedArgsError {
  const positionals: string[] = [];
  let dryRun = false;
  let allowMidnight = false;
  let force = false;
  let printLaunchd = false;

  for (const arg of args) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-midnight") {
      allowMidnight = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--print-launchd") {
      printLaunchd = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length !== 1) {
    return {
      ok: false,
      error:
        positionals.length === 0
          ? `Usage: pnpm harness seed <service> [--dry-run] [--allow-midnight] [--force] [--print-launchd]\nRegistered services: ${BUILTIN_SERVICES.map((s) => s.service).join(", ")}`
          : `Unexpected positional argument "${positionals[1]}". Expected exactly one <service> argument.`,
    };
  }

  return {
    ok: true,
    service: positionals[0] as string,
    dryRun,
    allowMidnight,
    force,
    printLaunchd,
  };
}

export async function runSeedCommand(
  args: readonly string[],
  options: { readonly now?: Date | undefined } = {},
): Promise<number> {
  const parsed = parseSeedArgs(args);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 1;
  }

  const service = BUILTIN_SERVICES.find((s) => s.service === parsed.service);
  if (!service) {
    console.error(
      `Unknown service "${parsed.service}". Available: ${BUILTIN_SERVICES.map((s) => s.service).join(", ")}`,
    );
    return 1;
  }

  if (isNotAvailable(service.import)) {
    console.log(
      `UNAVAILABLE[${service.import.state}]: seed job for "${service.service}" — ${service.import.reason}`,
    );
    return 2;
  }

  const spec = service.import as CheckableImportSpec;
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  if (parsed.printLaunchd) {
    console.log(renderServiceSeedLaunchdPlist(spec.service, repoRoot));
    return 0;
  }

  const { dryRun, allowMidnight, force } = parsed;
  const now = options.now ?? new Date();
  const day = now.toISOString().slice(0, 10);

  // Block within 10 minutes of UTC midnight (00:00..00:09 or 23:50..23:59) because vendors
  // partition exports by receive/created day (§9.2).
  const minsOfDay = now.getUTCHours() * 60 + now.getUTCMinutes();
  if ((minsOfDay < 10 || minsOfDay >= 1430) && !allowMidnight && !dryRun) {
    console.error(
      `BLOCKED_ENV: current UTC time (${now.toISOString()}) is within 10 minutes of UTC midnight; run away from midnight or pass --allow-midnight.`,
    );
    return 2;
  }

  const expected = spec.computeExpectedSlice({
    generatorVersion: spec.currentGeneratorVersion,
    seed: spec.defaultSeed,
    day,
    now,
  });

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dry_run: true,
          service: spec.service,
          day: expected.day,
          generator_version: expected.generatorVersion,
          seed: expected.seed,
          event_count: expected.expectedEventIds.length,
          request_count: expected.liveRequests.length + (expected.snapshotRequests?.length ?? 0),
          marker_event_id: expected.markerEventId,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const { state } = inspectStateDir();
  if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
    console.error("BLOCKED_ENV: harness state directory or projects.json is missing/invalid.");
    return 2;
  }
  if (state.credentialsModeError) {
    console.error(`BLOCKED_CREDENTIALS: ${state.credentialsModeError}`);
    return 2;
  }

  const dayLock = acquireSeedDayLock(state.stateDir, spec.service, day);
  if (!dayLock.acquired) {
    console.error(`BLOCKED_ENV: ${dayLock.detail}`);
    return 2;
  }

  try {
    const ledger = readSeedLedger(state.stateDir, spec.service);
    const existing = ledger.days[day];
    if (existing && !force) {
      console.log(
        `ALREADY_SEEDED: ${spec.service}/seeded day ${day} was already seeded at ${existing.seeded_at} (${existing.event_count} events, generator=${existing.generator_version}). Pass --force to re-send.`,
      );
      return 0;
    }
    if (
      existing &&
      force &&
      (existing.generator_version !== expected.generatorVersion || existing.seed !== expected.seed)
    ) {
      console.error(
        `BLOCKED_ENV: ${spec.service}/seeded day ${day} was already seeded with generator=${existing.generator_version} (seed=${existing.seed}); refusing --force with incompatible generator=${expected.generatorVersion} (seed=${expected.seed}) because mixing slices invalidates exact day set equality. Run on a new UTC day instead.`,
      );
      return 2;
    }

    // Profile writes go after the events, so a refused profile never hides a missing event day.
    const receipt = await spec.seed(
      [...expected.liveRequests, ...(expected.snapshotRequests ?? [])],
      day,
    );
    writeSeedLedgerRecord(state.stateDir, spec.service, {
      day: receipt.day,
      generator_version: receipt.generatorVersion,
      seed: expected.seed,
      event_count: receipt.eventCount,
      seeded_at: now.toISOString(),
      marker_event_id: expected.markerEventId,
    });
    console.log(
      `PASS: seeded ${spec.service}/seeded day=${receipt.day} (${receipt.eventCount} events, generator=${receipt.generatorVersion}, marker=${expected.markerEventId})`,
    );
    return 0;
  } catch (err) {
    if (err instanceof OracleBlockedError) {
      console.error(`${err.verdict}: ${err.message}`);
      return 2;
    }
    console.error(
      `FAIL: seed failed for ${spec.service}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  } finally {
    dayLock.release();
  }
}
