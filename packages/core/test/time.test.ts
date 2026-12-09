import { eventsRowSchema } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  formatTimestamp,
  MAX_FUTURE_SKEW_US,
  MAX_PAST_SKEW_US,
  parseTimestamp,
  resolveTime,
  type TimeInput,
} from "../src/index.ts";
import { MAX_TIMESTAMP_US, MIN_TIMESTAMP_US } from "../src/time.ts";

const MS = 1_000;
const SEC = 1_000_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const RECEIVED = new Date("2026-11-29T00:00:00.000Z");
const R = RECEIVED.getTime() * MS; // received_at in epoch microseconds
const at = (us: number) => formatTimestamp(us);

describe("parseTimestamp", () => {
  const ok: [string, string][] = [
    ["2026-11-28T10:00:00Z", "2026-11-28T10:00:00.000000Z"],
    ["2026-11-28T10:00:00", "2026-11-28T10:00:00.000000Z"], // no offset = UTC
    ["2026-11-28T10:00:00.123", "2026-11-28T10:00:00.123000Z"],
    ["2026-11-28T10:00:00.5Z", "2026-11-28T10:00:00.500000Z"],
    ["2026-11-28T10:00:00.123456Z", "2026-11-28T10:00:00.123456Z"],
    ["2026-11-28T10:00:00.123456789Z", "2026-11-28T10:00:00.123456Z"], // truncated to µs
    ["2026-11-28T10:00:00,25Z", "2026-11-28T10:00:00.250000Z"],
    ["2026-11-28T19:00:00+09:00", "2026-11-28T10:00:00.000000Z"],
    ["2026-11-28T19:00:00+0900", "2026-11-28T10:00:00.000000Z"],
    ["2026-11-28T19:00:00+09", "2026-11-28T10:00:00.000000Z"],
    ["2026-11-28T04:30:00-05:30", "2026-11-28T10:00:00.000000Z"],
    ["2026-11-28T10:00:00.123456+00:00", "2026-11-28T10:00:00.123456Z"], // Python isoformat
    ["2026-11-28t10:00:00z", "2026-11-28T10:00:00.000000Z"],
    ["2026-11-28 10:00:00", "2026-11-28T10:00:00.000000Z"],
    ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000000Z"], // leap day
    ["2000-01-01T00:00:00Z", "2000-01-01T00:00:00.000000Z"], // lower bound, inclusive
    ["2000-01-01T09:00:00+09:00", "2000-01-01T00:00:00.000000Z"],
    ["2199-12-31T23:59:59.999999Z", "2199-12-31T23:59:59.999999Z"], // last accepted µs
  ];
  it.each(ok)("parses %s", (input, expected) => {
    const result = parseTimestamp(input);
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(formatTimestamp(result.epochMicros)).toBe(expected);
  });

  const invalid: [string, unknown][] = [
    ["date only", "2026-11-28"],
    ["no seconds", "2026-11-28T10:00Z"],
    ["month 13", "2026-13-01T00:00:00Z"],
    ["month 0", "2026-00-01T00:00:00Z"],
    ["day 0", "2026-11-00T00:00:00Z"],
    ["Feb 29 in a common year", "2026-02-29T00:00:00Z"],
    ["Nov 31", "2026-11-31T00:00:00Z"],
    ["hour 24", "2026-11-28T24:00:00Z"],
    ["minute 60", "2026-11-28T10:60:00Z"],
    ["leap second", "2026-12-31T23:59:60Z"],
    ["offset hour 24", "2026-11-28T10:00:00+24:00"],
    ["offset minute 60", "2026-11-28T10:00:00+09:60"],
    ["10 fraction digits", "2026-11-28T10:00:00.1234567890Z"],
    ["trailing text", "2026-11-28T10:00:00Z junk"],
    ["leading space", " 2026-11-28T10:00:00Z"],
    ["free text", "yesterday"],
    ["epoch number", 1732838400000],
    ["boolean", true],
    ["object", { t: "2026-11-28T10:00:00Z" }],
    ["array", ["2026-11-28T10:00:00Z"]],
    ["Date object", new Date("2026-11-28T10:00:00Z")],
    ["1970 (device clock reset)", "1970-01-01T00:00:00Z"],
    ["just before 2000", "1999-12-31T23:59:59.999999Z"],
    ["2000 local but 1999 UTC", "2000-01-01T08:59:59+09:00"],
    ["2200 (upper bound, exclusive)", "2200-01-01T00:00:00Z"],
    ["year 9999", "9999-12-31T23:59:59Z"],
    ["year 0000", "0000-01-01T00:00:00Z"],
  ];
  it.each(invalid)("rejects %s", (_name, input) => {
    expect(parseTimestamp(input)).toEqual({ status: "invalid" });
  });

  it.each([null, undefined, ""])("treats %j as absent", (input) => {
    expect(parseTimestamp(input)).toEqual({ status: "absent" });
  });
});

describe("formatTimestamp", () => {
  it("always writes six fraction digits and Z", () => {
    expect(at(R)).toBe("2026-11-29T00:00:00.000000Z");
    expect(at(R + 1)).toBe("2026-11-29T00:00:00.000001Z");
    expect(at(R - 1)).toBe("2026-11-28T23:59:59.999999Z");
    expect(at(R + 123_456)).toBe("2026-11-29T00:00:00.123456Z");
  });
});

interface Row {
  name: string;
  input: Omit<TimeInput, "receivedAt">;
  occurred: number;
  basis: string;
  original: number | null;
  sent: number | null;
}

// spec: 6.3.time
// One case per row and per parenthetical branch of the brief's decision table (6.3).
// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.3.time#present",
  "6.3.time#present-2",
  "6.3.time#absent-parse-failure-out-of-range",
] as const;

/** Map a case name onto the decision-table row it asserts. Offset cases follow the row they enter. */
function rowOf(name: string): (typeof COVERED_ROWS)[number] {
  if (
    name.startsWith("row 1") ||
    name === "offset: derived original_at goes through row 1" ||
    name === "offset: fractional milliseconds round to microseconds"
  ) {
    return "6.3.time#present";
  }
  if (
    name.startsWith("row 2") ||
    name === "offset: with $ignore_sent_at=true goes through row 2" ||
    name === "offset: ignored when timestamp is present"
  ) {
    return "6.3.time#present-2";
  }
  return "6.3.time#absent-parse-failure-out-of-range";
}

const decisionTable: Row[] = [
  // Row 1: original_at and sent_at, $ignore_sent_at false.
  {
    name: "row 1 corrected: device clock 12h behind",
    input: { originalAt: "2026-11-28T12:00:00Z", sentAt: "2026-11-28T12:00:10Z" },
    occurred: R - 10 * SEC,
    basis: "corrected",
    original: R - 12 * HOUR,
    sent: R - 12 * HOUR + 10 * SEC,
  },
  {
    name: "row 1 corrected: $ignore_sent_at explicitly false",
    input: {
      originalAt: "2026-11-28T12:00:00Z",
      sentAt: "2026-11-28T12:00:10Z",
      ignoreSentAt: false,
    },
    occurred: R - 10 * SEC,
    basis: "corrected",
    original: R - 12 * HOUR,
    sent: R - 12 * HOUR + 10 * SEC,
  },
  {
    name: "row 1 corrected: exactly received_at is not a reset",
    input: { originalAt: "2030-01-01T00:00:00Z", sentAt: "2030-01-01T00:00:00Z" },
    occurred: R,
    basis: "corrected",
    original: Date.UTC(2030, 0, 1) * MS,
    sent: Date.UTC(2030, 0, 1) * MS,
  },
  {
    name: "row 1 reset_future: sent_at before original_at",
    input: { originalAt: "2026-11-28T12:00:10Z", sentAt: "2026-11-28T12:00:00Z" },
    occurred: R,
    basis: "reset_future",
    original: R - 12 * HOUR + 10 * SEC,
    sent: R - 12 * HOUR,
  },
  {
    name: "row 1 reset_future: 1µs past received_at (no +5 minute allowance in row 1)",
    input: { originalAt: "2026-11-28T12:00:00.000001Z", sentAt: "2026-11-28T12:00:00Z" },
    occurred: R,
    basis: "reset_future",
    original: R - 12 * HOUR + 1,
    sent: R - 12 * HOUR,
  },
  {
    name: "row 1 corrected: exactly received_at - 30 days",
    input: { originalAt: "2026-10-01T00:00:00Z", sentAt: "2026-10-31T00:00:00Z" },
    occurred: R - 30 * DAY,
    basis: "corrected",
    original: Date.UTC(2026, 9, 1) * MS,
    sent: Date.UTC(2026, 9, 31) * MS,
  },
  {
    name: "row 1 reset_past: 1µs before received_at - 30 days",
    input: { originalAt: "2026-09-30T23:59:59.999999Z", sentAt: "2026-10-31T00:00:00Z" },
    occurred: R,
    basis: "reset_past",
    original: Date.UTC(2026, 9, 1) * MS - 1,
    sent: Date.UTC(2026, 9, 31) * MS,
  },
  // Row 2: original_at, no usable sent_at (absent, invalid, or $ignore_sent_at=true).
  {
    name: "row 2 client: sent_at absent",
    input: { originalAt: "2026-11-28T23:00:00Z", sentAt: undefined },
    occurred: R - HOUR,
    basis: "client",
    original: R - HOUR,
    sent: null,
  },
  {
    name: "row 2 client: sent_at null",
    input: { originalAt: "2026-11-28T23:00:00Z", sentAt: null },
    occurred: R - HOUR,
    basis: "client",
    original: R - HOUR,
    sent: null,
  },
  {
    name: "row 2 client: sent_at unparseable is treated as absent and stored as NULL",
    input: { originalAt: "2026-11-28T23:00:00Z", sentAt: "not a time" },
    occurred: R - HOUR,
    basis: "client",
    original: R - HOUR,
    sent: null,
  },
  {
    name: "row 2 client: $ignore_sent_at=true ignores a valid sent_at but still stores it",
    input: {
      originalAt: "2026-11-28T23:00:00Z",
      sentAt: "2026-11-28T12:00:00Z",
      ignoreSentAt: true,
    },
    occurred: R - HOUR,
    basis: "client",
    original: R - HOUR,
    sent: R - 12 * HOUR,
  },
  {
    name: "row 2 client: exactly received_at + 5 minutes",
    input: { originalAt: "2026-11-29T00:05:00Z", sentAt: undefined },
    occurred: R + 5 * MIN,
    basis: "client",
    original: R + 5 * MIN,
    sent: null,
  },
  {
    name: "row 2 reset_future: 1µs past received_at + 5 minutes",
    input: { originalAt: "2026-11-29T00:05:00.000001Z", sentAt: undefined },
    occurred: R,
    basis: "reset_future",
    original: R + 5 * MIN + 1,
    sent: null,
  },
  {
    name: "row 2 reset_future with $ignore_sent_at=true",
    input: {
      originalAt: "2027-01-01T00:00:00Z",
      sentAt: "2027-01-01T00:00:00Z",
      ignoreSentAt: true,
    },
    occurred: R,
    basis: "reset_future",
    original: Date.UTC(2027, 0, 1) * MS,
    sent: Date.UTC(2027, 0, 1) * MS,
  },
  {
    name: "row 2 client: exactly received_at - 30 days",
    input: { originalAt: "2026-10-30T00:00:00Z", sentAt: undefined },
    occurred: R - 30 * DAY,
    basis: "client",
    original: R - 30 * DAY,
    sent: null,
  },
  {
    name: "row 2 reset_past: 1µs before received_at - 30 days",
    input: { originalAt: "2026-10-29T23:59:59.999999Z", sentAt: undefined },
    occurred: R,
    basis: "reset_past",
    original: R - 30 * DAY - 1,
    sent: null,
  },
  // Row 3: original_at absent / unparseable / out of range; sent_at does not matter.
  {
    name: "row 3 received: original_at absent",
    input: { originalAt: undefined, sentAt: "2026-11-28T23:59:59Z" },
    occurred: R,
    basis: "received",
    original: null,
    sent: R - SEC,
  },
  {
    name: "row 3 received: original_at null, no sent_at",
    input: { originalAt: null, sentAt: undefined },
    occurred: R,
    basis: "received",
    original: null,
    sent: null,
  },
  {
    name: "row 3 received: original_at empty string",
    input: { originalAt: "", sentAt: undefined },
    occurred: R,
    basis: "received",
    original: null,
    sent: null,
  },
  {
    name: "row 3 invalid: unparseable original_at stored as NULL",
    input: { originalAt: "yesterday", sentAt: "2026-11-28T23:59:59Z" },
    occurred: R,
    basis: "invalid",
    original: null,
    sent: R - SEC,
  },
  {
    name: "row 3 invalid: numeric original_at",
    input: { originalAt: 1764374400000, sentAt: undefined },
    occurred: R,
    basis: "invalid",
    original: null,
    sent: null,
  },
  {
    name: "row 3 invalid: year out of range (1970)",
    input: { originalAt: "1970-01-01T00:00:00Z", sentAt: "1970-01-01T00:00:05Z" },
    occurred: R,
    basis: "invalid",
    original: null,
    sent: null,
  },
  {
    name: "row 3 invalid: year out of range (2200)",
    input: { originalAt: "2200-01-01T00:00:00Z", sentAt: undefined },
    occurred: R,
    basis: "invalid",
    original: null,
    sent: null,
  },
  // PostHog legacy offset: original_at = sent_at - offset when there is no timestamp.
  {
    name: "offset: derived original_at goes through row 1",
    input: { originalAt: undefined, sentAt: "2026-11-28T12:00:10Z", offsetMs: 5_000 },
    occurred: R - 5 * SEC,
    basis: "corrected",
    original: R - 12 * HOUR + 5 * SEC,
    sent: R - 12 * HOUR + 10 * SEC,
  },
  {
    name: "offset: fractional milliseconds round to microseconds",
    input: { originalAt: undefined, sentAt: "2026-11-28T12:00:10Z", offsetMs: 1.0004 },
    occurred: R - 1 * MS,
    basis: "corrected",
    original: R - 12 * HOUR + 10 * SEC - 1 * MS,
    sent: R - 12 * HOUR + 10 * SEC,
  },
  {
    name: "offset: with $ignore_sent_at=true goes through row 2",
    input: {
      originalAt: undefined,
      sentAt: "2026-11-28T23:00:00Z",
      offsetMs: 60_000,
      ignoreSentAt: true,
    },
    occurred: R - HOUR - MIN,
    basis: "client",
    original: R - HOUR - MIN,
    sent: R - HOUR,
  },
  {
    name: "offset: ignored when sent_at is absent",
    input: { originalAt: undefined, sentAt: undefined, offsetMs: 5_000 },
    occurred: R,
    basis: "received",
    original: null,
    sent: null,
  },
  {
    name: "offset: ignored when it is not a number",
    input: { originalAt: undefined, sentAt: "2026-11-28T23:00:00Z", offsetMs: "5000" },
    occurred: R,
    basis: "received",
    original: null,
    sent: R - HOUR,
  },
  {
    name: "offset: ignored when timestamp is present",
    input: { originalAt: "2026-11-28T23:00:00Z", sentAt: undefined, offsetMs: 5_000 },
    occurred: R - HOUR,
    basis: "client",
    original: R - HOUR,
    sent: null,
  },
  {
    name: "offset: ignored when timestamp is present but invalid",
    input: { originalAt: "garbage", sentAt: "2026-11-28T23:00:00Z", offsetMs: 5_000 },
    occurred: R,
    basis: "invalid",
    original: null,
    sent: R - HOUR,
  },
  {
    name: "offset: derived original_at out of range is invalid",
    input: { originalAt: undefined, sentAt: "2026-11-28T23:00:00Z", offsetMs: 1e15 },
    occurred: R,
    basis: "invalid",
    original: null,
    sent: R - HOUR,
  },
];

describe("resolveTime decision table", () => {
  it.each(COVERED_ROWS)("%s", (rowId) => {
    const cases = decisionTable.filter((row) => rowOf(row.name) === rowId);
    expect(cases.length, rowId).toBeGreaterThan(0);
    for (const { input, occurred, basis, original, sent } of cases) {
      const { columns } = resolveTime({ receivedAt: RECEIVED, ...input });
      expect(columns).toEqual({
        received_at: "2026-11-29T00:00:00.000000Z",
        occurred_at: at(occurred),
        time_basis: basis,
        original_at: original === null ? null : at(original),
        sent_at: sent === null ? null : at(sent),
      });
    }
  });

  it("throws on an invalid receivedAt (a caller bug, not client input)", () => {
    expect(() =>
      resolveTime({ receivedAt: new Date(Number.NaN), originalAt: undefined, sentAt: undefined }),
    ).toThrow(RangeError);
  });
});

describe("resolveTime hashTimestamp (h1: time input)", () => {
  const base = { receivedAt: RECEIVED, sentAt: undefined };
  it("is the raw client string, not the normalized value", () => {
    const raw = "2026-11-28T19:00:00.5+09:00";
    expect(resolveTime({ ...base, originalAt: raw }).hashTimestamp).toBe(raw);
  });
  it("is the raw string even when occurred_at was reset", () => {
    const raw = "2027-06-01T00:00:00Z";
    const result = resolveTime({ ...base, originalAt: raw });
    expect(result.columns.time_basis).toBe("reset_future");
    expect(result.hashTimestamp).toBe(raw);
  });
  it.each([undefined, null, "", "garbage", "1970-01-01T00:00:00Z", 42])(
    "is null for original_at %j (forces r1:)",
    (originalAt) => {
      expect(resolveTime({ ...base, originalAt }).hashTimestamp).toBeNull();
    },
  );
  it("is the formatted derived time for a PostHog legacy offset", () => {
    const result = resolveTime({
      receivedAt: RECEIVED,
      originalAt: undefined,
      sentAt: "2026-11-28T23:00:00Z",
      offsetMs: 1_500,
    });
    expect(result.hashTimestamp).toBe("2026-11-28T22:59:58.500000Z");
  });
});

// Deterministic PRNG so failures reproduce.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("resolveTime invariant (property-style)", () => {
  it("keeps received_at - 30 days <= occurred_at <= received_at + 5 minutes", () => {
    const rand = mulberry32(20261129);
    const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)] as T;
    const offsets = [
      0,
      SEC,
      MIN,
      5 * MIN,
      5 * MIN + 1,
      HOUR,
      DAY,
      30 * DAY,
      30 * DAY + 1,
      365 * DAY,
    ];
    const randomOffset = () => {
      const magnitude = rand() < 0.5 ? pick(offsets) : Math.floor(rand() * 400 * DAY);
      return (rand() < 0.5 ? -1 : 1) * (magnitude + pick([-1, 0, 1]));
    };
    const randomTime = (anchor: number): unknown => {
      const r = rand();
      if (r < 0.05) return undefined;
      if (r < 0.08) return null;
      if (r < 0.1) return "";
      if (r < 0.13) return pick(["garbage", "1970-01-01T00:00:00Z", "2026-02-30T00:00:00Z", 0, {}]);
      const iso = at(anchor + randomOffset());
      if (r < 0.2) return iso.replace("Z", ""); // no offset
      if (r < 0.25) return iso.replace(".", ",").replace("Z", "+00:00");
      return iso;
    };

    const counts: Record<string, number> = {};
    for (let i = 0; i < 50_000; i++) {
      const receivedMs = Date.UTC(2001, 0, 1) + Math.floor(rand() * 180 * 365 * 86_400_000);
      const received = receivedMs * MS;
      const input: TimeInput = {
        receivedAt: new Date(receivedMs),
        originalAt: randomTime(received),
        sentAt: randomTime(received),
        ignoreSentAt: rand() < 0.2,
        offsetMs: rand() < 0.2 ? Math.floor((rand() - 0.3) * 1e9) : undefined,
      };
      const { columns } = resolveTime(input);
      const occurred = parseTimestamp(columns.occurred_at);
      if (occurred.status !== "ok")
        throw new Error(`unparseable occurred_at ${columns.occurred_at}`);
      const ok =
        occurred.epochMicros >= received - MAX_PAST_SKEW_US &&
        occurred.epochMicros <= received + MAX_FUTURE_SKEW_US;
      if (!ok) throw new Error(`invariant broken for ${JSON.stringify(input)}`);
      if (columns.original_at === null && !["received", "invalid"].includes(columns.time_basis)) {
        throw new Error(`basis ${columns.time_basis} without original_at`);
      }
      if (
        ["received", "invalid"].includes(columns.time_basis) &&
        columns.occurred_at !== columns.received_at
      ) {
        throw new Error("received/invalid basis must use received_at");
      }
      counts[columns.time_basis] = (counts[columns.time_basis] ?? 0) + 1;
    }
    // Every basis was exercised.
    for (const basis of [
      "corrected",
      "client",
      "received",
      "reset_future",
      "reset_past",
      "invalid",
    ]) {
      expect(counts[basis] ?? 0).toBeGreaterThan(100);
    }
  });

  it("produces timestamps the events row validator accepts", () => {
    const { columns } = resolveTime({
      receivedAt: RECEIVED,
      originalAt: "2026-11-28T12:00:00.123456789+09:00",
      sentAt: "2026-11-28T12:00:01",
    });
    const row = {
      project_id: "p1",
      event_id: "e1",
      ...columns,
      event_kind: "track",
      event_name: "x",
      distinct_id: "u1",
      distinct_id_kind: "user",
      platform: "server",
      properties: {},
      context: {},
      source_protocol: "segment",
      normalization_version: 1,
    };
    expect(eventsRowSchema.safeParse(row).success).toBe(true);
  });

  it("preserves exact microsecond precision when receivedAtMicros is supplied", () => {
    const micros = R + 123_456; // 2026-11-29T00:00:00.123456Z
    const { columns } = resolveTime({
      receivedAt: new Date(0), // overridden by receivedAtMicros
      receivedAtMicros: micros,
      originalAt: "2026-11-29T00:05:00.123456Z", // exact +5 min boundary at microsecond resolution
      sentAt: undefined,
    });
    expect(columns.received_at).toBe("2026-11-29T00:00:00.123456Z");
    expect(columns.occurred_at).toBe("2026-11-29T00:05:00.123456Z");
    expect(columns.time_basis).toBe("client");

    const future = resolveTime({
      receivedAt: new Date(0),
      receivedAtMicros: micros,
      originalAt: "2026-11-29T00:05:00.123457Z", // 1µs over +5 min
      sentAt: undefined,
    });
    expect(future.columns.occurred_at).toBe("2026-11-29T00:00:00.123456Z");
    expect(future.columns.time_basis).toBe("reset_future");
  });

  it("rejects out-of-range or non-integer receivedAtMicros", () => {
    for (const bad of [Number.NaN, 1.5, MIN_TIMESTAMP_US - 1, MAX_TIMESTAMP_US]) {
      expect(() =>
        resolveTime({
          receivedAt: RECEIVED,
          receivedAtMicros: bad,
          originalAt: "2026-11-28T12:00:00Z",
          sentAt: undefined,
        }),
      ).toThrow(RangeError);
    }
  });
});
