import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface LedgerEntry {
  readonly at: string;
  readonly op: string;
}

export interface ProjectLedger {
  readonly version: 1;
  readonly service: string;
  readonly role: string;
  readonly requests: readonly LedgerEntry[];
}

export interface BudgetCheckResult {
  readonly ok: boolean;
  readonly usedInLastHour: number;
  readonly limitPerHour: number;
  readonly remaining: number;
}

const ONE_HOUR_MS = 60 * 60 * 1000;

function ledgerFilePath(stateDir: string, service: string, role: string): string {
  return path.join(stateDir, "ledger", `${service}-${role}.json`);
}

function lockFilePath(stateDir: string, service: string, role: string): string {
  return path.join(stateDir, "ledger", `${service}-${role}.lock`);
}

function withLedgerLock<T>(stateDir: string, service: string, role: string, fn: () => T): T {
  const dir = path.join(stateDir, "ledger");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = lockFilePath(stateDir, service, role);

  let fd: number | undefined;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      // Clear stale lock older than 30 s.
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 30_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      const waitUntil = Date.now() + 50;
      while (Date.now() < waitUntil) {
        // brief synchronous spin for local lock contention
      }
    }
  }
  if (fd === undefined) {
    throw new Error(`Timed out acquiring ledger lock: ${lockPath}`);
  }
  try {
    fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore already removed
      }
    }
  }
}

function readLedgerUnlocked(filePath: string, service: string, role: string): ProjectLedger {
  if (!fs.existsSync(filePath)) {
    return { version: 1, service, role, requests: [] };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ProjectLedger>;
  return {
    version: 1,
    service: raw.service ?? service,
    role: raw.role ?? role,
    requests: Array.isArray(raw.requests) ? raw.requests : [],
  };
}

function writeAtomicMode600(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Read-only check of whether `needed` requests fit inside the per-project hourly budget (§9.5).
 * Used by `preflight()` so a full ledger returns `BLOCKED_RATE_LIMIT` before sending any probes.
 */
export function peekProjectBudget(options: {
  readonly stateDir: string;
  readonly service: string;
  readonly role: string;
  readonly limitPerHour: number;
  readonly needed?: number | undefined;
  readonly now?: Date | undefined;
}): BudgetCheckResult {
  const now = options.now ?? new Date();
  const needed = options.needed ?? 1;
  const cutoff = now.getTime() - ONE_HOUR_MS;
  const filePath = ledgerFilePath(options.stateDir, options.service, options.role);
  const ledger = readLedgerUnlocked(filePath, options.service, options.role);
  const recent = ledger.requests.filter((r) => {
    const parsed = Date.parse(r.at);
    return Number.isNaN(parsed) || parsed > cutoff;
  });
  const remaining = Math.max(0, options.limitPerHour - recent.length);
  return {
    ok: remaining >= needed,
    usedInLastHour: recent.length,
    limitPerHour: options.limitPerHour,
    remaining,
  };
}

/**
 * Checks and records one request against the per-project hourly request budget (§9.5).
 * Never retries on budget exhaustion: returns `{ ok: false }` so callers stop with `BLOCKED_RATE_LIMIT`.
 */
export function consumeProjectBudget(options: {
  readonly stateDir: string;
  readonly service: string;
  readonly role: string;
  readonly limitPerHour: number;
  readonly op: string;
  readonly now?: Date | undefined;
}): BudgetCheckResult {
  const now = options.now ?? new Date();
  const cutoff = now.getTime() - ONE_HOUR_MS;
  const filePath = ledgerFilePath(options.stateDir, options.service, options.role);

  return withLedgerLock(options.stateDir, options.service, options.role, () => {
    const ledger = readLedgerUnlocked(filePath, options.service, options.role);
    // Keep entries within the rolling 1-hour window AND conservatively keep any unparseable timestamp.
    const recent = ledger.requests.filter((r) => {
      const parsed = Date.parse(r.at);
      return Number.isNaN(parsed) || parsed >= cutoff;
    });
    if (recent.length >= options.limitPerHour) {
      return {
        ok: false,
        usedInLastHour: recent.length,
        limitPerHour: options.limitPerHour,
        remaining: 0,
      };
    }
    const updated: ProjectLedger = {
      version: 1,
      service: options.service,
      role: options.role,
      requests: [...recent, { at: now.toISOString(), op: options.op }],
    };
    writeAtomicMode600(filePath, `${JSON.stringify(updated, null, 2)}\n`);
    return {
      ok: true,
      usedInLastHour: updated.requests.length,
      limitPerHour: options.limitPerHour,
      remaining: Math.max(0, options.limitPerHour - updated.requests.length),
    };
  });
}

export interface SeedLedgerRecord {
  readonly day: string;
  readonly generator_version: string;
  readonly seed: string;
  readonly event_count: number;
  readonly seeded_at: string;
  readonly marker_event_id: string;
}

export interface SeedLedger {
  readonly version: 1;
  readonly service: string;
  readonly days: Record<string, SeedLedgerRecord>;
}

export function readSeedLedger(stateDir: string, service: string): SeedLedger {
  const filePath = path.join(stateDir, "ledger", `seed-${service}.json`);
  if (!fs.existsSync(filePath)) {
    return { version: 1, service, days: {} };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<SeedLedger>;
  return {
    version: 1,
    service: raw.service ?? service,
    days: raw.days && typeof raw.days === "object" ? raw.days : {},
  };
}

const SEED_DAY_LOCK_STALE_MS = 5 * 60 * 1000;

interface SeedDayLockPayload {
  readonly pid: number;
  readonly token: string;
  readonly acquired_at: string;
}

function parseSeedDayLock(raw: string): SeedDayLockPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SeedDayLockPayload>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.acquired_at === "string"
    ) {
      return { pid: parsed.pid, token: parsed.token, acquired_at: parsed.acquired_at };
    }
    return null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface SeedDayLockHandle {
  readonly lockPath: string;
  release(): void;
}

/**
 * Reserves `(service, day)` exclusively before sending a seed slice so concurrent invocations
 * cannot deliver overlapping writes to the same UTC day. Fail-fast: returns `null` if an active
 * lock is already held. Live owners stay exclusive across delays/suspension (never evicted by
 * mtime while their PID is alive), and `release()` only unlinks if the lock file still matches
 * this handle's unique ownership token.
 */
export function acquireSeedDayLock(
  stateDir: string,
  service: string,
  day: string,
): SeedDayLockHandle | null {
  const dir = path.join(stateDir, "ledger");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, `seed-${service}-${day}.lock`);
  const token = crypto.randomUUID();
  const payload = `${JSON.stringify({
    pid: process.pid,
    token,
    acquired_at: new Date().toISOString(),
  })}\n`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            const current = parseSeedDayLock(fs.readFileSync(lockPath, "utf8"));
            if (current?.token !== token) return;
            fs.unlinkSync(lockPath);
          } catch {
            // ignore already removed
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        const existing = parseSeedDayLock(fs.readFileSync(lockPath, "utf8"));
        if (existing) {
          if (isProcessAlive(existing.pid)) {
            return null;
          }
          // Owner process is confirmed dead (ESRCH): evict dead lock only if still the same token.
          const reread = parseSeedDayLock(fs.readFileSync(lockPath, "utf8"));
          if (reread?.token === existing.token) {
            fs.unlinkSync(lockPath);
            continue;
          }
          return null;
        }
        // Unparseable/corrupt lock file: evict only after stale grace window.
        if (Date.now() - stat.mtimeMs > SEED_DAY_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        return null;
      }
      return null;
    }
  }
  return null;
}

export function writeSeedLedgerRecord(
  stateDir: string,
  service: string,
  record: SeedLedgerRecord,
): void {
  const dir = path.join(stateDir, "ledger");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `seed-${service}.json`);
  withLedgerLock(stateDir, service, "seed", () => {
    const current = readSeedLedger(stateDir, service);
    const updated: SeedLedger = {
      version: 1,
      service,
      days: { ...current.days, [record.day]: record },
    };
    writeAtomicMode600(filePath, `${JSON.stringify(updated, null, 2)}\n`);
  });
}
