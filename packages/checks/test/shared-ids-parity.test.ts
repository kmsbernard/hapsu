// The shared IDs and person kinds of #252 are written in three places that cannot import each
// other: @hapsu/core (ingest and CLI), apps/mcp (query rules) and the Python GDPR job (erase
// predicate). This keeps them equal, and keeps person + non-person kinds equal to the schema enum.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./repo.ts";

function read(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

/** The string literals of the first `<marker> ... <end>` block. */
function literals(source: string, marker: string, end: string): string[] {
  const start = source.indexOf(marker);
  expect(start, marker).toBeGreaterThanOrEqual(0);
  const stop = source.indexOf(end, start + marker.length);
  expect(stop, end).toBeGreaterThan(start);
  const block = source.slice(start + marker.length, stop);
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

const python = read("apps/jobs/container/src/hapsu_jobs/shared_ids.py");
const core = read("packages/core/src/ids.ts");
const mcp = read("apps/mcp/src/tools/common.ts");

function coreSharedIds(): string[] {
  const start = core.indexOf("export const SHARED_DISTINCT_IDS");
  expect(start).toBeGreaterThanOrEqual(0);
  const list = core.slice(core.indexOf("= [", start), core.indexOf("];", start));
  return [...list.matchAll(/[A-Z][A-Z_]+/g)].map(([name]) => {
    const m = core.match(new RegExp(`export const ${name} = "([^"]+)";`));
    expect(m, name).not.toBeNull();
    return m?.[1] ?? "";
  });
}

describe("shared IDs and person kinds (#252) are the same in core, MCP and the GDPR job", () => {
  it("SHARED_DISTINCT_IDS: core and Python", () => {
    const fromPython = literals(python, "SHARED_DISTINCT_IDS = frozenset(", ")");
    const fromCore = coreSharedIds();
    expect(fromCore.sort()).toEqual(["$mp_exempt", "$posthog_cookieless"]);
    expect(fromPython.sort()).toEqual(fromCore);
  });

  it("PERSON_KINDS: MCP and Python", () => {
    const fromMcp = literals(mcp, "export const PERSON_KINDS = [", "]");
    const fromPython = literals(python, "\nPERSON_KINDS = (", ")");
    expect(fromMcp).toEqual(["user", "anonymous", "unknown"]);
    expect(fromPython).toEqual(fromMcp);
  });

  it("person kinds and the Python NON_PERSON_KINDS split the schema enum exactly", () => {
    const events = JSON.parse(read("packages/schema/tables/events.json")) as {
      fields: { name: string; enum?: string[] }[];
    };
    const kinds = events.fields.find((f) => f.name === "distinct_id_kind")?.enum ?? [];
    const person = literals(python, "\nPERSON_KINDS = (", ")");
    const nonPerson = literals(python, "NON_PERSON_KINDS = (", ")");
    expect(nonPerson).toEqual(["group", "shared"]);
    expect(person.filter((k) => nonPerson.includes(k))).toEqual([]);
    expect([...person, ...nonPerson].sort()).toEqual([...kinds].sort());
  });
});
