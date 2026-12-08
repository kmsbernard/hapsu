import { readFileSync } from "node:fs";
import path from "node:path";
import { TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  IMPORT_CHECK_TIME_FIELDS,
  IMPORT_COLUMN_WAIVERS,
  IMPORT_PARITY_JOIN_KEY,
  PARITY_FIELDS,
} from "../import/check-c.ts";
import { PURE_IMPORT_SPECS } from "../services/import-specs.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("import column coverage", () => {
  it("classifies every events column as parity, checkTimes, the join key, or a waiver", () => {
    const names = [
      ...TABLES.events.systemColumns.map((field) => field.name),
      ...TABLES.events.fields.map((field) => field.name),
    ];
    const seen = new Map<string, string>();
    const claim = (field: string, bucket: string): void => {
      const prev = seen.get(field);
      expect(prev, `${field} is in both ${prev} and ${bucket}`).toBeUndefined();
      seen.set(field, bucket);
    };

    for (const field of PARITY_FIELDS) claim(field, "parity");
    for (const field of IMPORT_CHECK_TIME_FIELDS) claim(field, "checkTimes");
    claim(IMPORT_PARITY_JOIN_KEY, "join");
    for (const waiver of IMPORT_COLUMN_WAIVERS) {
      expect(waiver.reason.trim().length).toBeGreaterThan(0);
      claim(waiver.field, `waiver: ${waiver.reason}`);
    }

    expect([...seen.keys()].sort()).toEqual([...names].sort());
  });

  it("uses the parity list and the join key, and checkTimes mentions every time field", () => {
    const checkC = readFileSync(path.join(repoRoot, "harness/import/check-c.ts"), "utf8");
    expect(checkC).toContain("for (const field of PARITY_FIELDS)");
    expect(checkC).toContain("e[IMPORT_PARITY_JOIN_KEY]");

    expect(PURE_IMPORT_SPECS.length).toBeGreaterThan(0);
    for (const spec of PURE_IMPORT_SPECS) {
      const source = spec.checkTimes.toString();
      for (const field of IMPORT_CHECK_TIME_FIELDS) {
        expect(source, `${spec.service} checkTimes omits ${field}`).toContain(field);
      }
    }
  });
});
