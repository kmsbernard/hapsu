/**
 * Seed freshness for the PostHog seeded project (G-09, completion criterion C4).
 *
 * `readableDays` has two different bounds, and only the second one is the horizon:
 *
 * - Close delay (measured). A seeded UTC day becomes readable 72 hours after it
 *   starts, which is 48 hours after it ends (`latestClosedDay = (now − 48h).date() − 1 day`,
 *   design §9.2). H0 recorded day 2026-12-05 as readable from 2026-12-08.
 *   Nightly Import Verification run 48131106549 (2026-12-08 18:30 UTC) imported
 *   `2026-12-05..2026-12-05` and passed, so a seed of age 3 days is still readable.
 *   That run measures the floor. It does not measure when the day stops being readable.
 *
 * - Expiry horizon (inferred, not measured on this project). PostHog's free plan
 *   keeps events for 1 year (https://posthog.com/docs/data/events-retention, read
 *   2026-12-08). H0 recorded the plan tier as a human assertion, not an API read;
 *   the disposable projects were created as free-plan projects. A paid plan retains
 *   longer, so 365 days is the shorter documented bound.
 *
 *   The other "7 day" figures are not this horizon. PostHog's batch-export SQL
 *   keeps events whose client `timestamp` is at least `interval_start − lookback`
 *   (`DEFAULT_TIMESTAMP_LOOKBACK_DAYS = 7` in PostHog `posthog/settings/batch_exports.py`).
 *   Seeded events are captured with `timestamp` about equal to arrival, on the seed
 *   day, so that predicate does not drop them at age 7. Design §9.1 states the same
 *   rule: the export omits events whose timestamp is more than 7 days before arrival.
 *   One file-download request covers at most one week, and the downloaded file is
 *   kept for one week (https://posthog.com/docs/data-pipelines/file-download-exports).
 *   Neither is how long the source events stay exportable. Hapsu's own import window
 *   is 365 days (spec 6.9) and is not tighter than the vendor figure.
 *
 * Provisional horizon: 365 days. Status: inferred. Every Check D log prints
 * `age_days` and `days_remaining` so a later run that loses the day is the
 * measurement that should replace this number.
 *
 * The check fails closed at horizon − 1 day: `now >= seed_day + horizon − 1 day`
 * returns `BLOCKED_STALE_SEED`. A missing or unparseable ledger does too.
 * The ledger comparison is the sorted UTC day set (sha256 of those days), which
 * is the non-secret identity of `ledger/seed-posthog.json`. The secret body is
 * never printed. Ops Alert already treats `BLOCKED_*` as a failure (G-02).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessStateDir } from "../cli/state-dir.ts";

/** Days a closed PostHog seed day stays inside the freshness check. Inferred; see the module comment. */
export const POSTHOG_SEED_READABLE_HORIZON_DAYS = 365;

/**
 * Hours after a UTC day's start before that day is closed.
 * 48 hours after the day ends is 72 hours after it starts (design §9.2).
 */
export const POSTHOG_SEED_CLOSED_WINDOW_HOURS = 72;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type SeedAgeReason =
  | "ok"
  | "missing_ledger"
  | "unparseable_ledger"
  | "missing_mirror"
  | "unparseable_mirror"
  | "ledger_mismatch"
  | "not_closed"
  | "stale";

export interface SeedAgeResult {
  readonly ok: boolean;
  readonly verdict: "PASS" | "BLOCKED_STALE_SEED";
  readonly reason: SeedAgeReason;
  readonly service: string;
  readonly day: string | null;
  readonly ageDays: number | null;
  readonly daysRemaining: number | null;
  readonly horizonDays: number;
  readonly line: string;
  readonly detail: string;
}

export interface EvaluateSeedAgeInput {
  readonly now: Date;
  /** Raw ledger JSON. `null` means the file is missing. */
  readonly ledgerText: string | null;
  /** Raw committed mirror JSON. `null` means the mirror file is missing. */
  readonly mirrorText: string | null;
  readonly horizonDays?: number;
  readonly closedWindowHours?: number;
  readonly service?: string;
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addUtcDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDay(d);
}

export function isUtcDay(day: string): boolean {
  const match = DAY_RE.exec(day);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (month < 1 || month > 12 || date < 1 || date > 31) return false;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === date
  );
}

function ageDays(seedDay: string, now: Date): number {
  const start = Date.parse(`${seedDay}T00:00:00.000Z`);
  const today = Date.parse(`${utcDay(now)}T00:00:00.000Z`);
  return Math.round((today - start) / 86_400_000);
}

function daySetHash(days: readonly string[]): string {
  return createHash("sha256")
    .update([...days].sort().join("\n"))
    .digest("hex");
}

function parseDaySet(
  text: string,
): { readonly ok: true; readonly days: readonly string[] } | { readonly ok: false } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false };
  const days = (raw as { days?: unknown }).days;
  if (typeof days !== "object" || days === null || Array.isArray(days)) return { ok: false };
  const keys: string[] = [];
  for (const [key, value] of Object.entries(days)) {
    if (!isUtcDay(key)) return { ok: false };
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false };
    const recorded = (value as { day?: unknown }).day;
    if (recorded !== undefined && recorded !== key) return { ok: false };
    keys.push(key);
  }
  return { ok: true, days: keys };
}

function sameDaySet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const b = new Set(right);
  return left.every((day) => b.has(day));
}

function formatLine(parts: {
  readonly service: string;
  readonly day: string | null;
  readonly ageDays: number | null;
  readonly daysRemaining: number | null;
  readonly horizonDays: number;
  readonly verdict: "PASS" | "BLOCKED_STALE_SEED";
  readonly reason: SeedAgeReason;
  readonly extra?: string;
}): string {
  const day = parts.day ?? "none";
  const age = parts.ageDays === null ? "none" : String(parts.ageDays);
  const remaining = parts.daysRemaining === null ? "none" : String(parts.daysRemaining);
  const reason = parts.verdict === "PASS" ? "" : ` reason=${parts.reason}`;
  const extra = parts.extra ? ` ${parts.extra}` : "";
  return `seed-age: service=${parts.service} day=${day} age_days=${age} days_remaining=${remaining} horizon_days=${parts.horizonDays} verdict=${parts.verdict}${reason}${extra}`;
}

function blocked(input: {
  readonly service: string;
  readonly horizonDays: number;
  readonly reason: Exclude<SeedAgeReason, "ok">;
  readonly detail: string;
  readonly extra?: string;
  readonly day?: string | null;
  readonly ageDays?: number | null;
  readonly daysRemaining?: number | null;
}): SeedAgeResult {
  const line = formatLine({
    service: input.service,
    day: input.day ?? null,
    ageDays: input.ageDays ?? null,
    daysRemaining: input.daysRemaining ?? null,
    horizonDays: input.horizonDays,
    verdict: "BLOCKED_STALE_SEED",
    reason: input.reason,
    ...(input.extra ? { extra: input.extra } : {}),
  });
  return {
    ok: false,
    verdict: "BLOCKED_STALE_SEED",
    reason: input.reason,
    service: input.service,
    day: input.day ?? null,
    ageDays: input.ageDays ?? null,
    daysRemaining: input.daysRemaining ?? null,
    horizonDays: input.horizonDays,
    line,
    detail: `${line}. ${input.detail}`,
  };
}

/**
 * Freshness of the latest closed seeded day. `now` is the clock.
 * Fails closed when the ledger or the mirror is missing, unparseable, or a different day set.
 */
export function evaluateSeedAge(input: EvaluateSeedAgeInput): SeedAgeResult {
  const service = input.service ?? "posthog";
  const horizonDays = input.horizonDays ?? POSTHOG_SEED_READABLE_HORIZON_DAYS;
  const closedWindowHours = input.closedWindowHours ?? POSTHOG_SEED_CLOSED_WINDOW_HOURS;
  if (!Number.isInteger(horizonDays) || horizonDays < 1) {
    return blocked({
      service,
      horizonDays: Number.isInteger(horizonDays) ? horizonDays : 0,
      reason: "stale",
      detail: "The seed horizon is not a positive number of days.",
    });
  }

  if (input.mirrorText === null) {
    return blocked({
      service,
      horizonDays,
      reason: "missing_mirror",
      detail: `Committed seed mirror ledger/seed-${service}.json is missing.`,
    });
  }
  const mirror = parseDaySet(input.mirrorText);
  if (!mirror.ok) {
    return blocked({
      service,
      horizonDays,
      reason: "unparseable_mirror",
      detail: `Committed seed mirror ledger/seed-${service}.json is not a seed ledger.`,
    });
  }
  if (input.ledgerText === null) {
    return blocked({
      service,
      horizonDays,
      reason: "missing_ledger",
      detail: `The seed ledger is missing. Check D writes it from the ledger secret; locally it is ledger/seed-${service}.json in the harness state directory. Run \`pnpm harness seed ${service}\` and refresh the secret so the two day sets match.`,
    });
  }
  const ledger = parseDaySet(input.ledgerText);
  if (!ledger.ok) {
    return blocked({
      service,
      horizonDays,
      reason: "unparseable_ledger",
      detail:
        "The seed ledger is not valid JSON or is not a seed ledger. Its contents were not printed.",
    });
  }
  if (!sameDaySet(ledger.days, mirror.days)) {
    return blocked({
      service,
      horizonDays,
      reason: "ledger_mismatch",
      extra: `runtime_day_count=${ledger.days.length} mirror_day_count=${mirror.days.length} runtime_day_sha256=${daySetHash(ledger.days)} mirror_day_sha256=${daySetHash(mirror.days)}`,
      detail: `The ledger day set does not match the committed mirror. Update ledger/seed-${service}.json and the ledger secret together. The secret was not printed.`,
    });
  }

  const cutoff = utcDay(new Date(input.now.getTime() - closedWindowHours * 3600 * 1000));
  const closed = ledger.days.filter((day) => day <= cutoff).sort();
  const selected = closed[closed.length - 1];
  if (!selected) {
    const newest = [...ledger.days].sort().at(-1);
    const detail = newest
      ? `No closed readable seeded day yet (latest seeded day is ${newest}; readable starting ${addUtcDays(newest, 3)} UTC)`
      : `No seeded day recorded in seed-${service}.json; run \`pnpm harness seed ${service}\` first`;
    return blocked({
      service,
      horizonDays,
      reason: "not_closed",
      detail,
    });
  }

  const age = ageDays(selected, input.now);
  const daysRemaining = horizonDays - 1 - age;
  if (utcDay(input.now) >= addUtcDays(selected, horizonDays - 1)) {
    const line = formatLine({
      service,
      day: selected,
      ageDays: age,
      daysRemaining,
      horizonDays,
      verdict: "BLOCKED_STALE_SEED",
      reason: "stale",
    });
    return {
      ok: false,
      verdict: "BLOCKED_STALE_SEED",
      reason: "stale",
      service,
      day: selected,
      ageDays: age,
      daysRemaining,
      horizonDays,
      line,
      detail: `${line}. Re-seed the newest UTC day with \`pnpm harness seed ${service}\`, then update the committed mirror and the ledger secret together.`,
    };
  }

  const line = formatLine({
    service,
    day: selected,
    ageDays: age,
    daysRemaining,
    horizonDays,
    verdict: "PASS",
    reason: "ok",
  });
  return {
    ok: true,
    verdict: "PASS",
    reason: "ok",
    service,
    day: selected,
    ageDays: age,
    daysRemaining,
    horizonDays,
    line,
    detail: `${line}. PostHog seeded project and closed day ${selected} are inside the freshness horizon.`,
  };
}

export function seedMirrorPath(repoRoot: string, service: string): string {
  return path.join(repoRoot, "ledger", `seed-${service}.json`);
}

export function seedLedgerPath(stateDir: string, service: string): string {
  return path.join(stateDir, "ledger", `seed-${service}.json`);
}

function readText(filePath: string): string | null | "unreadable" {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return "unreadable";
  }
}

export function loadSeedAge(options: {
  readonly service?: string;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly repoRoot?: string;
  readonly horizonDays?: number;
  readonly closedWindowHours?: number;
}): SeedAgeResult {
  const service = options.service ?? "posthog";
  const repoRoot = options.repoRoot ?? path.resolve(import.meta.dirname, "../..");
  const env = options.env ?? process.env;
  const stateDir = resolveHarnessStateDir(env);
  const mirror = readText(seedMirrorPath(repoRoot, service));
  const ledger = readText(seedLedgerPath(stateDir, service));
  const mirrorText = mirror === "unreadable" ? "{" : mirror;
  const ledgerText = ledger === "unreadable" ? "{" : ledger;
  return evaluateSeedAge({
    now: options.now ?? new Date(),
    mirrorText,
    ledgerText,
    service,
    ...(options.horizonDays !== undefined ? { horizonDays: options.horizonDays } : {}),
    ...(options.closedWindowHours !== undefined
      ? { closedWindowHours: options.closedWindowHours }
      : {}),
  });
}

export function runSeedAge(args: readonly string[]): number {
  let service = "posthog";
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--service") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        process.stderr.write("seed-age: --service requires a service name\n");
        return 1;
      }
      service = value;
      i++;
      continue;
    }
    process.stderr.write(`seed-age: unknown argument ${arg ?? ""}\n`);
    return 1;
  }

  const result = loadSeedAge({ service });
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.ok,
          verdict: result.verdict,
          reason: result.reason,
          service: result.service,
          day: result.day,
          ageDays: result.ageDays,
          daysRemaining: result.daysRemaining,
          horizonDays: result.horizonDays,
          line: result.line,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(`${result.line}\n`);
  }
  const summary = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (summary) {
    try {
      fs.appendFileSync(summary, `${result.line}\n`);
    } catch {
      // The job log already has the line. A summary write failure is not a seed verdict.
    }
  }
  return result.ok ? 0 : 2;
}
