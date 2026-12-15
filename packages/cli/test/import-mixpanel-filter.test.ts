// spec: 6.9.mixpanel
/** The receive-stamp `where` filter of a Mixpanel batch export (#268). */
import { gunzipSync } from "node:zlib";
import { MixpanelProjectTimezone } from "@hapsu/ingest/src/adapters/mixpanel/stored.ts";
import { describe, expect, it } from "vitest";
import type { ObjectStore, StoredObject } from "../src/gdpr/store.ts";
import { MixpanelClient } from "../src/import/mixpanel-client.ts";
import {
  estimatedMixpanelEventsPerDay,
  MIXPANEL_STAMP_MIN_MS,
  matchesMixpanelStampFilter,
  mixpanelBatchHint,
  mixpanelStampBounds,
  mixpanelStampWhere,
} from "../src/import/mixpanel-filter.ts";
import {
  MIXPANEL_STREAM_OPTIONS,
  mixpanelStageSource,
  TimezoneMismatchError,
} from "../src/import/mixpanel-source.ts";
import { ImportStager } from "../src/import/stage.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Batch 2026-06-10..11: F is its first midnight, E the midnight after it. */
const F = Date.UTC(2026, 5, 10);
const E = Date.UTC(2026, 5, 12);
const BOUNDS = mixpanelStampBounds("2026-06-10", "2026-06-11");

class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();
  describe(key: string): string {
    return `mem:${key}`;
  }
  async get(key: string): Promise<StoredObject | null> {
    const data = this.objects.get(key);
    return data ? { data, etag: "e" } : null;
  }
  async put(key: string, data: string | Uint8Array): Promise<string> {
    this.objects.set(key, Buffer.from(data as Uint8Array));
    return "e";
  }
  async list(prefix = ""): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

/** An exported event with event time `t` and stamp `s` (ms; null leaves the stamp out). */
function event(
  id: string,
  t: number | null,
  s: number | null,
  extra: Record<string, unknown> = {},
) {
  return {
    event: "Order Completed",
    properties: {
      ...(t !== null ? { time: t } : {}),
      distinct_id: "user-1",
      $insert_id: id,
      mp_lib: "web",
      ...(s !== null ? { $mp_api_timestamp_ms: s } : {}),
      ...extra,
    },
  };
}

async function storedIds(events: readonly unknown[], zone = "UTC"): Promise<string[]> {
  const store = new MemoryStore();
  const stager = new ImportStager({
    runId: "imp-1-b001",
    projectId: "my-app",
    source: mixpanelStageSource(zone, new MixpanelProjectTimezone(zone)),
    allowedWindow: { earliestDay: "2025-06-21", latestClosedDay: "2026-08-17" },
    filterRange: { fromDay: "2026-06-10", toDay: "2026-06-11" },
    store,
    trackVerifyCounts: true,
  });
  const text = events.map((e) => JSON.stringify(e)).join("\n");
  await stager.addStream(
    (async function* () {
      yield Buffer.from(text);
    })(),
    MIXPANEL_STREAM_OPTIONS,
  );
  const result = await stager.finalize();
  return Object.values(result.manifest.days)
    .flatMap((day) => day.events ?? [])
    .flatMap((chunk) =>
      gunzipSync(store.objects.get(chunk.key) ?? Buffer.alloc(0))
        .toString("utf-8")
        .trim()
        .split("\n")
        .map((line) => String((JSON.parse(line) as { event_id: unknown }).event_id)),
    )
    .sort();
}

const filtered = (events: readonly ReturnType<typeof event>[]) =>
  events.filter((e) => matchesMixpanelStampFilter(e, BOUNDS));

/** Ordinary traffic, so a few odd clocks stay under the timezone guard's 1%. */
const ordinary = Array.from({ length: 600 }, (_, i) =>
  event(`ok-${String(i).padStart(3, "0")}`, F + i * MINUTE, F + i * MINUTE + 2_000),
);

/** Each row: what the importer does today and what the filter does. */
const FIXTURE = [
  { row: event("in-batch", F + 10 * HOUR, F + 10 * HOUR + 500), today: true, exported: true },
  // Late arrivals, assigned by their stamp.
  { row: event("late-30h", F + 2 * HOUR, F + 32 * HOUR), today: true, exported: true },
  { row: event("late-from-lookback", F - 3 * DAY, F + HOUR), today: true, exported: true },
  {
    row: event("late-5d-exactly", F - 4 * DAY, F - 4 * DAY + 5 * DAY),
    today: true,
    exported: true,
  },
  // Backfills, assigned by event time.
  { row: event("backfill", F + 5 * HOUR, F + 5 * HOUR + 10 * DAY), today: true, exported: true },
  { row: event("backfill-before", F - 2 * DAY, F + 8 * DAY), today: false, exported: true },
  // Event time ahead of the stamp: within 5 minutes by the stamp, beyond it by event time.
  { row: event("ahead-3min", F + HOUR + 3 * MINUTE, F + HOUR), today: true, exported: true },
  { row: event("ahead-20h", F + 16 * HOUR, F - 4 * HOUR), today: true, exported: true },
  { row: event("ahead-2d", F + 12 * HOUR, F + 12 * HOUR - 2 * DAY), today: true, exported: false },
  // Without the stamp, or with only the processing time.
  { row: event("no-stamp", F + 3 * HOUR, null), today: true, exported: true },
  {
    row: event("processing-only", F + 4 * HOUR, null, { mp_processing_time_ms: F + 4 * HOUR + 1 }),
    today: true,
    exported: true,
  },
  { row: event("stamp-only", null, F + 6 * HOUR), today: true, exported: true },
  // Stamps that are not milliseconds: the filter passes them to the stager, which reads valid
  // epoch seconds as the stamp and falls back to the processing or event time otherwise.
  ...(
    [
      ["stamp-string", "soon"],
      ["stamp-zero", 0],
      ["stamp-null", null],
      ["stamp-bool", true],
      ["stamp-numeric-string", String(F + HOUR)],
      ["stamp-seconds", F / 1_000],
      ["stamp-seconds-late", (F + 2 * HOUR) / 1_000],
      ["stamp-just-below-ms", MIXPANEL_STAMP_MIN_MS - 1],
    ] as const
  ).map(([id, stamp]) => ({
    row: event(id, F + 4 * HOUR, null, {
      $mp_api_timestamp_ms: stamp,
      mp_processing_time_ms: F + 4 * HOUR + 500,
    }),
    today: true,
    exported: true,
  })),
  // A stamp in epoch seconds from the look-back: dropped by the stager, passed by the filter.
  {
    row: event("stamp-seconds-lookback", F - 3 * DAY, (F - 3 * DAY) / 1_000),
    today: false,
    exported: true,
  },
  // The smallest stamp read as milliseconds is a real stamp, long before the batch.
  { row: event("stamp-min-ms", F + 4 * HOUR, MIXPANEL_STAMP_MIN_MS), today: true, exported: false },
  // Edges of the batch by stamp.
  { row: event("edge-from", F - MINUTE, F), today: true, exported: true },
  { row: event("edge-end", E - 2_000, E - 1), today: true, exported: true },
  { row: event("after-batch", E + 2 * HOUR, E + 2 * HOUR), today: false, exported: false },
  { row: event("lookback", F - 3 * DAY, F - 3 * DAY + 1_000), today: false, exported: false },
  { row: event("lookahead-day", E + HOUR, E + HOUR + 1_000), today: false, exported: false },
];

describe("the Mixpanel receive-stamp filter", () => {
  it("builds one where expression from the stamp alone, in UTC milliseconds", () => {
    expect(BOUNDS).toEqual({ fromMs: F - DAY, endMs: E, backfillMs: F + 5 * DAY });
    expect(mixpanelStampWhere("2026-06-10", "2026-06-11")).toBe(
      `not (properties["$mp_api_timestamp_ms"] >= 946684800000) or (properties["$mp_api_timestamp_ms"] >= ${F - DAY} and (properties["$mp_api_timestamp_ms"] < ${E} or properties["$mp_api_timestamp_ms"] >= ${F + 5 * DAY}))`,
    );
  });

  it("sends the filter as the export's where parameter, and nothing without it", async () => {
    const urls: URL[] = [];
    const client = new MixpanelClient({
      region: "us",
      projectId: "123",
      serviceAccount: "importer.abc.mp-service-account:fake-secret-0a1b2c3d",
      fetch: async (input) => {
        urls.push(new URL(String(input)));
        return new Response("");
      },
    });
    const where = mixpanelStampWhere("2026-06-10", "2026-06-11");
    for await (const _ of client.exportEvents("2026-06-04", "2026-06-12", where));
    for await (const _ of client.exportEvents("2026-06-04", "2026-06-12"));
    expect(urls[0]?.searchParams.get("where")).toBe(where);
    expect(urls[1]?.searchParams.has("where")).toBe(false);
    expect(urls[0]?.searchParams.has("limit")).toBe(false);
  });

  it.each(FIXTURE.map((f) => [f.row.properties.$insert_id, f] as const))(
    "%s: stored today and exported as the table says",
    async (_id, { row, today, exported }) => {
      expect(matchesMixpanelStampFilter(row, BOUNDS)).toBe(exported);
      expect((await storedIds([...ordinary, row])).includes(row.properties.$insert_id)).toBe(today);
    },
  );

  it("stores the same event ids with and without the filter, but for rows over a day ahead", async () => {
    const all = [...ordinary, ...FIXTURE.map((f) => f.row)];
    const without = await storedIds(all);
    const withFilter = await storedIds(filtered(all));
    // Both are event times more than a day ahead of a millisecond stamp before the batch: the
    // approved corner. `stamp-min-ms` is that corner with an event time decades ahead.
    const corner = ["ahead-2d", "stamp-min-ms"];
    expect(without.filter((id) => !corner.includes(id))).toEqual(withFilter);
    for (const id of corner) expect(without).toContain(id);
    // Every other row the filter keeps out was one the batch drops anyway.
    const kept = new Set(without);
    const removed = all.filter((e) => !matchesMixpanelStampFilter(e, BOUNDS));
    expect(removed.map((e) => e.properties.$insert_id).filter((id) => kept.has(id))).toEqual(
      corner,
    );
  });

  it("passes a valid epoch-seconds stamp to the stager, which files the row by that stamp", async () => {
    // Event time June 9 23:00, stamp June 10 00:00 in seconds, processing time June 9 23:30.
    const row = event("seconds-wins", F - HOUR, F / 1_000, {
      mp_processing_time_ms: F - 30 * MINUTE,
    });
    expect(matchesMixpanelStampFilter(row, BOUNDS)).toBe(true);
    // Stored in the June 10 batch: the seconds stamp, not the June 9 fallbacks, decided the day.
    expect(await storedIds([...ordinary, row])).toContain("seconds-wins");
  });

  it("keeps the ahead row up to one day, identical to today; drops it beyond a day", async () => {
    // Event time early in the batch, stamp `ahead` earlier: before the batch for every row here.
    const t = F + 2 * HOUR;
    for (const [aheadMs, expected] of [
      [20 * HOUR, true],
      [DAY + 2 * HOUR, true],
      [DAY + 2 * HOUR + 1, false],
      [2 * DAY, false],
    ] as const) {
      const row = event("ahead", t, t - aheadMs);
      // Today's code stores every one of them, on the day of its event time.
      expect(await storedIds([...ordinary, row])).toContain("ahead");
      expect(matchesMixpanelStampFilter(row, BOUNDS)).toBe(expected);
    }
  });

  it("still lets the timezone guard see a wrong zone, which shifts every event within the day", async () => {
    // A project whose events are 9 hours ahead of their stamps, as with Asia/Seoul read as UTC.
    const shifted = Array.from({ length: 50 }, (_, i) =>
      event(`kst-${i}`, F + 10 * HOUR + i * MINUTE + 9 * HOUR, F + 10 * HOUR + i * MINUTE),
    );
    const rows = [...ordinary.slice(0, 50), ...shifted];
    expect(filtered(rows)).toHaveLength(rows.length);
    await expect(storedIds(filtered(rows))).rejects.toThrow(TimezoneMismatchError);
  });

  // The guard judges only the rows a batch can keep, so its decision can change either way
  // against the unfiltered export (PR #287 review, PM decision: the probe checks the timezone).
  describe("the guard on fewer rows: today's filtered behaviour", () => {
    it("now fails a batch the unfiltered export passed", async () => {
      const rows = [
        ...Array.from({ length: 51 }, (_, i) => event(`old-${i}`, F - 3 * DAY, F - 3 * DAY)),
        ...Array.from({ length: 48 }, (_, i) => event(`new-${i}`, F + HOUR, F + HOUR)),
        event("ahead", F + 20 * HOUR, F),
      ];
      // Unfiltered: 1 of 100 rows ahead, at the 1% limit, and the batch stores 49 events.
      expect(await storedIds(rows)).toHaveLength(49);
      // Filtered: the same 49 rows are exported, but 1 of 49 is ahead.
      expect(filtered(rows)).toHaveLength(49);
      await expect(storedIds(filtered(rows))).rejects.toThrow(TimezoneMismatchError);
    });

    it("now passes a batch the unfiltered export failed (Seoul read as UTC)", async () => {
      const rows = [
        ...Array.from({ length: 10 }, (_, i) =>
          event(`lookback-${i}`, F - 3 * DAY + 9 * HOUR, F - 3 * DAY),
        ),
        ...Array.from({ length: 99 }, (_, i) =>
          event(`batch-${i}`, F + HOUR + i * MINUTE, F + HOUR + i * MINUTE),
        ),
        event("ahead", F + 2 * HOUR, F - 7 * HOUR),
      ];
      // Unfiltered: 11 of 110 rows ahead, so the batch fails.
      await expect(storedIds(rows)).rejects.toThrow(TimezoneMismatchError);
      // Filtered: the look-back rows are not exported; 1 of 100 is ahead, and 100 events load.
      expect(filtered(rows)).toHaveLength(100);
      expect(await storedIds(filtered(rows))).toHaveLength(100);
    });
  });
});

describe("the batch size hint", () => {
  it("estimates the events per day that fit 900 s, as the import guide states", () => {
    expect(estimatedMixpanelEventsPerDay(1)).toBe(1_583_113);
    expect(estimatedMixpanelEventsPerDay(2)).toBe(1_109_057);
    expect(estimatedMixpanelEventsPerDay(5)).toBe(584_225);
  });

  const TARGET = "the estimate for the 900-second stage target (half the 30-minute limit)";

  it("names the largest smaller batch that meets the target, or says plainly none does", () => {
    expect(mixpanelBatchHint({ rowsPerDay: 584_000, batchDays: 5 })).toBeNull();
    expect(mixpanelBatchHint({ rowsPerDay: 600_000, batchDays: 5 })).toBe(
      `Batch size:   about 600,000 recent export rows a day; --batch-days 4 meets ${TARGET} for a full batch; a long range may need --from and --to to stay under the 6,000-step cap`,
    );
    expect(mixpanelBatchHint({ rowsPerDay: 1_500_000, batchDays: 5 })).toBe(
      `Batch size:   about 1,500,000 recent export rows a day; --batch-days 1 meets ${TARGET} for a full batch; a long range may need --from and --to to stay under the 6,000-step cap`,
    );
    expect(mixpanelBatchHint({ rowsPerDay: 2_000_000, batchDays: 5 })).toBe(
      `Batch size:   about 2,000,000 recent export rows a day; no smaller --batch-days meets ${TARGET}, not even 1`,
    );
    expect(mixpanelBatchHint({ rowsPerDay: 2_000_000, batchDays: 1 })).toBe(
      `Batch size:   about 2,000,000 recent export rows a day; even a one-day batch is above ${TARGET}, and no smaller --batch-days exists`,
    );
  });

  it("judges the longest actual batch, so it never suggests a setting that changes nothing", () => {
    // A one-day window is one one-day batch at --batch-days 5 and at 4.
    expect(
      mixpanelBatchHint({ rowsPerDay: 600_000, batchDays: 5, longestBatchDays: 1 }),
    ).toBeNull();
    // A three-day window: the batch is 3 days, so the hint starts from 3.
    expect(
      mixpanelBatchHint({
        rowsPerDay: 1_000_000,
        batchDays: 5,
        longestBatchDays: 3,
        stepsAt: () => 100,
        maxSteps: 6_000,
      }),
    ).toBe(
      `Batch size:   about 1,000,000 recent export rows a day; --batch-days 2 meets ${TARGET}`,
    );
  });

  it("says to split the range when the smaller setting would exceed the step cap", () => {
    const stepsAt = (b: number) => (b === 1 ? 8_399 : 2_267);
    expect(
      mixpanelBatchHint({ rowsPerDay: 1_500_000, batchDays: 5, stepsAt, maxSteps: 6_000 }),
    ).toBe(
      `Batch size:   about 1,500,000 recent export rows a day; --batch-days 1 would meet ${TARGET}, but this range then needs 8399 Workflow steps (cap: 6000); split the range with --from and --to and use --batch-days 1`,
    );
  });
});
