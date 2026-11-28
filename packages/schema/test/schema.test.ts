import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type EventsRow,
  eventsRowSchema,
  type IdentityEdgesRow,
  identityEdgesRowSchema,
  TABLES,
} from "../src/index.ts";

const pkgRoot = new URL("..", import.meta.url);

function streamFields(table: string): { name: string; type: string; required: boolean }[] {
  return JSON.parse(readFileSync(new URL(`streams/${table}.schema.json`, pkgRoot), "utf8")).fields;
}

const event: EventsRow = {
  project_id: "p1",
  event_id: "e1",
  received_at: "2026-11-29T00:00:00.000000Z",
  occurred_at: "2026-11-28T23:59:58.123456Z",
  original_at: null,
  time_basis: "received",
  event_kind: "track",
  event_name: "Order Completed",
  distinct_id: "u1",
  distinct_id_kind: "user",
  platform: "server",
  properties: { revenue: 19 },
  traits: null,
  context: {},
  source_protocol: "segment",
  normalization_version: 1,
};

const edge: IdentityEdgesRow = {
  project_id: "p1",
  from_id: "anon1",
  to_id: "u1",
  received_at: "2026-11-29T00:00:00Z",
  occurred_at: "2026-11-29T00:00:00Z",
  event_id: "e1",
  edge_type: "identify",
  source_protocol: "posthog",
  normalization_version: 1,
};

describe("generated outputs", () => {
  it("are up to date with tables/*.json", () => {
    execFileSync(process.execPath, ["scripts/generate.ts", "--check"], { cwd: pkgRoot });
  });

  it("stream schemas match the table definitions column for column", () => {
    for (const table of ["events", "identity_edges"] as const) {
      const expected = TABLES[table].fields.map(({ name, type, required }) => ({
        name,
        type,
        required,
      }));
      expect(streamFields(table)).toEqual(expected);
    }
  });

  it("keeps the column counts frozen in the brief", () => {
    expect(TABLES.events.fields).toHaveLength(27);
    expect(TABLES.identity_edges.fields).toHaveLength(9);
  });
});

describe("eventsRowSchema", () => {
  it("accepts a valid row with null or absent optional columns", () => {
    expect(eventsRowSchema.safeParse(event).success).toBe(true);
  });

  it.each([
    ["missing required column", { ...event, distinct_id: undefined }],
    ["null in a required column", { ...event, properties: null }],
    ["wrong scalar type", { ...event, normalization_version: "1" }],
    ["non-integer int32", { ...event, normalization_version: 1.5 }],
    ["int32 overflow", { ...event, normalization_version: 2 ** 31 }],
    ["value outside the enum", { ...event, platform: "iOS" }],
    ["timestamp with an offset", { ...event, received_at: "2026-11-29T09:00:00+09:00" }],
    ["timestamp without a zone", { ...event, received_at: "2026-11-29T00:00:00" }],
    ["JSON column holding an array", { ...event, properties: [1, 2] }],
    ["JSON column holding a string", { ...event, context: "{}" }],
    ["unknown column", { ...event, raw: "{}" }],
  ])("rejects %s", (_name, row) => {
    expect(eventsRowSchema.safeParse(row).success).toBe(false);
  });
});

describe("identityEdgesRowSchema", () => {
  it("accepts a valid edge", () => {
    expect(identityEdgesRowSchema.safeParse(edge).success).toBe(true);
  });

  it("rejects an unknown edge_type", () => {
    expect(identityEdgesRowSchema.safeParse({ ...edge, edge_type: "merge" }).success).toBe(false);
  });
});
