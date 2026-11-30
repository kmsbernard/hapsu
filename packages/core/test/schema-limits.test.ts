import { type ColumnDef, TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import { CLIENT_EVENT_ID_MAX_LENGTH } from "../src/event-id.ts";
import { ID_MAX_LENGTH } from "../src/ids.ts";
import { JSON_MAX_BYTES, JSON_MAX_DEPTH } from "../src/json.ts";

// The limits @hapsu/schema documents (and get_schema shows) are the ones this package enforces.
function column(table: keyof typeof TABLES, name: string): ColumnDef {
  const fields: readonly ColumnDef[] = TABLES[table].fields;
  const found = fields.find((c) => c.name === name);
  if (!found) throw new Error(`no column ${table}.${name}`);
  return found;
}

describe("documented limits match the enforced ones", () => {
  it.each([
    ["events", "distinct_id"],
    ["events", "user_id"],
    ["events", "anonymous_id"],
    ["identity_edges", "from_id"],
    ["identity_edges", "to_id"],
  ] as const)("%s.%s is an identifier of at most ID_MAX_LENGTH", (table, name) => {
    expect(column(table, name).maxLength).toBe(ID_MAX_LENGTH);
  });

  it.each([
    ["events", "event_id"],
    ["identity_edges", "event_id"],
  ] as const)("%s.%s fits a client ID and every generated ID", (table, name) => {
    expect(column(table, name).maxLength).toBe(CLIENT_EVENT_ID_MAX_LENGTH);
    // Generated IDs: a 3-character prefix and a SHA-256 hex digest at the longest.
    expect(3 + 64).toBeLessThanOrEqual(CLIENT_EVENT_ID_MAX_LENGTH);
  });

  it("every JSON column documents the shared size and depth limits", () => {
    const json = TABLES.events.fields.filter((c) => c.type === "json") as readonly ColumnDef[];
    expect(json.map((c) => c.name)).toEqual(["properties", "traits", "context"]);
    for (const c of json) {
      expect(c.maxBytes).toBe(JSON_MAX_BYTES);
      expect(c.maxDepth).toBe(JSON_MAX_DEPTH);
    }
  });
});
