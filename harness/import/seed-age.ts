/**
 * Seed freshness for the PostHog seeded project (G-09).
 *
 * Two different bounds:
 *
 * - Close delay (measured). A seeded UTC day becomes readable 72 hours after it
 *   starts (design §9.2). That is when `readableDays` starts, not when it ends.
 *   Design §9.4's "about three days back" is this close delay.
 *
 * - Readable horizon. The only measured read is Check D run 48131106549, which
 *   imported 2026-12-05 on 2026-12-08 and passed (age 3). That age is a lower
 *   bound: the oldest age that has passed. It is not an expiry. PostHog's public
 *   docs do not pin a query or import window that expires a seeded day whose
 *   timestamp is the seed day. Free-plan retention
 *   (https://posthog.com/docs/data/events-retention) is how long events are kept,
 *   not this window, so 365 stays an unverified assumption and does not arm
 *   `BLOCKED_STALE_SEED`. A measured assumption would still fail at horizon − 1 day.
 *
 * Nightly Check D appends `(seed day, age, PASS|FAIL)` to an uncommitted
 * observation log. The effective horizon is the max PASS age across the measured
 * floor and that log. If Check D fails while seed-age said fresh, the verdict is
 * `BLOCKED_STALE_SEED_SUSPECTED` so Ops Alert names that verdict.
 *
 * The ledger comparison is the sorted UTC day set. The secret body is never printed.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessStateDir } from "../cli/state-dir.ts";

/**
 * Unverified assumption. `measured: false` means this number is not the horizon.
 * Retention is not the readableDays window, and no public PostHog doc pins one.
 */
export const POSTHOG_SEED_HORIZON_ASSUMPTION = {
  days: 365,
  measured: false,
  source:
    "https://posthog.com/docs/data/events-retention is free-plan event retention, not the readableDays window. Design section 9.4 about three days is the close delay. No public PostHog doc pins a query or import window that expires a seeded day. The only measured read passed at age 3.",
} as const;

export interface SeedHorizonAssumption {
  readonly days: number;
  readonly measured: boolean;
  readonly source: string;
}

export interface SeedObservation {
  readonly day: string;
  readonly ageDays: number;
  readonly verdict: "PASS" | "FAIL";
}

/** The one Check D read that has passed. Age 3 on 2026-12-08, run 48131106549. */
export const POSTHOG_SEED_MEASURED_READS: readonly SeedObservation[] = [
  { day: "2026-12-05", ageDays: 3, verdict: "PASS" },
];

export const BLOCKED_STALE_SEED_SUSPECTED = "BLOCKED_STALE_SEED_SUSPECTED";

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
  /** Effective horizon: measured assumption, otherwise the observed lower bound. */
  readonly horizonDays: number | null;
  readonly assumedHorizonDays: number;
  readonly horizonMeasured: boolean;
  readonly observedHorizonDays: number | null;
  readonly unverifiedLine: string | null;
  readonly line: string;
  readonly detail: string;
}

export interface EvaluateSeedAgeInput {
  readonly now: Date;
  /** Raw ledger JSON. `null` means the file is missing. */
  readonly ledgerText: string | null;
  /** Raw committed mirror JSON. `null` means the mirror file is missing. */
  readonly mirrorText: string | null;
  readonly horizon?: SeedHorizonAssumption;
  readonly observations?: readonly SeedObservation[];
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

/** Oldest PASS age. FAIL rows do not move the bound. `null` when nothing has passed. */
export function observedHorizonDays(observations: readonly SeedObservation[]): number | null {
  let oldest: number | null = null;
  for (const observation of observations) {
    if (observation.verdict !== "PASS") continue;
    if (!Number.isInteger(observation.ageDays) || observation.ageDays < 0) continue;
    if (oldest === null || observation.ageDays > oldest) oldest = observation.ageDays;
  }
  return oldest;
}

export function effectiveObservedHorizon(extra: readonly SeedObservation[] = []): number | null {
  return observedHorizonDays([...POSTHOG_SEED_MEASURED_READS, ...extra]);
}

export function parseSeedObservations(text: string): {
  readonly observations: readonly SeedObservation[];
  readonly skippedLines: number;
} {
  const observations: SeedObservation[] = [];
  let skippedLines = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skippedLines += 1;
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      skippedLines += 1;
      continue;
    }
    const record = parsed as { day?: unknown; age_days?: unknown; verdict?: unknown };
    if (!isUtcDay(typeof record.day === "string" ? record.day : "")) {
      skippedLines += 1;
      continue;
    }
    if (!Number.isInteger(record.age_days) || (record.age_days as number) < 0) {
      skippedLines += 1;
      continue;
    }
    if (record.verdict !== "PASS" && record.verdict !== "FAIL") {
      skippedLines += 1;
      continue;
    }
    observations.push({
      day: record.day as string,
      ageDays: record.age_days as number,
      verdict: record.verdict,
    });
  }
  return { observations, skippedLines };
}

export function appendSeedObservation(logText: string, observation: SeedObservation): string {
  const line = JSON.stringify({
    day: observation.day,
    age_days: observation.ageDays,
    verdict: observation.verdict,
  });
  const base = logText.length === 0 || logText.endsWith("\n") ? logText : `${logText}\n`;
  return `${base}${line}\n`;
}

export function seedAgeSaysFresh(detail: string): boolean {
  return detail.includes("seed-age:") && /\bverdict=PASS\b/.test(detail);
}

/** Check D failed on a seed that seed-age still called fresh. Otherwise leave the verdict. */
export function verdictWhenCheckDFails(input: {
  readonly seedAgeOk: boolean;
  readonly seedAgeDetail: string;
  readonly checkVerdict: string;
}): string {
  if (input.checkVerdict !== "FAIL") return input.checkVerdict;
  if (input.seedAgeOk && seedAgeSaysFresh(input.seedAgeDetail)) return BLOCKED_STALE_SEED_SUSPECTED;
  return input.checkVerdict;
}

function unverifiedLine(assumption: SeedHorizonAssumption): string | null {
  if (assumption.measured) return null;
  return `horizon unverified: assumed_days=${assumption.days} measured=false source=${assumption.source}`;
}

interface HorizonView {
  readonly assumption: SeedHorizonAssumption;
  readonly observed: number | null;
  readonly effective: number | null;
  readonly unverified: string | null;
}

function horizonView(
  assumption: SeedHorizonAssumption,
  observations: readonly SeedObservation[],
): HorizonView {
  const observed = effectiveObservedHorizon(observations);
  return {
    assumption,
    observed,
    effective: assumption.measured ? assumption.days : observed,
    unverified: unverifiedLine(assumption),
  };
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
  readonly horizonDays: number | null;
  readonly verdict: "PASS" | "BLOCKED_STALE_SEED";
  readonly reason: SeedAgeReason;
  readonly extra?: string;
}): string {
  const day = parts.day ?? "none";
  const age = parts.ageDays === null ? "none" : String(parts.ageDays);
  const horizon = parts.horizonDays === null ? "none" : String(parts.horizonDays);
  const remaining = parts.daysRemaining === null ? "none" : String(parts.daysRemaining);
  const reason = parts.verdict === "PASS" ? "" : ` reason=${parts.reason}`;
  const extra = parts.extra ? ` ${parts.extra}` : "";
  return `seed-age: service=${parts.service} day=${day} age_days=${age} days_remaining=${remaining} horizon_days=${horizon} verdict=${parts.verdict}${reason}${extra}`;
}

function blocked(input: {
  readonly service: string;
  readonly view: HorizonView;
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
    horizonDays: input.view.effective,
    verdict: "BLOCKED_STALE_SEED",
    reason: input.reason,
    ...(input.extra ? { extra: input.extra } : {}),
  });
  const unverified = input.view.unverified ? ` ${input.view.unverified}` : "";
  return {
    ok: false,
    verdict: "BLOCKED_STALE_SEED",
    reason: input.reason,
    service: input.service,
    day: input.day ?? null,
    ageDays: input.ageDays ?? null,
    daysRemaining: input.daysRemaining ?? null,
    horizonDays: input.view.effective,
    assumedHorizonDays: input.view.assumption.days,
    horizonMeasured: input.view.assumption.measured,
    observedHorizonDays: input.view.observed,
    unverifiedLine: input.view.unverified,
    line,
    detail: `${line}. ${input.detail}${unverified}`,
  };
}

/**
 * Freshness of the latest closed seeded day. `now` is the clock.
 * Fails closed when the ledger or the mirror is missing, unparseable, or a different day set.
 */
export function evaluateSeedAge(input: EvaluateSeedAgeInput): SeedAgeResult {
  const service = input.service ?? "posthog";
  const assumption = input.horizon ?? POSTHOG_SEED_HORIZON_ASSUMPTION;
  const view = horizonView(assumption, input.observations ?? []);
  const closedWindowHours = input.closedWindowHours ?? POSTHOG_SEED_CLOSED_WINDOW_HOURS;
  if (!Number.isInteger(assumption.days) || assumption.days < 1) {
    return blocked({
      service,
      view,
      reason: "stale",
      detail: "The seed horizon assumption is not a positive number of days.",
    });
  }

  if (input.mirrorText === null) {
    return blocked({
      service,
      view,
      reason: "missing_mirror",
      detail: `Committed seed mirror ledger/seed-${service}.json is missing.`,
    });
  }
  const mirror = parseDaySet(input.mirrorText);
  if (!mirror.ok) {
    return blocked({
      service,
      view,
      reason: "unparseable_mirror",
      detail: `Committed seed mirror ledger/seed-${service}.json is not a seed ledger.`,
    });
  }
  if (input.ledgerText === null) {
    return blocked({
      service,
      view,
      reason: "missing_ledger",
      detail: `The seed ledger is missing. Check D writes it from the ledger secret; locally it is ledger/seed-${service}.json in the harness state directory. Run \`pnpm harness seed ${service}\` and refresh the secret so the two day sets match.`,
    });
  }
  const ledger = parseDaySet(input.ledgerText);
  if (!ledger.ok) {
    return blocked({
      service,
      view,
      reason: "unparseable_ledger",
      detail:
        "The seed ledger is not valid JSON or is not a seed ledger. Its contents were not printed.",
    });
  }
  if (!sameDaySet(ledger.days, mirror.days)) {
    return blocked({
      service,
      view,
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
      view,
      reason: "not_closed",
      detail,
    });
  }

  const age = ageDays(selected, input.now);
  const daysRemaining = assumption.measured ? assumption.days - 1 - age : null;
  if (assumption.measured && utcDay(input.now) >= addUtcDays(selected, assumption.days - 1)) {
    const line = formatLine({
      service,
      day: selected,
      ageDays: age,
      daysRemaining,
      horizonDays: view.effective,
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
      horizonDays: view.effective,
      assumedHorizonDays: assumption.days,
      horizonMeasured: assumption.measured,
      observedHorizonDays: view.observed,
      unverifiedLine: view.unverified,
      line,
      detail: `${line}. Re-seed the newest UTC day with \`pnpm harness seed ${service}\`, then update the committed mirror and the ledger secret together.`,
    };
  }

  const line = formatLine({
    service,
    day: selected,
    ageDays: age,
    daysRemaining,
    horizonDays: view.effective,
    verdict: "PASS",
    reason: "ok",
  });
  const unverified = view.unverified ? ` ${view.unverified}` : "";
  return {
    ok: true,
    verdict: "PASS",
    reason: "ok",
    service,
    day: selected,
    ageDays: age,
    daysRemaining,
    horizonDays: view.effective,
    assumedHorizonDays: assumption.days,
    horizonMeasured: assumption.measured,
    observedHorizonDays: view.observed,
    unverifiedLine: view.unverified,
    line,
    detail: `${line}.${unverified} PostHog seeded project and closed day ${selected} are inside the recorded observations.`,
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
  readonly horizon?: SeedHorizonAssumption;
  readonly observations?: readonly SeedObservation[];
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
    ...(options.horizon !== undefined ? { horizon: options.horizon } : {}),
    ...(options.observations !== undefined ? { observations: options.observations } : {}),
    ...(options.closedWindowHours !== undefined
      ? { closedWindowHours: options.closedWindowHours }
      : {}),
  });
}

function seedAgePayload(result: SeedAgeResult): Record<string, unknown> {
  return {
    ok: result.ok,
    verdict: result.verdict,
    reason: result.reason,
    service: result.service,
    day: result.day,
    ageDays: result.ageDays,
    daysRemaining: result.daysRemaining,
    horizonDays: result.horizonDays,
    assumedHorizonDays: result.assumedHorizonDays,
    horizonMeasured: result.horizonMeasured,
    observedHorizonDays: result.observedHorizonDays,
    unverifiedLine: result.unverifiedLine,
    line: result.line,
  };
}

function writeSummary(lines: readonly string[]): void {
  const summary = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (!summary) return;
  try {
    fs.appendFileSync(summary, `${lines.join("\n")}\n`);
  } catch {
    // The job log already has the lines. A summary write failure is not a seed verdict.
  }
}

function emitSeedAge(result: SeedAgeResult, json: boolean): void {
  const human = result.unverifiedLine ? [result.line, result.unverifiedLine] : [result.line];
  if (json) {
    process.stdout.write(`${JSON.stringify(seedAgePayload(result), null, 2)}\n`);
  } else {
    process.stdout.write(`${human.join("\n")}\n`);
  }
  writeSummary(human);
}

export function runSeedAge(args: readonly string[]): number {
  if (args[0] === "observe") return runSeedObservation(args.slice(1));
  let service = "posthog";
  let json = false;
  let outPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--service" || arg === "--out") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        process.stderr.write(`seed-age: ${arg} requires a value\n`);
        return 1;
      }
      if (arg === "--service") service = value;
      else outPath = value;
      i++;
      continue;
    }
    process.stderr.write(`seed-age: unknown argument ${arg ?? ""}\n`);
    return 1;
  }

  const result = loadSeedAge({ service });
  emitSeedAge(result, json);
  if (outPath) {
    fs.writeFileSync(outPath, `${JSON.stringify(seedAgePayload(result), null, 2)}\n`);
  }
  return result.ok ? 0 : 2;
}

function runSeedObservation(args: readonly string[]): number {
  let seedAgePath: string | undefined;
  let reportPath: string | undefined;
  let logPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--seed-age-json" || arg === "--report" || arg === "--log") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        process.stderr.write(`seed-age observe: ${arg} requires a path\n`);
        return 1;
      }
      if (arg === "--seed-age-json") seedAgePath = value;
      else if (arg === "--report") reportPath = value;
      else logPath = value;
      i++;
      continue;
    }
    process.stderr.write(`seed-age observe: unknown argument ${arg ?? ""}\n`);
    return 1;
  }
  if (!seedAgePath || !reportPath || !logPath) {
    process.stderr.write("seed-age observe: --seed-age-json, --report, and --log are required\n");
    return 1;
  }

  let seedAge: { day?: unknown; ageDays?: unknown; ok?: unknown };
  try {
    seedAge = JSON.parse(fs.readFileSync(seedAgePath, "utf8")) as typeof seedAge;
  } catch {
    process.stderr.write("seed-age observe: seed-age json is missing or unreadable\n");
    return 1;
  }
  const day = typeof seedAge.day === "string" && isUtcDay(seedAge.day) ? seedAge.day : null;
  const age = Number.isInteger(seedAge.ageDays) ? (seedAge.ageDays as number) : null;
  if (!day || age === null || age < 0) {
    const line = "seed-observation: day=none age_days=none verdict=none";
    process.stdout.write(`${line}\n`);
    writeSummary([line]);
    return 0;
  }

  let reportVerdict = "FAIL";
  try {
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as { verdict?: unknown };
    if (report.verdict === "PASS") reportVerdict = "PASS";
  } catch {
    reportVerdict = "FAIL";
  }
  const observation: SeedObservation = {
    day,
    ageDays: age,
    verdict: reportVerdict === "PASS" ? "PASS" : "FAIL",
  };
  const existing = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const next = appendSeedObservation(existing, observation);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, next);
  const parsed = parseSeedObservations(next);
  const horizon = effectiveObservedHorizon(parsed.observations);
  const line = `seed-observation: day=${observation.day} age_days=${observation.ageDays} verdict=${observation.verdict} observed_horizon_days=${horizon === null ? "none" : String(horizon)}`;
  process.stdout.write(`${line}\n`);
  writeSummary([line]);
  return 0;
}
