/**
 * Deterministic PostHog seed generator (v1) and manual seed runner (H0, design §9.2, decision B4).
 *
 * - Pure deterministic slice: `generatePostHogSeedSlice(day, seed, now)` is a function of
 *   `(generatorVersion, seed, utcDay)` so Checks B/C/D compute expected `event_id`s and calls
 *   locally without ever deriving expectations from the export.
 * - Writes ONLY to the `posthog/seeded` project (refuses `scratch` and `sample`).
 * - Idempotent per UTC day via `~/.local/state/hapsu-harness/ledger/seed-posthog.json`.
 * - H6a will later move payload construction onto `render` while keeping `v1` in the repo
 *   until every day seeded by `v1` has aged out of the readable window (§9.2).
 */
import crypto from "node:crypto";
import path from "node:path";
import { readSeedLedger, writeSeedLedgerRecord } from "../cli/ledger.ts";
import { inspectStateDir } from "../cli/state-dir.ts";
import type { Call } from "../core/index.ts";

export const SEED_GENERATOR_VERSION = "v1";
export const DEFAULT_SEED = "hapsu-seed-v1";

export interface PostHogSeedEvent {
  readonly event: string;
  readonly distinct_id: string;
  readonly uuid: string;
  readonly timestamp: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface PostHogSeedSlice {
  readonly generatorVersion: typeof SEED_GENERATOR_VERSION;
  readonly seed: string;
  readonly day: string;
  readonly markerEventId: string;
  readonly calls: readonly Call[];
  readonly events: readonly PostHogSeedEvent[];
}

/** Deterministic RFC-4122-shaped UUID derived from SHA-256 of `(version, seed, day, label)`. */
export function deterministicUuid(
  generatorVersion: string,
  seed: string,
  day: string,
  label: string,
): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${generatorVersion}\0${seed}\0${day}\0${label}`)
    .digest();
  // Set version 5 and RFC 4122 variant bits for valid UUID formatting.
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Computes the deterministic PostHog v1 seed slice for one UTC day (`YYYY-MM-DD`).
 * `now` controls only the event `timestamp`s sent at delivery time (kept well inside `day`).
 */
export function generatePostHogSeedSlice(options: {
  readonly day: string;
  readonly seed?: string | undefined;
  readonly now?: Date | undefined;
}): PostHogSeedSlice {
  const seed = options.seed ?? DEFAULT_SEED;
  const day = options.day;
  const baseMs = (options.now ?? new Date(`${day}T12:00:00.000Z`)).getTime();
  // Timestamps precede `sent_at` (`now`) by 10..1 seconds, matching real SDK batch semantics (N10).
  const ts = (offsetSec: number) => new Date(baseMs - (10 - offsetSec) * 1000).toISOString();
  const id = (label: string) => deterministicUuid(SEED_GENERATOR_VERSION, seed, day, label);

  const anonId = `seed-anon-${day}`;
  const userId = `seed-user-${day}`;
  const aliasOldId = `seed-prev-${day}`;
  const groupKey = `seed-org-${day}`;
  const baseTag = {
    kind: "seed",
    generator_version: SEED_GENERATOR_VERSION,
    seed,
    day,
  };
  const baseProps = {
    $lib: "hapsu-seed",
    $lib_version: SEED_GENERATOR_VERSION,
    hapsu_harness: baseTag,
  };

  const markerEventId = id("seed_marker");

  const nonMarkerEvents: PostHogSeedEvent[] = [
    {
      event: "product_viewed",
      distinct_id: anonId,
      uuid: id("anon_track"),
      timestamp: ts(0),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#1`,
        sku: "pro-monthly",
        price: 19.99,
      },
    },
    {
      event: "$identify",
      distinct_id: userId,
      uuid: id("identify"),
      timestamp: ts(1),
      properties: {
        ...baseProps,
        $anon_distinct_id: anonId,
        $set: { plan: "pro", seed_day: day },
      },
    },
    {
      event: "order_completed",
      distinct_id: userId,
      uuid: id("identified_track"),
      timestamp: ts(2),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#3`,
        amount: 49.5,
        currency: "USD",
        items: [{ sku: "pro-monthly", qty: 1 }],
      },
    },
    {
      event: "결제_완료 🎉",
      distinct_id: userId,
      uuid: id("non_ascii_track"),
      timestamp: ts(3),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#4`,
        상품: "커피",
        note: "naïve – ✓",
      },
    },
    {
      event: "$pageview",
      distinct_id: userId,
      uuid: id("pageview"),
      timestamp: ts(4),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#5`,
        $current_url: `https://seed.example.test/pricing?utm_source=seed&day=${day}`,
        $pathname: "/pricing",
      },
    },
    {
      event: "$screen",
      distinct_id: userId,
      uuid: id("screen"),
      timestamp: ts(5),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#6`,
        $screen_name: "홈",
      },
    },
    {
      event: "$groupidentify",
      distinct_id: `$company_${groupKey}`,
      uuid: id("group_identify"),
      timestamp: ts(6),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#7`,
        $group_type: "company",
        $group_key: groupKey,
        $group_set: { name: "Acme Seed", tier: "pro" },
      },
    },
    {
      event: "$create_alias",
      distinct_id: aliasOldId,
      uuid: id("alias"),
      timestamp: ts(7),
      properties: {
        ...baseProps,
        alias: userId,
      },
    },
    {
      event: "$set",
      distinct_id: userId,
      uuid: id("set"),
      timestamp: ts(8),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#9`,
        $set: { locale: "ko-KR" },
      },
    },
  ];

  const rawEvents: PostHogSeedEvent[] = [
    ...nonMarkerEvents,
    {
      event: "$hapsu_seed_marker",
      distinct_id: `hapsu-seed-marker-${day}`,
      uuid: markerEventId,
      timestamp: ts(9),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#marker`,
        hapsu_harness: {
          kind: "seed_marker",
          generator_version: SEED_GENERATOR_VERSION,
          seed,
          day,
          expected_event_count: nonMarkerEvents.length + 1,
        },
      },
    },
  ];

  const calls: Call[] = [
    { marker: `${day}#1`, kind: "track", name: "product_viewed", user: anonId },
    { kind: "identify", user: userId, edge: true },
    { marker: `${day}#3`, kind: "track", name: "order_completed", user: userId },
    { marker: `${day}#4`, kind: "track", name: "결제_완료 🎉", user: userId },
    { marker: `${day}#5`, kind: "page", user: userId },
    { marker: `${day}#6`, kind: "screen", user: userId },
    { marker: `${day}#7`, kind: "group" },
    { kind: "alias", user: aliasOldId, edge: true },
    { marker: `${day}#9`, kind: "track", name: "$set", user: userId },
    { marker: `${day}#marker`, kind: "track", name: "$hapsu_seed_marker" },
  ];

  return {
    generatorVersion: SEED_GENERATOR_VERSION,
    seed,
    day,
    markerEventId,
    calls,
    events: rawEvents,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderMacLaunchdPlist(repoRoot: string, stateDir?: string): string {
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
  <string>dev.hapsu.harness.seed-posthog</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>--experimental-strip-types</string>
    <string>${cliPath}</string>
    <string>seed</string>
    <string>posthog</string>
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
  <string>${logDir}/seed-posthog.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/seed-posthog.err.log</string>
</dict>
</plist>
`;
}

function redactSecret(text: string, secret: string): string {
  const redacted = secret.length >= 4 ? text.split(secret).join("<REDACTED>") : text;
  return redacted.slice(0, 300);
}

export async function runPostHogSeedCommand(
  args: readonly string[],
  options: { readonly now?: Date | undefined } = {},
): Promise<number> {
  const service = args.find((a) => !a.startsWith("-"));
  if (!service) {
    console.error(
      "Usage: pnpm harness seed <service> [--dry-run] [--allow-midnight] [--force] [--print-launchd]\nCurrently implemented: posthog",
    );
    return 1;
  }
  if (service !== "posthog") {
    console.log(
      `UNAVAILABLE[no tool]: seed job for "${service}" starts when \`hapsu import ${service}\` is built (§9.5).`,
    );
    return 2;
  }

  const repoRoot = path.resolve(import.meta.dirname, "../..");
  if (args.includes("--print-launchd")) {
    console.log(renderMacLaunchdPlist(repoRoot));
    return 0;
  }

  const dryRun = args.includes("--dry-run");
  const allowMidnight = args.includes("--allow-midnight");
  const force = args.includes("--force");
  const now = options.now ?? new Date();
  const day = now.toISOString().slice(0, 10);

  // Block within 10 minutes of UTC midnight (00:00..00:09 or 23:50..23:59) because PostHog partitions by created_at day (§9.2).
  const minsOfDay = now.getUTCHours() * 60 + now.getUTCMinutes();
  if ((minsOfDay < 10 || minsOfDay >= 1430) && !allowMidnight && !dryRun) {
    console.error(
      `BLOCKED_ENV: current UTC time (${now.toISOString()}) is within 10 minutes of UTC midnight; run away from midnight or pass --allow-midnight.`,
    );
    return 2;
  }

  const slice = generatePostHogSeedSlice({ day, now });
  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dry_run: true,
          service: "posthog",
          day: slice.day,
          generator_version: slice.generatorVersion,
          seed: slice.seed,
          event_count: slice.events.length,
          marker_event_id: slice.markerEventId,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const { state, credentials } = inspectStateDir();
  if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
    console.error("BLOCKED_ENV: harness state directory or projects.json is missing/invalid.");
    return 2;
  }
  if (state.credentialsModeError) {
    console.error(`BLOCKED_CREDENTIALS: ${state.credentialsModeError}`);
    return 2;
  }

  const seededProject = state.projects.projects.find(
    (p) => p.service === "posthog" && p.role === "seeded",
  );
  if (!seededProject) {
    console.error("BLOCKED_ENV: no posthog project with role 'seeded' in projects.json.");
    return 2;
  }

  const writeKey = credentials.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY;
  if (!writeKey) {
    console.error("BLOCKED_CREDENTIALS: HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY is missing.");
    return 2;
  }
  if (writeKey.startsWith("phx_")) {
    console.error(
      "BLOCKED_CREDENTIALS: HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY starts with 'phx_' (Personal API Key); expected a PostHog Project API Key ('phc_...').",
    );
    return 2;
  }

  const ledger = readSeedLedger(state.stateDir, "posthog");
  if (ledger.days[day] && !force) {
    console.log(
      `ALREADY_SEEDED: posthog/seeded day ${day} was already seeded at ${ledger.days[day].seeded_at} (${ledger.days[day].event_count} events). Pass --force to re-send.`,
    );
    return 0;
  }

  const ingestHost = seededProject.host.replace(/\/$/, "");
  const res = await fetch(`${ingestHost}/batch/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: writeKey,
      sent_at: now.toISOString(),
      batch: slice.events,
    }),
  });
  const text = await res.text();
  if (res.status === 429) {
    console.error("BLOCKED_RATE_LIMIT: PostHog returned HTTP 429 while seeding.");
    return 2;
  }
  if (!res.ok) {
    console.error(
      `FAIL: PostHog seed POST /batch/ returned HTTP ${res.status}: ${redactSecret(text, writeKey)}`,
    );
    return 1;
  }

  const receipt = {
    day: slice.day,
    generator_version: slice.generatorVersion,
    seed: slice.seed,
    event_count: slice.events.length,
    seeded_at: now.toISOString(),
    marker_event_id: slice.markerEventId,
  };
  writeSeedLedgerRecord(state.stateDir, "posthog", receipt);
  console.log(
    `PASS: seeded posthog/seeded day=${receipt.day} (${receipt.event_count} events, generator=${receipt.generator_version}, marker=${receipt.marker_event_id})`,
  );
  return 0;
}
