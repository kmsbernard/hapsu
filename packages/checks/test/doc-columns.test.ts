// spec: 6.3.events
// spec: 6.3.identity-edges
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { markdownFiles, repoRoot, splitTableRow } from "./repo.ts";

interface Field {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly enumValues?: readonly string[];
}

interface CatalogRow {
  readonly names: readonly string[];
  readonly type: string;
  readonly required: boolean;
  readonly enums: readonly string[] | null;
}

const ENUM_WAIVERS: readonly {
  readonly file: string;
  readonly table: "events" | "identity_edges";
  readonly column: string;
  readonly documented: readonly string[];
  readonly reason: string;
}[] = [
  {
    file: "docs/spec/6.3-event-schema.md",
    table: "events",
    column: "source_protocol",
    documented: ["segment", "posthog", "mixpanel", "revenuecat"],
    reason:
      "Lists mixpanel ahead of F7. The events schema stays segment, posthog, revenuecat until the Mixpanel adapter lands.",
  },
  {
    file: "docs/spec/6.3-event-schema.md",
    table: "identity_edges",
    column: "source_protocol",
    documented: ["segment", "posthog", "mixpanel"],
    reason:
      "Lists mixpanel ahead of F7. identity_edges stays segment and posthog until the Mixpanel adapter lands.",
  },
];

function loadTable(name: string): Field[] {
  const doc = JSON.parse(
    readFileSync(path.join(repoRoot, "packages/schema/tables", `${name}.json`), "utf8"),
  ) as {
    systemColumns: { name: string; type: string; required: boolean; enum?: string[] }[];
    fields: { name: string; type: string; required: boolean; enum?: string[] }[];
  };
  return [...doc.systemColumns, ...doc.fields].map((field) => ({
    name: field.name,
    type: field.type,
    required: field.required,
    ...(field.enum ? { enumValues: field.enum } : {}),
  }));
}

function typeToken(cell: string): string {
  const match = cell.replace(/[`*_]/g, " ").match(/\b(timestamp|string|json|int32)\b/i);
  return match?.[1]?.toLowerCase() ?? "";
}

function isRequired(cell: string): boolean | null {
  const plain = cell.replace(/[`*_]/g, "").toUpperCase();
  if (plain.includes("NOT NULL")) return true;
  if (plain.includes("NULL")) return false;
  return null;
}

function leadingEnums(cell: string): string[] | null {
  let rest = cell.trim();
  const values: string[] = [];
  for (;;) {
    const token = /^`([A-Za-z0-9_]+)`/.exec(rest);
    if (!token?.[1]) break;
    values.push(token[1]);
    rest = rest.slice(token[0].length);
    const sep = /^\s*(?:\/|\|)\s*/.exec(rest);
    if (!sep) break;
    rest = rest.slice(sep[0].length);
  }
  return values.length >= 2 ? values : null;
}

function isCatalogHeader(line: string): boolean {
  if (!line.trim().startsWith("|")) return false;
  const cells = splitTableRow(line).map((cell) => cell.replace(/[`*_]/g, "").trim().toLowerCase());
  return (
    cells[0] === "column" &&
    cells.some((cell) => cell.includes("type")) &&
    cells.some((cell) => cell.includes("null"))
  );
}

function tableOf(line: string): "events" | "identity_edges" | null {
  if (/identity_edges/.test(line) && /table|schema|hapsu\./i.test(line)) return "identity_edges";
  if (/\bevents\b/.test(line) && /table|schema|hapsu\./i.test(line)) return "events";
  return null;
}

function catalogs(rel: string): { table: "events" | "identity_edges"; rows: CatalogRow[] }[] {
  const lines = readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
  const found: { table: "events" | "identity_edges"; rows: CatalogRow[] }[] = [];
  let fence = false;
  let current: "events" | "identity_edges" | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    current = tableOf(line) ?? current;
    if (!isCatalogHeader(line) || !current) continue;
    const rows: CatalogRow[] = [];
    for (let j = i + 2; j < lines.length; j++) {
      const row = lines[j] ?? "";
      if (!row.trim().startsWith("|")) break;
      const cells = splitTableRow(row);
      const names = [...(cells[0] ?? "").matchAll(/`([A-Za-z0-9_]+)`/g)].map((hit) => hit[1] ?? "");
      rows.push({
        names,
        type: typeToken(cells[1] ?? ""),
        required: isRequired(cells[2] ?? "") === true,
        enums: leadingEnums(cells[3] ?? ""),
      });
    }
    found.push({ table: current, rows });
  }
  return found;
}

describe("doc column tables", () => {
  it("match packages/schema/tables/*.json, with F7 waivers for mixpanel", () => {
    const tables = {
      events: loadTable("events"),
      identity_edges: loadTable("identity_edges"),
    };
    const problems: string[] = [];
    const usedWaivers = new Set<string>();
    let catalogsSeen = 0;
    for (const rel of markdownFiles({ skipPoc: true })) {
      for (const catalog of catalogs(rel)) {
        catalogsSeen++;
        const schema = tables[catalog.table];
        const byName = new Map(schema.map((field) => [field.name, field]));
        const seen = new Set<string>();
        for (const row of catalog.rows) {
          if (row.names.length === 0) {
            problems.push(`${rel} ${catalog.table}: a catalog row has no column name`);
            continue;
          }
          for (const name of row.names) {
            seen.add(name);
            const field = byName.get(name);
            if (!field) {
              problems.push(`${rel} ${catalog.table}.${name}: not in the schema`);
              continue;
            }
            if (row.type !== field.type) {
              problems.push(
                `${rel} ${catalog.table}.${name}: type ${row.type} != schema ${field.type}`,
              );
            }
            if (row.required !== field.required) {
              problems.push(`${rel} ${catalog.table}.${name}: nullability differs from the schema`);
            }
            if (!field.enumValues) continue;
            const waiver = ENUM_WAIVERS.find(
              (item) => item.file === rel && item.table === catalog.table && item.column === name,
            );
            if (waiver) {
              usedWaivers.add(`${waiver.file}:${waiver.table}.${waiver.column}`);
              if (JSON.stringify(row.enums) !== JSON.stringify(waiver.documented)) {
                problems.push(
                  `${rel} ${catalog.table}.${name}: waiver expected ${waiver.documented.join("|")} but the doc says ${row.enums?.join("|")}`,
                );
              }
              if (JSON.stringify(field.enumValues) === JSON.stringify(waiver.documented)) {
                problems.push(
                  `${rel} ${catalog.table}.${name}: waiver is stale; the doc matches the schema`,
                );
              }
              continue;
            }
            if (JSON.stringify(row.enums) !== JSON.stringify([...field.enumValues])) {
              problems.push(
                `${rel} ${catalog.table}.${name}: allowed values ${row.enums?.join("|")} != schema ${field.enumValues.join("|")}`,
              );
            }
          }
        }
        for (const field of schema) {
          if (!seen.has(field.name)) {
            problems.push(`${rel} ${catalog.table}: missing column ${field.name}`);
          }
        }
      }
    }
    expect(catalogsSeen).toBeGreaterThanOrEqual(4);
    expect(problems).toEqual([]);
    expect([...usedWaivers].sort()).toEqual(
      ENUM_WAIVERS.map((waiver) => `${waiver.file}:${waiver.table}.${waiver.column}`).sort(),
    );
  });
});
