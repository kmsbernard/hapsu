// spec: 6.7.requirements
// The per-key byte quota (src/quota/): the object's accounting, the isolate gate's chunked
// reservations, period rollover, concurrency and the failure modes, against the real
// SQLite-backed Durable Object in the Workers runtime. Each QuotaGate stands in for one isolate.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHUNKS_PER_DAY,
  CHUNKS_PER_HOUR,
  chunkBytesFor,
  DEFAULT_QUOTA,
  periods,
  type QuotaConfig,
  quotaConfig,
} from "../src/quota/config.ts";
import {
  FIRST_CHUNK_BYTES,
  type QuotaDecision,
  QuotaGate,
  RECHECK_MS,
  type Reserver,
  UNAVAILABLE_BACKOFF_MS,
} from "../src/quota/gate.ts";
import type { ReserveReply, ReserveRequest, WriteKeyQuota } from "../src/quota/object.ts";

const MB = 1_000_000;
const HOUR = 3_600_000;
// 2026-11-29 13:00:00 UTC.
const T0 = Date.UTC(2026, 10, 29, 13, 0, 0);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function namespace() {
  const ns = env.WRITE_KEY_QUOTA;
  if (!ns) throw new Error("WRITE_KEY_QUOTA binding missing in the test config");
  return ns;
}

/** A fresh object name (a key hash in production). */
function keyId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

const realReserver: Reserver = (id, req) => namespace().getByName(id).reserve(req);

async function setBudget(id: string, day: number | null, hour: number | null): Promise<void> {
  await runInDurableObject(namespace().getByName(id), (_: WriteKeyQuota, state) => {
    state.storage.sql.exec("DELETE FROM budget");
    if (day !== null) state.storage.sql.exec("INSERT INTO budget VALUES ('day', ?)", day);
    if (hour !== null) state.storage.sql.exec("INSERT INTO budget VALUES ('hour', ?)", hour);
  });
}

interface UsageRow {
  period: string;
  bytes: number;
  grants: number;
  refusals: number;
  debt_bytes: number;
}

async function usage(id: string): Promise<Record<string, UsageRow>> {
  return runInDurableObject(namespace().getByName(id), (_: WriteKeyQuota, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<Record<string, SqlStorageValue>>("SELECT * FROM usage")
        .toArray()
        .map((r) => [r.period as string, r as unknown as UsageRow]),
    ),
  );
}

/** Freezes Date (not timers) at `ms`, for both the test and the object (same isolate). */
function at(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

function config(overrides: Partial<QuotaConfig> = {}): QuotaConfig {
  return { ...DEFAULT_QUOTA, ...overrides };
}

/** A gate that always asks for the whole chunk, as before reservations adapted (gate.ts). */
function fixedGate(chunkBytes: number, now?: () => number): QuotaGate {
  return new QuotaGate(config({ chunkBytes }), now, chunkBytes);
}

const allowed = (d: QuotaDecision) => d.allowed;

describe("chunk size follows the budgets (config.ts)", () => {
  const GB = 1_000 * MB;
  const MAX = DEFAULT_QUOTA.chunkBytes;

  // [daily, hourly, largest chunk, expected chunk, what the row shows]
  const rows: [number, number, number, number, string][] = [
    [100 * GB, 12 * GB, MAX, 8 * MB, "the defaults keep 8 MB"],
    [300 * GB, 36 * GB, MAX, 8 * MB, "raised budgets do not raise the chunk above the largest"],
    [
      20 * GB,
      3 * GB,
      MAX,
      1_600_000,
      "the guide's example: the daily budget binds (20 GB / 12,500)",
    ],
    [100 * GB, 3 * GB, MAX, 2 * MB, "only the hourly budget lowered: hourly / 1,500"],
    [2 * GB, 12 * GB, MAX, 160_000, "only the daily budget lowered: daily / 12,500"],
    [2 * GB, 400 * MB, MAX, 160_000, "PoC 5's budgets: 160 KB instead of 8 MB"],
    [2 * GB, 150 * MB, MAX, 100_000, "PoC 5's daily budget with a lower hourly one: hourly binds"],
    [100 * GB, 12 * GB, 1 * MB, 1 * MB, "a lower QUOTA_CHUNK_BYTES is honored"],
    [20 * GB, 3 * GB, 1 * MB, 1 * MB, "the largest chunk still binds when it is the smallest"],
    [
      100 * GB,
      12 * GB,
      64 * MB,
      8 * MB,
      "a higher QUOTA_CHUNK_BYTES cannot exceed the budgets' chunk",
    ],
    [12_499, 12 * GB, MAX, 1, "never below one byte (daily)"],
    [100 * GB, 1_499, MAX, 1, "never below one byte (hourly)"],
    [37_499, 12 * GB, MAX, 2, "rounds down (daily: 37,499 / 12,500 = 2.99...)"],
    [100 * GB, 4_499, MAX, 2, "rounds down (hourly: 4,499 / 1,500 = 2.99...)"],
  ];
  it.each(rows)("daily %i, hourly %i, largest %i -> %i (%s)", (daily, hourly, max, expected) => {
    const chunk = chunkBytesFor(daily, hourly, max);
    expect(chunk).toBe(expected);
    // The property the size exists for, wherever the budgets allow it.
    if (hourly >= CHUNKS_PER_HOUR) expect(chunk * CHUNKS_PER_HOUR).toBeLessThanOrEqual(hourly);
    if (daily >= CHUNKS_PER_DAY) expect(chunk * CHUNKS_PER_DAY).toBeLessThanOrEqual(daily);
  });

  it("the default budgets hold exactly the chunk counts the rule keeps", () => {
    expect(DEFAULT_QUOTA.hourlyBytes / DEFAULT_QUOTA.chunkBytes).toBe(CHUNKS_PER_HOUR);
    expect(DEFAULT_QUOTA.dailyBytes / DEFAULT_QUOTA.chunkBytes).toBe(CHUNKS_PER_DAY);
  });

  it("quotaConfig derives the chunk from the vars; QUOTA_CHUNK_BYTES is only the largest", () => {
    expect(quotaConfig(env)).toEqual(DEFAULT_QUOTA);
    expect(
      quotaConfig({ ...env, QUOTA_DAILY_BYTES: "20000000000", QUOTA_HOURLY_BYTES: "3000000000" }),
    ).toEqual({ dailyBytes: 20 * GB, hourlyBytes: 3 * GB, chunkBytes: 1_600_000 });
    // The committed config sets QUOTA_CHUNK_BYTES to 8 MB; without it the default is the same.
    expect(
      quotaConfig({ ...env, QUOTA_HOURLY_BYTES: 3 * GB, QUOTA_CHUNK_BYTES: undefined }).chunkBytes,
    ).toBe(2 * MB);
    expect(quotaConfig({ ...env, QUOTA_CHUNK_BYTES: "1000000" }).chunkBytes).toBe(MB);
    expect(() => quotaConfig({ ...env, QUOTA_CHUNK_BYTES: "0" })).toThrow(/QUOTA_CHUNK_BYTES/);
  });

  // PoC 5 (2026-12-02): 2 GB/day and 400 MB/hour with 8 MB chunks. About 55 isolates an hour
  // each reserved a chunk for well under 1 MB of traffic, and the daily budget (250 chunks)
  // was gone in 4.57 hours with 46.8 MB sent. Here: six hours, 55 new isolates an hour, each
  // sending eight 5 KB requests (40 KB, far less than any chunk tried).
  const ISOLATES = 6 * 55;
  async function lowVolumeDay(hourlyBudget: number | null, gate: () => QuotaGate) {
    const id = keyId();
    await setBudget(id, 2 * GB, hourlyBudget);
    let sent = 0;
    let refused = 0;
    for (let hour = 0; hour < 6; hour++) {
      at(T0 + hour * HOUR + 60_000);
      for (let isolate = 0; isolate < 55; isolate++) {
        const g = gate();
        for (let request = 0; request < 8; request++) {
          if ((await g.admit(id, 5_000, realReserver)).allowed) sent += 5_000;
          else refused++;
        }
      }
    }
    const reserved = (await usage(id))[periods(T0).day]?.bytes ?? 0;
    return { sent, refused, reserved };
  }

  it("PoC 5's traffic is refused with fixed 8 MB chunks: the daily budget goes to unspent chunks", async () => {
    const fixed = await lowVolumeDay(400 * MB, () => fixedGate(8 * MB));
    // 250 isolates got a chunk and sent their 40 KB; the other 80 were refused.
    expect(fixed).toEqual({ sent: 250 * 40_000, refused: 80 * 8, reserved: 2 * GB });
  }, 60_000);

  it("the same traffic passes with the derived chunk alone, one chunk reserved per isolate", async () => {
    const chunk = chunkBytesFor(2 * GB, 400 * MB, MAX);
    expect(await lowVolumeDay(400 * MB, () => fixedGate(chunk))).toEqual({
      sent: ISOLATES * 40_000,
      refused: 0,
      reserved: ISOLATES * 160_000,
    });
  }, 60_000);

  it("only the daily budget lowered: the daily term is what keeps the chunk from staying 8 MB", async () => {
    // Hourly stays at the deployment's 12 GB, so hourly / 1,500 alone is still 8 MB, the
    // chunk of the failing case above.
    expect(Math.floor(DEFAULT_QUOTA.hourlyBytes / CHUNKS_PER_HOUR)).toBe(8 * MB);
    const chunk = chunkBytesFor(2 * GB, DEFAULT_QUOTA.hourlyBytes, MAX);
    expect(await lowVolumeDay(null, () => fixedGate(chunk))).toEqual({
      sent: ISOLATES * 40_000,
      refused: 0,
      reserved: ISOLATES * 160_000,
    });
  }, 60_000);

  it("the same traffic passes with adaptive reservations even with an 8 MB chunk", async () => {
    // What production runs: the first grant is 64 KB, and 40 KB an isolate never asks again.
    expect(
      await lowVolumeDay(400 * MB, () => new QuotaGate(config({ chunkBytes: 8 * MB }))),
    ).toEqual({
      sent: ISOLATES * 40_000,
      refused: 0,
      reserved: ISOLATES * FIRST_CHUNK_BYTES,
    });
  }, 60_000);
});

describe("quota object accounting", () => {
  it("grants up to `want`, counts grants in the day and the hour, refuses what does not fit", async () => {
    at(T0 + 10 * 60_000);
    const id = keyId();
    await setBudget(id, 10 * MB, null);
    const stub = namespace().getByName(id);
    const p = periods(Date.now());

    expect(await stub.reserve({ min: 1, want: 4 * MB, debt: 0 })).toEqual({
      granted: 4 * MB,
      expiresAt: p.hourEnd,
    });
    expect(await stub.reserve({ min: 1, want: 4 * MB, debt: 0 })).toMatchObject({
      granted: 4 * MB,
    });
    // 2 MB left: a grant shrinks to what is left as long as `min` fits.
    expect(await stub.reserve({ min: 1 * MB, want: 4 * MB, debt: 0 })).toMatchObject({
      granted: 2 * MB,
    });
    expect(await stub.reserve({ min: 1, want: 4 * MB, debt: 0 })).toEqual({
      granted: 0,
      expiresAt: p.hourEnd,
      refused: { period: "day", resetAt: p.dayEnd },
    });
    const rows = await usage(id);
    expect(rows[p.day]).toMatchObject({ bytes: 10 * MB, grants: 3, refusals: 1 });
    expect(rows[p.hour]).toMatchObject({ bytes: 10 * MB, grants: 3, refusals: 1 });
  });

  it("is exact at the boundary: `min` one byte over what is left is refused", async () => {
    at(T0);
    const id = keyId();
    await setBudget(id, 1000, 1000);
    const stub = namespace().getByName(id);
    expect((await stub.reserve({ min: 999, want: 999, debt: 0 })).granted).toBe(999);
    expect((await stub.reserve({ min: 2, want: 2, debt: 0 })).refused).toBeDefined();
    expect((await stub.reserve({ min: 1, want: 5, debt: 0 })).granted).toBe(1);
    expect((await stub.reserve({ min: 1, want: 1, debt: 0 })).refused).toBeDefined();
    expect((await usage(id))[periods(T0).day]?.bytes).toBe(1000);
  });

  it("the hourly budget binds before the daily one and says so", async () => {
    at(T0 + 30 * 60_000);
    const id = keyId();
    await setBudget(id, 100 * MB, 3 * MB);
    const stub = namespace().getByName(id);
    expect((await stub.reserve({ min: 1, want: 3 * MB, debt: 0 })).granted).toBe(3 * MB);
    const refused = await stub.reserve({ min: 1, want: MB, debt: 0 });
    expect(refused.refused).toEqual({ period: "hour", resetAt: periods(Date.now()).hourEnd });
  });

  it("uses the deployment's vars without an override, and budget 0 blocks the key", async () => {
    at(T0);
    const id = keyId();
    const stub = namespace().getByName(id);
    // wrangler.jsonc: 12 GB an hour.
    expect((await stub.reserve({ min: 1, want: 12_000_000_000, debt: 0 })).granted).toBe(
      12_000_000_000,
    );
    expect((await stub.reserve({ min: 1, want: 1, debt: 0 })).refused?.period).toBe("hour");
    const blocked = keyId();
    await setBudget(blocked, 0, null);
    expect(
      (await namespace().getByName(blocked).reserve({ min: 1, want: MB, debt: 0 })).refused,
    ).toBeDefined();
  });

  it("counts reported debt before deciding, even when it then refuses", async () => {
    at(T0);
    const id = keyId();
    await setBudget(id, 10 * MB, null);
    const stub = namespace().getByName(id);
    expect((await stub.reserve({ min: 1, want: 4 * MB, debt: 3 * MB })).granted).toBe(4 * MB);
    expect((await stub.reserve({ min: 4 * MB, want: 4 * MB, debt: 0 })).refused).toBeDefined();
    const refusedWithDebt = await stub.reserve({ min: 2 * MB, want: 2 * MB, debt: 2 * MB });
    expect(refusedWithDebt.refused).toBeDefined();
    expect((await usage(id))[periods(T0).day]).toMatchObject({
      bytes: 9 * MB,
      debt_bytes: 5 * MB,
    });
  });

  it("rejects malformed requests", async () => {
    const stub = namespace().getByName(keyId());
    for (const bad of [
      { min: -1, want: 1, debt: 0 },
      { min: 1.5, want: 2, debt: 0 },
      { min: 5, want: 1, debt: 0 },
      { min: 1, want: 1, debt: Number.NaN },
      { min: 1, want: 1, debt: -10 },
    ]) {
      let thrown: unknown;
      try {
        await stub.reserve(bad as ReserveRequest);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TypeError);
    }
  });

  it("rolls over per UTC hour and day, and prunes old rows", async () => {
    const id = keyId();
    await setBudget(id, 5 * MB, 2 * MB);
    const stub = namespace().getByName(id);
    const take = async () => (await stub.reserve({ min: MB, want: MB, debt: 0 })).granted;

    at(Date.UTC(2026, 10, 27, 21, 59, 59));
    expect([await take(), await take(), await take()]).toEqual([MB, MB, 0]);
    at(Date.UTC(2026, 10, 27, 22, 0, 1));
    expect([await take(), await take(), await take()]).toEqual([MB, MB, 0]);
    at(Date.UTC(2026, 10, 27, 23, 59, 0));
    // Hour budget fresh, day has 1 MB left.
    expect([await take(), await take()]).toEqual([MB, 0]);
    expect((await stub.reserve({ min: MB, want: MB, debt: 0 })).refused?.period).toBe("day");
    at(Date.UTC(2026, 10, 28, 0, 0, 0));
    expect(await take()).toBe(MB);

    // Three days later the first call of an hour drops hour rows older than two days.
    at(Date.UTC(2026, 10, 30, 12, 0, 0));
    await take();
    const kept = Object.keys(await usage(id)).sort();
    expect(kept).toEqual([
      "day:2026-11-27",
      "day:2026-11-28",
      "day:2026-11-30",
      "hour:2026-11-30T12",
    ]);
  });

  it("stores counters only: no write key, IP or event data", async () => {
    const id = keyId();
    await namespace().getByName(id).reserve({ min: 1, want: MB, debt: 0 });
    const dump = await runInDurableObject(namespace().getByName(id), (_: WriteKeyQuota, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((t) => t.name)
        .filter((n) => !n.startsWith("_cf") && !n.startsWith("sqlite"));
      const kv = [...state.storage.kv.list()];
      return {
        tables: tables.sort(),
        kv,
        rows: tables.map((t) => state.storage.sql.exec(`SELECT * FROM ${t}`).toArray()),
      };
    });
    expect(dump.tables).toEqual(["budget", "usage"]);
    expect(dump.kv).toEqual([]);
    const columns = new Set(dump.rows.flat().flatMap((r) => Object.keys(r)));
    expect([...columns].sort()).toEqual(["bytes", "debt_bytes", "grants", "period", "refusals"]);
  });
});

describe("isolate gate", () => {
  it("with a fixed chunk: spends it locally and calls the object once per chunk", async () => {
    const id = keyId();
    const calls: ReserveRequest[] = [];
    const reserve: Reserver = (k, req) => {
      calls.push(req);
      return realReserver(k, req);
    };
    const gate = fixedGate(8 * MB);
    for (let i = 0; i < 3200; i++)
      expect((await gate.admit(id, 5_000, reserve)).allowed).toBe(true);
    // 3,200 x 5 KB = 16 MB = two chunks.
    expect(calls).toEqual([
      { min: 5_000, want: 8 * MB, debt: 0 },
      { min: 5_000, want: 8 * MB, debt: 0 },
    ]);
    const first = await gate.admit(keyId(), 5_000, reserve);
    expect(first).toMatchObject({
      allowed: true,
      call: { result: "granted", grantedBytes: 8 * MB },
    });
  });

  it("asks for more than a chunk when one request needs it", async () => {
    const calls: ReserveRequest[] = [];
    const gate = fixedGate(MB);
    const id = keyId();
    await gate.admit(id, 1000, (k, req) => {
      calls.push(req);
      return realReserver(k, req);
    });
    // 999,000 left locally; a 4.99 MB body needs 3.991 MB more.
    await gate.admit(id, 4_990_000, (k, req) => {
      calls.push(req);
      return realReserver(k, req);
    });
    expect(calls[1]).toEqual({ min: 3_991_000, want: 3_991_000, debt: 0 });
  });

  it("many isolates, one key: accepted bytes never exceed the budget, and reach it", async () => {
    at(T0 + 5 * 60_000);
    const id = keyId();
    const budget = 50 * MB + 123;
    await setBudget(id, budget, null);
    const isolates = Array.from({ length: 40 }, () => new QuotaGate(config({ chunkBytes: MB })));
    let accepted = 0;
    let refusedInARow = 0;
    // Bodies of 1 B to 5 MB in a fixed pseudo-random order, isolates round robin, until every
    // isolate has been refused.
    let seed = 7;
    for (let i = 0; refusedInARow < isolates.length * 3 && i < 100_000; i++) {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      const size = 1 + (seed % (5 * MB));
      const gate = isolates[i % isolates.length] as QuotaGate;
      const d = await gate.admit(id, size, realReserver);
      if (d.allowed) {
        accepted += size;
        refusedInARow = 0;
      } else {
        expect(d).toMatchObject({ reason: "exceeded", period: "day" });
        refusedInARow++;
      }
    }
    const counted = (await usage(id))[periods(Date.now()).day]?.bytes ?? 0;
    expect(counted).toBeLessThanOrEqual(budget);
    expect(accepted).toBeLessThanOrEqual(counted);
    // What the object counted but no isolate spent is at most a chunk per isolate.
    expect(counted - accepted).toBeLessThanOrEqual(isolates.length * MB);
  });

  it("concurrent requests in one isolate share one object call", async () => {
    let calls = 0;
    const reserve: Reserver = async (k, req) => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
      return realReserver(k, req);
    };
    const gate = fixedGate(8 * MB);
    const id = keyId();
    const results = await Promise.all(
      Array.from({ length: 200 }, () => gate.admit(id, 10_000, reserve)),
    );
    expect(results.every(allowed)).toBe(true);
    expect(calls).toBe(1);
  });

  it("concurrent isolates racing for the last bytes: exactly the budget is granted", async () => {
    at(T0);
    const id = keyId();
    await setBudget(id, 10 * MB, null);
    const isolates = Array.from({ length: 50 }, () => new QuotaGate(config({ chunkBytes: MB })));
    const results = await Promise.all(isolates.map((g) => g.admit(id, MB, realReserver)));
    expect(results.filter(allowed)).toHaveLength(10);
    expect(results.filter((r) => !r.allowed)).toHaveLength(40);
    expect((await usage(id))[periods(T0).day]?.bytes).toBe(10 * MB);
  });

  it("a grant expires with its hour; the new hour is asked again", async () => {
    let now = T0 + HOUR - 1_000;
    const id = keyId();
    const calls: ReserveRequest[] = [];
    const reserve: Reserver = (_k, req) => {
      calls.push(req);
      return Promise.resolve({ granted: req.want, expiresAt: periods(now).hourEnd });
    };
    const gate = new QuotaGate(config({ chunkBytes: MB }), () => now);
    expect((await gate.admit(id, 1000, reserve)).allowed).toBe(true);
    now = T0 + HOUR + 1;
    await gate.admit(id, 1000, reserve);
    // 999,000 bytes of the old hour's grant were dropped, not spent in the new hour.
    expect(calls).toHaveLength(2);
  });

  it("a refused isolate answers from memory and asks again after RECHECK_MS", async () => {
    let now = T0;
    let calls = 0;
    let open = false;
    const reserve: Reserver = async (_k, req) => {
      calls++;
      return open
        ? { granted: req.want, expiresAt: periods(now).hourEnd }
        : {
            granted: 0,
            expiresAt: periods(now).hourEnd,
            refused: { period: "day", resetAt: periods(now).dayEnd },
          };
    };
    const gate = new QuotaGate(config(), () => now);
    const id = keyId();
    const first = await gate.admit(id, 100, reserve);
    expect(first).toMatchObject({
      allowed: false,
      reason: "exceeded",
      period: "day",
      retryAfterSeconds: 60,
      call: { result: "refused" },
    });
    for (let i = 0; i < 100; i++) expect((await gate.admit(id, 100, reserve)).allowed).toBe(false);
    expect(calls).toBe(1);
    // The operator raised the budget: seen on the first request after the recheck interval.
    open = true;
    now += RECHECK_MS;
    expect((await gate.admit(id, 100, reserve)).allowed).toBe(true);
    expect(calls).toBe(2);
  });

  it("Retry-After counts down to the reset, at least 1 s", async () => {
    let now = Date.UTC(2026, 10, 29, 13, 59, 30);
    const reserve: Reserver = async () => ({
      granted: 0,
      expiresAt: periods(now).hourEnd,
      refused: { period: "hour", resetAt: periods(now).hourEnd },
    });
    const gate = new QuotaGate(config(), () => now);
    const id = keyId();
    expect(await gate.admit(id, 1, reserve)).toMatchObject({ retryAfterSeconds: 30 });
    now += 29_900;
    expect(await gate.admit(id, 1, reserve)).toMatchObject({ retryAfterSeconds: 1 });
  });
});

describe("adaptive reservations (gate.ts)", () => {
  const KB = 1_000;
  /** Grants what is wanted, in the hour ending at `hourEnd()`, and records the requests. */
  function recorder(hourEnd: () => number = () => T0 + HOUR) {
    const wants: number[] = [];
    const reserve: Reserver = async (_k, req) => {
      wants.push(req.want);
      return { granted: req.want, expiresAt: hourEnd() };
    };
    return { wants, reserve };
  }

  it("starts at 64 KB and doubles each time a grant is spent, up to the chunk", async () => {
    const { wants, reserve } = recorder();
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
    const id = keyId();
    // 64 + 128 + ... + 4,096 KB = 8,128 KB; the eighth grant is the full chunk, and so is
    // every one after it.
    for (let sent = 0; sent < 32 * MB; sent += 4 * KB) await gate.admit(id, 4 * KB, reserve);
    expect(wants).toEqual([
      64 * KB,
      128 * KB,
      256 * KB,
      512 * KB,
      1_024 * KB,
      2_048 * KB,
      4_096 * KB,
      8 * MB,
      8 * MB,
      8 * MB,
    ]);
  });

  it("the first grant is never above the chunk of the budgets", async () => {
    const { wants, reserve } = recorder();
    const gate = new QuotaGate(config({ chunkBytes: 10 * KB }), () => T0);
    const id = keyId();
    for (let i = 0; i < 5; i++) await gate.admit(id, 5 * KB, reserve);
    expect(wants).toEqual([10 * KB, 10 * KB, 10 * KB]);
  });

  // [bytes an isolate sends in the hour, in 1 KB requests] -> what it reserves.
  it.each([
    [1 * KB, 64 * KB],
    [64 * KB, 64 * KB],
    [65 * KB, 192 * KB],
    [192 * KB, 192 * KB],
    [193 * KB, 448 * KB],
    [5 * MB, 8_128 * KB],
  ])(
    "an isolate sending %i B reserves %i B: less than twice what it sends plus 64 KB",
    async (sends, reserves) => {
      const { wants, reserve } = recorder();
      const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
      const id = keyId();
      for (let sent = 0; sent < sends; sent += KB) await gate.admit(id, KB, reserve);
      const reserved = wants.reduce((a, b) => a + b, 0);
      expect(reserved).toBe(reserves);
      expect(reserved).toBeLessThan(2 * sends + FIRST_CHUNK_BYTES);
    },
  );

  it("a request larger than the next grant is asked for in full and does not skip steps", async () => {
    const { wants, reserve } = recorder();
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
    const id = keyId();
    await gate.admit(id, 300 * KB, reserve);
    await gate.admit(id, KB, reserve);
    expect(wants).toEqual([300 * KB, 128 * KB]);
  });

  it("a burst on a new isolate: the waiting requests are asked for together", async () => {
    const wants: number[] = [];
    const reserve: Reserver = async (k, req) => {
      wants.push(req.want);
      await new Promise((r) => setTimeout(r, 20));
      return realReserver(k, req);
    };
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }));
    const id = keyId();
    const results = await Promise.all(
      Array.from({ length: 200 }, () => gate.admit(id, 10 * KB, reserve)),
    );
    expect(results.every(allowed)).toBe(true);
    // The first call knows only its own request; six fit in its 64 KB. The second is asked by
    // the seventh with the other 193 waiting: 194 x 10 KB minus the 4 KB left over.
    expect(wants).toEqual([64 * KB, 1_936 * KB]);
  });

  it("does not double when the grant is mostly unspent and the request is just larger", async () => {
    const { wants, reserve } = recorder();
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
    const id = keyId();
    await gate.admit(id, 1, reserve); // 64 KB granted, 63,999 left
    await gate.admit(id, 64 * KB, reserve); // needs 1 B more: asks for the same size
    // Exactly half spent doubles; one byte less than half does not.
    const half = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
    await half.admit(id, 32 * KB, reserve);
    await half.admit(id, 33 * KB, reserve);
    const under = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
    await under.admit(id, 32 * KB - 1, reserve);
    await under.admit(id, 33 * KB, reserve);
    expect(wants).toEqual([64 * KB, 64 * KB, 64 * KB, 128 * KB, 64 * KB, 64 * KB]);
  });

  it("bytes carried over do not keep it small: requests as large as the size still double it", async () => {
    const { wants, reserve } = recorder();
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => T0);
    const id = keyId();
    await gate.admit(id, 1, reserve); // 64 KB granted, 63,999 carried from here on
    await gate.admit(id, 64 * KB, reserve); // 1 B spent since the grant: same size
    await gate.admit(id, 64 * KB, reserve); // 64 KB spent since the grant: doubles
    await gate.admit(id, 64 * KB, reserve); // fits in what is left
    await gate.admit(id, 64 * KB, reserve);
    expect(wants).toEqual([64 * KB, 64 * KB, 128 * KB, 256 * KB]);
  });

  it("waiting requests are asked for up to one chunk, not beyond", async () => {
    const wants: number[] = [];
    const reserve: Reserver = async (_k, req) => {
      wants.push(req.want);
      await new Promise((r) => setTimeout(r, 5));
      return { granted: req.want, expiresAt: T0 + HOUR };
    };
    const gate = new QuotaGate(config({ chunkBytes: 160 * KB }), () => T0);
    const id = keyId();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => gate.admit(id, 10 * KB, reserve)),
    );
    expect(results.every(allowed)).toBe(true);
    // 64 KB for the first; then the 44 still waiting (436 KB) are asked for one chunk at a time.
    expect(wants).toEqual([64 * KB, 160 * KB, 160 * KB, 160 * KB]);
  });

  // The next hour asks for at most twice what the hour spent, never more than before and
  // never less than 64 KB. Each row: what the isolate sends in hour 1 in 4 KB requests, the
  // size it reached in that hour, and what it asks for first in hour 2.
  it.each([
    [400 * KB, 256 * KB, 256 * KB, "spent 400 KB of 448 KB: keeps its size"],
    [200 * KB, 256 * KB, 256 * KB, "spent 200 KB of 448 KB: twice that is above its size"],
    [196 * KB, 256 * KB, 256 * KB, "one request into the third grant: 392 KB is above its size"],
    [100 * KB, 128 * KB, 128 * KB, "spent 100 KB of 192 KB: keeps its size"],
    [68 * KB, 128 * KB, 128 * KB, "spent 68 KB of 192 KB: 136 KB is above its size"],
    [4 * KB, 64 * KB, 64 * KB, "never below the first size"],
  ])(
    "sending %i B in an hour (size %i B), the next hour starts at %i B (%s)",
    async (sends, reached, next) => {
      let now = T0;
      const { wants, reserve } = recorder(() => periods(now).hourEnd);
      const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => now);
      const id = keyId();
      for (let sent = 0; sent < sends; sent += 4 * KB) await gate.admit(id, 4 * KB, reserve);
      expect(wants.at(-1)).toBe(reached);
      now = T0 + HOUR + 1;
      await gate.admit(id, 4 * KB, reserve);
      expect(wants.at(-1)).toBe(next);
    },
  );

  it("busy, then a trickle: one more full chunk, then straight down to what it spends", async () => {
    let now = T0;
    const { wants, reserve } = recorder(() => periods(now).hourEnd);
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => now);
    const id = keyId();
    for (let sent = 0; sent < 32 * MB; sent += 4 * KB) await gate.admit(id, 4 * KB, reserve);
    expect(wants.at(-1)).toBe(8 * MB);
    const busyCalls = wants.length;
    // One 4 KB request an hour from now on. A silent hour in between changes nothing.
    for (const hour of [1, 2, 4, 5]) {
      now = T0 + hour * HOUR + 1;
      await gate.admit(id, 4 * KB, reserve);
    }
    // Hour 2 still asks for the size the busy hour justified; it spends 4 KB, so hour 3 asks
    // for the first size (twice 4 KB is below it).
    expect(wants.slice(busyCalls)).toEqual([8 * MB, 64 * KB, 64 * KB, 64 * KB]);
  });

  it("busy, then a tenth of it: the next hour starts at twice what the hour spent", async () => {
    let now = T0;
    const { wants, reserve } = recorder(() => periods(now).hourEnd);
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => now);
    const id = keyId();
    for (let sent = 0; sent < 32 * MB; sent += 4 * KB) await gate.admit(id, 4 * KB, reserve);
    const busyCalls = wants.length;
    // Hour 2 sends 1 MB, hour 3 sends 300 KB, hour 4 one request.
    for (const [hour, sends] of [
      [1, 1 * MB],
      [2, 300 * KB],
      [3, 4 * KB],
    ] as const) {
      now = T0 + hour * HOUR + 1;
      for (let sent = 0; sent < sends; sent += 4 * KB) await gate.admit(id, 4 * KB, reserve);
    }
    // 8 MB still (the busy hour), then 2 x 1 MB, then 2 x 300 KB: between the first size and
    // the size before, not one or the other.
    expect(wants.slice(busyCalls)).toEqual([8 * MB, 2 * MB, 600 * KB]);
  });

  it("failed calls do not grow the request, and neither does the fail-open period", async () => {
    let now = T0 + 60_000;
    const wants: number[] = [];
    let fail = false;
    const reserve: Reserver = async (_k, req) => {
      wants.push(req.want);
      if (fail) throw new TypeError("object unreachable");
      return { granted: req.want, expiresAt: T0 + HOUR };
    };
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => now);
    const id = keyId();
    await gate.admit(id, 60 * KB, reserve); // 64 KB granted, 4 KB left
    fail = true;
    // Eight retries, each after the backoff, each let through on the emergency allowance.
    for (let i = 0; i < 8; i++) {
      expect(await gate.admit(id, 60 * KB, reserve)).toMatchObject({ allowed: true });
      now += UNAVAILABLE_BACKOFF_MS;
    }
    fail = false;
    await gate.admit(id, 60 * KB, reserve);
    // The grant before the fault was spent, so the first retry asks for twice as much, once.
    expect(wants).toEqual([64 * KB, ...Array(9).fill(128 * KB)]);
  });

  it("a refusal does not grow the next request", async () => {
    let now = T0;
    const id = keyId();
    await setBudget(id, 100 * KB, null);
    const wants: number[] = [];
    const reserve: Reserver = (k, req) => {
      wants.push(req.want);
      at(now);
      return realReserver(k, req);
    };
    const gate = new QuotaGate(config({ chunkBytes: 8 * MB }), () => now);
    expect((await gate.admit(id, 60 * KB, reserve)).allowed).toBe(true); // 64 KB granted
    // 4 KB left locally, 36 KB in the budget: the request does not fit and is refused.
    expect((await gate.admit(id, 60 * KB, reserve)).allowed).toBe(false);
    now += RECHECK_MS;
    expect((await gate.admit(id, 60 * KB, reserve)).allowed).toBe(false);
    now += RECHECK_MS;
    expect((await gate.admit(id, 60 * KB, reserve)).allowed).toBe(false);
    expect(wants).toEqual([64 * KB, 128 * KB, 128 * KB, 128 * KB]);
  });
});

describe("isolate gate failure modes", () => {
  const failing: Reserver = () => Promise.reject(new TypeError("object down for key hk_secret"));

  it.each(["late", "early", "rollover"] as const)(
    "settles overlapping RPC debt once (%s A response)",
    async (order) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let now = T0 + 60_000;
      const gate = new QuotaGate(config({ chunkBytes: 100 }), () => now);
      const id = keyId();
      const grant: Reserver = async (_key, request) => ({
        granted: request.want,
        expiresAt: periods(now).hourEnd,
      });
      await gate.admit(id, 100, grant);
      await gate.admit(id, 10, failing); // debt = 10
      now += UNAVAILABLE_BACKOFF_MS;
      const calls: ReserveRequest[] = [];
      const releases: ((reply: ReserveReply) => void)[] = [];
      const pending: Reserver = (_key, request) => {
        calls.push(request);
        return new Promise((resolve) => releases.push(resolve));
      };
      const oldHourEnd = periods(now).hourEnd;
      const a = gate.admit(id, 1, pending);
      now += 2_000;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await a).toMatchObject({ allowed: true, failedOpen: "QuotaTimeout" });
      await gate.admit(id, 2, pending); // new emergency debt while A remains unresolved
      expect(calls.map((call) => call.debt)).toEqual([10]);
      now += UNAVAILABLE_BACKOFF_MS;
      if (order === "rollover") now = oldHourEnd + 1;
      const b = gate.admit(id, 100, pending);
      expect(calls.map((call) => call.debt)).toEqual([10, 3]);
      if (order === "early") releases[0]?.({ granted: 100, expiresAt: oldHourEnd });
      releases[1]?.({ granted: 100, expiresAt: periods(now).hourEnd });
      expect(await b).toMatchObject({ allowed: true, source: "rpc" });
      if (order !== "early") releases[0]?.({ granted: 100, expiresAt: oldHourEnd });
      await vi.advanceTimersByTimeAsync(0);
      // Consume valid late credit, or verify that an expired grant was discarded at rollover.
      let c: ReserveRequest | undefined;
      expect(
        await gate.admit(id, 101, async (_key, request) => {
          c = request;
          return { granted: request.want, expiresAt: periods(now).hourEnd };
        }),
      ).toMatchObject({ allowed: true });
      expect(c?.debt).toBe(0);
      expect(c?.min).toBe(order === "rollover" ? 101 : 1);
      expect(calls.every((call) => call.debt >= 0)).toBe(true);
    },
  );

  it("reports local hits separately from requests waiting for another RPC", async () => {
    const gate = new QuotaGate(config({ chunkBytes: 100 }));
    const id = keyId();
    let release: (reply: ReserveReply) => void = () => {};
    const reserve: Reserver = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const a = gate.admit(id, 10, reserve);
    const b = gate.admit(id, 10, reserve);
    release({ granted: 100, expiresAt: periods(Date.now()).hourEnd });
    expect(await a).toMatchObject({ source: "rpc", call: { result: "granted" } });
    const waiter = await b;
    expect(waiter).toMatchObject({ allowed: true, source: "waited" });
    expect(waiter.call).toBeUndefined();
    expect(await gate.admit(id, 10, reserve)).toEqual({ allowed: true, source: "local" });
  });

  it.each(["refused", "failed"] as const)(
    "a late %s response cannot overwrite a newer grant",
    async (result) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let now = T0;
      const gate = new QuotaGate(config({ chunkBytes: 100 }), () => now);
      const id = keyId();
      const grant: Reserver = async (_key, request) => ({
        granted: request.want,
        expiresAt: periods(now).hourEnd,
      });
      await gate.admit(id, 100, grant);
      await gate.admit(id, 10, failing);
      now += UNAVAILABLE_BACKOFF_MS;
      let resolve: (reply: ReserveReply) => void = () => {};
      let reject: (error: Error) => void = () => {};
      const a = gate.admit(
        id,
        1,
        () =>
          new Promise((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      now += 2_000;
      await vi.advanceTimersByTimeAsync(2_000);
      await a;
      now += UNAVAILABLE_BACKOFF_MS;
      await gate.admit(id, 100, grant);
      if (result === "refused") {
        resolve({
          granted: 0,
          expiresAt: periods(now).hourEnd,
          refused: { period: "day", resetAt: periods(now).dayEnd },
        });
      } else reject(new TypeError("late fault"));
      await vi.advanceTimersByTimeAsync(0);
      const reserve = vi.fn(grant);
      expect(await gate.admit(id, 100, reserve)).toMatchObject({ allowed: true, source: "rpc" });
      expect(reserve.mock.calls[0]?.[1].debt).toBe(result === "failed" ? 10 : 0);
      // The old RPC's debt was restored on failure once, and is no longer pending.
      const next = vi.fn(grant);
      await gate.admit(id, 100, next);
      expect(next.mock.calls[0]?.[1].debt).toBe(0);
    },
  );

  it("applies a late refusal when the newer RPC only failed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = T0;
    const gate = new QuotaGate(config({ chunkBytes: 100 }), () => now);
    const id = keyId();
    await gate.admit(id, 100, async () => ({ granted: 100, expiresAt: periods(now).hourEnd }));
    let release: (reply: ReserveReply) => void = () => {};
    const a = gate.admit(
      id,
      1,
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    now += 2_000;
    await vi.advanceTimersByTimeAsync(2_000);
    await a;
    now += UNAVAILABLE_BACKOFF_MS;
    await gate.admit(id, 1, failing);
    release({
      granted: 0,
      expiresAt: periods(now).hourEnd,
      refused: { period: "day", resetAt: periods(now).dayEnd },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(await gate.admit(id, 1, failing)).toMatchObject({ allowed: false, reason: "exceeded" });
  });

  it("object fault after a grant: one emergency chunk per hour, then 503, then debt is counted", async () => {
    let now = T0 + 60_000;
    const id = keyId();
    await setBudget(id, 100 * MB, null);
    const gate = fixedGate(MB, () => now);
    const realAtNow: Reserver = async (k, req) => {
      at(now);
      return realReserver(k, req);
    };
    expect((await gate.admit(id, MB, realAtNow)).allowed).toBe(true); // spends the whole chunk

    const d1 = await gate.admit(id, 600_000, failing);
    expect(d1).toMatchObject({
      allowed: true,
      failedOpen: "TypeError",
      call: { result: "failed", error: "TypeError" },
    });
    // Within the backoff no call is made; the allowance keeps going until spent.
    let calls = 0;
    const counting: Reserver = (k, r) => {
      calls++;
      return failing(k, r);
    };
    expect(await gate.admit(id, 400_000, counting)).toMatchObject({
      allowed: true,
      failedOpen: "TypeError",
    });
    expect(await gate.admit(id, 1, counting)).toMatchObject({
      allowed: false,
      reason: "unavailable",
      error: "TypeError",
    });
    expect(calls).toBe(0);

    // After the backoff the object answers again; the 1 MB let through is reported and counted.
    now += UNAVAILABLE_BACKOFF_MS;
    const seen: ReserveRequest[] = [];
    const d2 = await gate.admit(id, 1000, (k, r) => {
      seen.push(r);
      return realAtNow(k, r);
    });
    expect(d2.allowed).toBe(true);
    expect(seen[0]?.debt).toBe(MB);
    expect((await usage(id))[periods(now).day]).toMatchObject({
      bytes: 3 * MB,
      debt_bytes: MB,
    });
  });

  it("the emergency allowance is one derived chunk: a lowered budget lowers what fails open", async () => {
    const now = T0 + 60_000;
    const id = keyId();
    const chunkBytes = chunkBytesFor(2_000 * MB, 400 * MB, DEFAULT_QUOTA.chunkBytes);
    expect(chunkBytes).toBe(160_000);
    const gate = new QuotaGate(config({ chunkBytes }), () => now);
    const granting: Reserver = async (_k, req) => ({ granted: req.want, expiresAt: T0 + HOUR });
    expect((await gate.admit(id, chunkBytes, granting)).allowed).toBe(true); // spends the chunk

    // A request larger than the chunk cannot fail open at all.
    expect(await gate.admit(id, 180_000, failing)).toMatchObject({
      allowed: false,
      reason: "unavailable",
    });
    // Smaller ones do, up to one chunk in the hour.
    expect(await gate.admit(id, 100_000, failing)).toMatchObject({ allowed: true });
    expect(await gate.admit(id, 60_000, failing)).toMatchObject({ allowed: true });
    expect(await gate.admit(id, 1, failing)).toMatchObject({
      allowed: false,
      reason: "unavailable",
    });
  });

  it("the emergency allowance is per hour: a fault lasting into the next hour gets one more", async () => {
    let now = T0 + HOUR - 60_000;
    const gate = new QuotaGate(config({ chunkBytes: MB }), () => now);
    const id = keyId();
    await gate.admit(id, MB, async (_k, req) => ({
      granted: req.want,
      expiresAt: periods(now).hourEnd,
    }));
    expect((await gate.admit(id, MB, failing)).allowed).toBe(true);
    now += UNAVAILABLE_BACKOFF_MS;
    expect((await gate.admit(id, 1, failing)).allowed).toBe(false);
    now = T0 + HOUR + 1;
    expect((await gate.admit(id, MB, failing)).allowed).toBe(true);
    now += UNAVAILABLE_BACKOFF_MS;
    expect((await gate.admit(id, 1, failing)).allowed).toBe(false);
    // Two hours after the last grant the isolate is no longer eligible.
    now = T0 + 2 * HOUR + 1;
    expect(await gate.admit(id, 1, failing)).toMatchObject({
      allowed: false,
      reason: "unavailable",
    });
  });

  it("an isolate that never got a grant fails closed", async () => {
    const gate = new QuotaGate(config());
    expect(await gate.admit(keyId(), 100, failing)).toMatchObject({
      allowed: false,
      reason: "unavailable",
      error: "TypeError",
      call: { result: "failed" },
    });
  });

  it("a key whose last answer was a refusal gets no emergency allowance", async () => {
    let now = T0;
    const gate = new QuotaGate(config(), () => now);
    const id = keyId();
    await gate.admit(id, 100, async (_k, req) => ({
      granted: req.want,
      expiresAt: periods(now).hourEnd,
    }));
    await gate.admit(id, DEFAULT_QUOTA.chunkBytes, async () => ({
      granted: 0,
      expiresAt: periods(now).hourEnd,
      refused: { period: "day", resetAt: periods(now).dayEnd },
    }));
    now += RECHECK_MS;
    expect(await gate.admit(id, DEFAULT_QUOTA.chunkBytes, failing)).toMatchObject({
      allowed: false,
      reason: "unavailable",
    });
  });

  it("a slow object times out after 2 s; its late grant is still used", async () => {
    let release: (reply: ReserveReply) => void = () => {};
    const wants: number[] = [];
    // The first call hangs until released; later ones answer at once.
    const slow: Reserver = async (_k, req) => {
      wants.push(req.want);
      if (wants.length > 1) return { granted: req.want, expiresAt: periods(Date.now()).hourEnd };
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const gate = new QuotaGate(config({ chunkBytes: MB }));
    const id = keyId();
    const started = Date.now();
    const [a, b] = await Promise.all([gate.admit(id, 100, slow), gate.admit(id, 100, slow)]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    // No earlier grant: both fail closed, after one shared call.
    expect(a).toMatchObject({ allowed: false, reason: "unavailable", error: "QuotaTimeout" });
    expect(b).toMatchObject({ allowed: false, reason: "unavailable" });
    expect(wants).toEqual([FIRST_CHUNK_BYTES]);
    release({ granted: FIRST_CHUNK_BYTES, expiresAt: periods(Date.now()).hourEnd });
    await new Promise((r) => setTimeout(r, 0));
    // The late grant cleared the fault and is spent without another call.
    expect((await gate.admit(id, 40_000, slow)).allowed).toBe(true);
    expect(wants).toHaveLength(1);
    // It counts as the newest grant: with more than half of it spent, the next call doubles.
    expect((await gate.admit(id, 40_000, slow)).allowed).toBe(true);
    expect(wants).toEqual([FIRST_CHUNK_BYTES, 2 * FIRST_CHUNK_BYTES]);
  });

  it("a reply that grants less than asked without refusing is treated as a fault", async () => {
    const gate = new QuotaGate(config());
    const d = await gate.admit(keyId(), 1000, async () => ({ granted: 10, expiresAt: T0 + HOUR }));
    expect(d).toMatchObject({ allowed: false, reason: "unavailable", error: "TypeError" });
  });
});
