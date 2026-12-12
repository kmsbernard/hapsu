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
 * floor and that log. If Check D fails in a stage that reads the seeded export while seed-age
 * said fresh, the verdict is `BLOCKED_STALE_SEED_SUSPECTED` so Ops Alert names that verdict
 * (`IMPORT_SEED_READ_STAGES` in `e2e/src/import-runner.ts`).
 *
 * Reads only the state-directory seed ledger (`<stateDir>/ledger/seed-<service>.json`).
 * The ledger body is never printed.
 */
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
  | "service_mismatch"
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
  readonly horizon?: SeedHorizonAssumption;
  readonly observations?: readonly SeedObservation[];
  /** This service's measured reads; defaults to PostHog's (see `effectiveObservedHorizon`). */
  readonly measuredReads?: readonly SeedObservation[];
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

/**
 * The observed horizon of one service: its own measured reads plus its own observation log.
 * `measured` defaults to PostHog's reads for the callers that predate per-service profiles; every
 * other service passes its own list (often empty), so no service borrows another's evidence.
 */
export function effectiveObservedHorizon(
  extra: readonly SeedObservation[] = [],
  measured: readonly SeedObservation[] = POSTHOG_SEED_MEASURED_READS,
): number | null {
  return observedHorizonDays([...measured, ...extra]);
}

/** Everything seed-age needs to know about one service. Services own theirs (`harness/services`). */
export interface SeedAgeProfile {
  readonly horizon: SeedHorizonAssumption;
  readonly measuredReads: readonly SeedObservation[];
  readonly closedWindowHours: number;
}

export const POSTHOG_SEED_AGE_PROFILE: SeedAgeProfile = {
  horizon: POSTHOG_SEED_HORIZON_ASSUMPTION,
  measuredReads: POSTHOG_SEED_MEASURED_READS,
  closedWindowHours: POSTHOG_SEED_CLOSED_WINDOW_HOURS,
};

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

/**
 * Check D failed in a stage that reads the seeded export (`seedReadFailed`) on a seed that
 * seed-age still called fresh. Otherwise leave the verdict. A failure in a stage that never
 * reads the vendor (provisioning, table wait, teardown) cannot be a stale seed (issue #114).
 * The Check D runner (`e2e/src/import-runner.ts`) calls this; it is the only copy of the rule.
 */
export function verdictWhenCheckDFails(input: {
  readonly seedAgeOk: boolean;
  readonly seedAgeDetail: string;
  readonly checkVerdict: string;
  readonly seedReadFailed: boolean;
}): string {
  if (input.checkVerdict !== "FAIL") return input.checkVerdict;
  if (!input.seedReadFailed) return input.checkVerdict;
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
  measured: readonly SeedObservation[] | undefined,
): HorizonView {
  const observed = effectiveObservedHorizon(observations, measured);
  return {
    assumption,
    observed,
    effective: assumption.measured ? assumption.days : observed,
    unverified: unverifiedLine(assumption),
  };
}

function parseDaySet(
  text: string,
  expectedService: string,
):
  | { readonly ok: true; readonly days: readonly string[] }
  | { readonly ok: false; readonly reason: "unparseable_ledger" | "service_mismatch" } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: "unparseable_ledger" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "unparseable_ledger" };
  }
  const declaredService = (raw as { service?: unknown }).service;
  if (typeof declaredService !== "string" || declaredService.trim().length === 0) {
    return { ok: false, reason: "unparseable_ledger" };
  }
  if (declaredService !== expectedService) {
    return { ok: false, reason: "service_mismatch" };
  }
  const days = (raw as { days?: unknown }).days;
  if (typeof days !== "object" || days === null || Array.isArray(days)) {
    return { ok: false, reason: "unparseable_ledger" };
  }
  const keys: string[] = [];
  for (const [key, value] of Object.entries(days)) {
    if (!isUtcDay(key)) return { ok: false, reason: "unparseable_ledger" };
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, reason: "unparseable_ledger" };
    }
    const recorded = (value as { day?: unknown }).day;
    if (recorded !== undefined && recorded !== key) {
      return { ok: false, reason: "unparseable_ledger" };
    }
    keys.push(key);
  }
  return { ok: true, days: keys };
}

function formatLine(parts: {
  readonly service: string;
  readonly day: string | null;
  readonly ageDays: number | null;
  readonly daysRemaining: number | null;
  readonly horizonDays: number | null;
  readonly verdict: "PASS" | "BLOCKED_STALE_SEED";
  readonly reason: SeedAgeReason;
}): string {
  const day = parts.day ?? "none";
  const age = parts.ageDays === null ? "none" : String(parts.ageDays);
  const horizon = parts.horizonDays === null ? "none" : String(parts.horizonDays);
  const remaining = parts.daysRemaining === null ? "none" : String(parts.daysRemaining);
  const reason = parts.verdict === "PASS" ? "" : ` reason=${parts.reason}`;
  return `seed-age: service=${parts.service} day=${day} age_days=${age} days_remaining=${remaining} horizon_days=${horizon} verdict=${parts.verdict}${reason}`;
}

function blocked(input: {
  readonly service: string;
  readonly view: HorizonView;
  readonly reason: Exclude<SeedAgeReason, "ok">;
  readonly detail: string;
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
 * Fails closed when the ledger is missing, unparseable, or for another service.
 */
export function evaluateSeedAge(input: EvaluateSeedAgeInput): SeedAgeResult {
  const service = input.service ?? "posthog";
  const assumption = input.horizon ?? POSTHOG_SEED_HORIZON_ASSUMPTION;
  const view = horizonView(assumption, input.observations ?? [], input.measuredReads);
  const closedWindowHours = input.closedWindowHours ?? POSTHOG_SEED_CLOSED_WINDOW_HOURS;
  if (!Number.isInteger(assumption.days) || assumption.days < 1) {
    return blocked({
      service,
      view,
      reason: "stale",
      detail: "The seed horizon assumption is not a positive number of days.",
    });
  }

  if (input.ledgerText === null) {
    return blocked({
      service,
      view,
      reason: "missing_ledger",
      detail: `The seed ledger is missing. Check D writes it from the ledger secret; locally it is ledger/seed-${service}.json in the harness state directory. Run \`pnpm harness seed ${service}\` (and refresh the ledger secret for CI).`,
    });
  }
  const ledger = parseDaySet(input.ledgerText, service);
  if (!ledger.ok) {
    return blocked({
      service,
      view,
      reason: ledger.reason,
      detail:
        ledger.reason === "service_mismatch"
          ? `The seed ledger does not match service "${service}". Its contents were not printed.`
          : "The seed ledger is not valid JSON or is not a seed ledger. Its contents were not printed.",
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
      detail: `${line}. Re-seed the newest UTC day with \`pnpm harness seed ${service}\` (and refresh the ledger secret for CI).`,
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
    detail: `${line}.${unverified} The ${service} seeded project and closed day ${selected} are inside the recorded observations.`,
  };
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
  readonly horizon?: SeedHorizonAssumption;
  readonly observations?: readonly SeedObservation[];
  readonly measuredReads?: readonly SeedObservation[];
  readonly closedWindowHours?: number;
}): SeedAgeResult {
  const service = options.service ?? "posthog";
  const env = options.env ?? process.env;
  const stateDir = resolveHarnessStateDir(env);
  const ledger = readText(seedLedgerPath(stateDir, service));
  const ledgerText = ledger === "unreadable" ? "{" : ledger;
  return evaluateSeedAge({
    now: options.now ?? new Date(),
    ledgerText,
    service,
    ...(options.horizon !== undefined ? { horizon: options.horizon } : {}),
    ...(options.observations !== undefined ? { observations: options.observations } : {}),
    ...(options.measuredReads !== undefined ? { measuredReads: options.measuredReads } : {}),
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

/** Resolves a service's seed-age profile; `null` for a service with no seeded import. */
export type SeedAgeProfileLookup = (service: string) => SeedAgeProfile | null;

const POSTHOG_ONLY: SeedAgeProfileLookup = (service) =>
  service === "posthog" ? POSTHOG_SEED_AGE_PROFILE : null;

export function runSeedAge(
  args: readonly string[],
  profileFor: SeedAgeProfileLookup = POSTHOG_ONLY,
): number {
  if (args[0] === "observe") return runSeedObservation(args.slice(1), profileFor);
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

  const profile = profileFor(service);
  if (!profile) {
    process.stderr.write(`seed-age: no seed-age profile for service "${service}"\n`);
    return 1;
  }
  const result = loadSeedAge({
    service,
    horizon: profile.horizon,
    measuredReads: profile.measuredReads,
    closedWindowHours: profile.closedWindowHours,
  });
  emitSeedAge(result, json);
  if (outPath) {
    fs.writeFileSync(outPath, `${JSON.stringify(seedAgePayload(result), null, 2)}\n`);
  }
  return result.ok ? 0 : 2;
}

function runSeedObservation(args: readonly string[], profileFor: SeedAgeProfileLookup): number {
  let service = "posthog";
  let seedAgePath: string | undefined;
  let reportPath: string | undefined;
  let logPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--seed-age-json" || arg === "--report" || arg === "--log" || arg === "--service") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        process.stderr.write(`seed-age observe: ${arg} requires a value\n`);
        return 1;
      }
      if (arg === "--service") service = value;
      else if (arg === "--seed-age-json") seedAgePath = value;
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
  const profile = profileFor(service);
  if (!profile) {
    process.stderr.write(`seed-age observe: no seed-age profile for service "${service}"\n`);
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
  // The log is this service's own (the workflow keeps one artifact per service).
  const horizon = effectiveObservedHorizon(parsed.observations, profile.measuredReads);
  const line = `seed-observation: day=${observation.day} age_days=${observation.ageDays} verdict=${observation.verdict} observed_horizon_days=${horizon === null ? "none" : String(horizon)}`;
  process.stdout.write(`${line}\n`);
  writeSummary([line]);
  return 0;
}
