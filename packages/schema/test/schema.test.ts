import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type ColumnDef,
  type EventsRow,
  eventsRowSchema,
  type IdentityEdgesRow,
  identityEdgesRowSchema,
  PII_CLASSES,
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
    expect(TABLES.events.fields).toHaveLength(30);
    expect(TABLES.identity_edges.fields).toHaveLength(9);
  });
});

const TABLE_NAMES = ["events", "identity_edges"] as const;

function allColumns(table: (typeof TABLE_NAMES)[number]): readonly ColumnDef[] {
  return [...TABLES[table].systemColumns, ...TABLES[table].fields];
}

function exampleRow(table: (typeof TABLE_NAMES)[number]): Record<string, unknown> {
  const fields: readonly ColumnDef[] = TABLES[table].fields;
  return Object.fromEntries(fields.map((c) => [c.name, c.example]));
}

describe("column documentation", () => {
  const columns = TABLE_NAMES.flatMap((t) => allColumns(t).map((c) => [`${t}.${c.name}`, c]));

  it.each(columns)("%s has a description, a personal-data class and an example", (_name, c) => {
    const col = c as ColumnDef;
    expect(col.description.length).toBeGreaterThan(20);
    expect(Object.keys(PII_CLASSES)).toContain(col.pii);
    expect(col.example).not.toBeUndefined();
    expect(col.example).not.toBeNull();
  });

  it.each(columns.filter(([, c]) => (c as ColumnDef).enum))(
    "%s describes exactly its enum values",
    (_name, c) => {
      const col = c as ColumnDef;
      expect(Object.keys(col.enumDescriptions ?? {})).toEqual(col.enum);
      for (const text of Object.values(col.enumDescriptions ?? {})) {
        expect(text.length).toBeGreaterThan(20);
      }
    },
  );

  it("only enum columns carry enumDescriptions", () => {
    for (const [, c] of columns) {
      const col = c as ColumnDef;
      if (!col.enum) expect(col.enumDescriptions).toBeUndefined();
    }
  });

  it("limits sit on the column types they apply to", () => {
    for (const [, c] of columns) {
      const col = c as ColumnDef;
      if (col.maxLength !== undefined) expect(col.type).toBe("string");
      if (col.type === "json") {
        expect(col.maxBytes).toBeGreaterThan(0);
        expect(col.maxDepth).toBeGreaterThan(0);
      } else {
        expect(col.maxBytes).toBeUndefined();
        expect(col.maxDepth).toBeUndefined();
        expect(col.paths).toBeUndefined();
      }
    }
  });

  it("the examples of each table form a row its validator accepts", () => {
    expect(eventsRowSchema.safeParse(exampleRow("events")).error?.issues).toBeUndefined();
    expect(
      identityEdgesRowSchema.safeParse(exampleRow("identity_edges")).error?.issues,
    ).toBeUndefined();
  });

  it("the events examples obey the time invariant they document", () => {
    const row = exampleRow("events");
    const ms = (key: string) => Date.parse(row[key] as string);
    expect(row.time_basis).toBe("corrected");
    expect(ms("occurred_at")).toBe(ms("received_at") - (ms("sent_at") - ms("original_at")));
  });

  it("the same column means the same thing in both tables", () => {
    const events = new Map(allColumns("events").map((c) => [c.name, c]));
    for (const edge of allColumns("identity_edges")) {
      const event = events.get(edge.name);
      if (!event) continue;
      expect([edge.name, edge.type, edge.pii, edge.maxLength]).toEqual([
        event.name,
        event.type,
        event.pii,
        event.maxLength,
      ]);
      // Webhook sources (e.g. revenuecat) emit no identity edges, so identity_edges.source_protocol
      // is intentionally a subset of events.source_protocol; all other shared enums must match.
      if (edge.name === "source_protocol") {
        expect(edge.enum).toBeDefined();
        expect(event.enum).toBeDefined();
        for (const value of edge.enum ?? []) expect(event.enum).toContain(value);
      } else {
        expect(edge.enum).toEqual(event.enum);
      }
    }
  });
});

describe("context paths", () => {
  const context = allColumns("events").find((c) => c.name === "context");
  const paths = context?.paths ?? [];

  it("are documented, unique and well formed", () => {
    expect(paths.length).toBeGreaterThan(0);
    expect(new Set(paths.map((p) => p.path)).size).toBe(paths.length);
    for (const p of paths) {
      expect(p.path).toMatch(/^[A-Za-z_]+(\.[A-Za-z_]+)*$/);
      expect(p.description.length).toBeGreaterThan(5);
      // A path no protocol can fill would be dead documentation.
      expect(p.segment ?? p.posthog ?? p.mixpanel).not.toBeNull();
      expect(p.mixpanel === null || typeof p.mixpanel === "string").toBe(true);
      if (p.pii !== undefined) expect(Object.keys(PII_CLASSES)).toContain(p.pii);
    }
  });

  it("the context example uses documented paths only, with the documented types", () => {
    const leaves = (value: unknown, prefix: string): [string, unknown][] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k))
        : [[prefix, value]];
    const byPath = new Map(paths.map((p) => [p.path, p]));
    for (const [path, value] of leaves(context?.example, "")) {
      expect(byPath.get(path)?.type, path).toBe(typeof value);
    }
    // Paths are leaves or documented maps: none is the parent of another.
    for (const p of paths) {
      expect(paths.some((q) => q.path.startsWith(`${p.path}.`))).toBe(false);
    }
  });
});

describe("eventsRowSchema", () => {
  it("accepts a valid row with null or absent optional columns", () => {
    expect(eventsRowSchema.safeParse(event).success).toBe(true);
  });

  it("accepts mixpanel and revenuecat as source_protocol on events", () => {
    expect(eventsRowSchema.safeParse({ ...event, source_protocol: "mixpanel" }).success).toBe(true);
    expect(eventsRowSchema.safeParse({ ...event, source_protocol: "revenuecat" }).success).toBe(
      true,
    );
  });

  it("accepts group as distinct_id_kind on events and rejects unknown values", () => {
    for (const kind of ["user", "anonymous", "unknown", "group", "shared"] as const) {
      expect(eventsRowSchema.safeParse({ ...event, distinct_id_kind: kind }).success).toBe(true);
    }
    expect(eventsRowSchema.safeParse({ ...event, distinct_id_kind: "company" }).success).toBe(
      false,
    );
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
    ["distinct_id over maxLength", { ...event, distinct_id: "x".repeat(201) }],
    ["event_id over maxLength", { ...event, event_id: "x".repeat(129) }],
    ["country_code over maxLength", { ...event, country_code: "KOR" }],
  ])("rejects %s", (_name, row) => {
    expect(eventsRowSchema.safeParse(row).success).toBe(false);
  });

  it("counts maxLength in code points, not UTF-16 units", () => {
    // 200 astral characters are 400 UTF-16 units.
    const id = "\u{1F600}".repeat(200);
    expect(eventsRowSchema.safeParse({ ...event, distinct_id: id }).success).toBe(true);
    expect(eventsRowSchema.safeParse({ ...event, distinct_id: `${id}x` }).success).toBe(false);
  });
});

describe("identityEdgesRowSchema", () => {
  it("accepts a valid edge", () => {
    expect(identityEdgesRowSchema.safeParse(edge).success).toBe(true);
  });

  it("rejects an unknown edge_type", () => {
    expect(identityEdgesRowSchema.safeParse({ ...edge, edge_type: "merge" }).success).toBe(false);
  });

  it("accepts mixpanel as source_protocol on identity_edges", () => {
    expect(identityEdgesRowSchema.safeParse({ ...edge, source_protocol: "mixpanel" }).success).toBe(
      true,
    );
  });

  it("rejects revenuecat as source_protocol (webhook sources emit no edges)", () => {
    expect(
      identityEdgesRowSchema.safeParse({ ...edge, source_protocol: "revenuecat" }).success,
    ).toBe(false);
  });
});
