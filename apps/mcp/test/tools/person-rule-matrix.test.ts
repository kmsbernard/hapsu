// #252 review F5: the counting and timeline rule (`personRowsSql`), evaluated row by row over
// the same matrix as the GDPR erase predicate (apps/jobs/container/tests/test_person_rule_matrix.py).
// The generated SQL is parsed and evaluated with SQL three-valued logic, so this tests what the
// tools send, not a restatement of it. The expected values for a NULL or unexpected
// distinct_id_kind differ from the erase predicate BY DESIGN (spec 6.4, PM decision): counting keeps
// person kinds only, erasure erases such a row because under-deletion is the worse error.
import { SHARED_DISTINCT_IDS } from "@hapsu/core";
import { TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import matrixFile from "../../../jobs/container/tests/person_rule_matrix.json";
import { type Expr, parse } from "../../src/sql/parser.ts";
import { PERSON_KINDS, personRowsSql } from "../../src/tools/common.ts";

interface MatrixRow {
  readonly distinct_id: string;
  readonly distinct_id_kind: string | null;
  readonly erase: boolean;
  readonly count: boolean;
  readonly note: string;
}

const MATRIX = (matrixFile as { rows: MatrixRow[] }).rows;

type Value = string | null;
type Truth = boolean | null;

function value(e: Expr, row: MatrixRow): Value {
  if (e.kind === "paren") return value(e.expr, row);
  if (e.kind === "string") return e.value;
  if (e.kind === "null") return null;
  if (e.kind === "column") {
    const name = e.parts[e.parts.length - 1];
    if (name === "distinct_id") return row.distinct_id;
    if (name === "distinct_id_kind") return row.distinct_id_kind;
  }
  throw new Error(`unsupported value ${e.kind}`);
}

function truth(e: Expr, row: MatrixRow): Truth {
  if (e.kind === "paren") return truth(e.expr, row);
  if (e.kind === "binary" && e.op === "and") {
    const l = truth(e.left, row);
    const r = truth(e.right, row);
    if (l === false || r === false) return false;
    return l === null || r === null ? null : true;
  }
  if (e.kind === "unary" && e.op === "not") {
    const t = truth(e.expr, row);
    return t === null ? null : !t;
  }
  if (e.kind === "in_list") {
    const v = value(e.expr, row);
    if (v === null) return null;
    const list = e.list.map((x) => value(x, row));
    if (list.includes(v)) return true;
    return list.includes(null) ? null : false;
  }
  throw new Error(`unsupported predicate ${e.kind}`);
}

const where = (() => {
  const q = parse(`SELECT 1 FROM hapsu.events WHERE ${personRowsSql()}`);
  if (q.body.kind !== "select" || !q.body.where) throw new Error("no WHERE");
  return q.body.where;
})();
const keeps = (row: MatrixRow) => truth(where, row) === true; // WHERE keeps only TRUE

describe("person-row rule matrix (#252 review F5): counting and timeline", () => {
  it("covers every schema kind, NULL, an unexpected kind and every shared ID", () => {
    const field = TABLES.events.fields.find((f) => f.name === "distinct_id_kind") as {
      readonly enum: readonly string[];
    };
    const kinds = new Set(MATRIX.map((r) => r.distinct_id_kind));
    for (const k of field.enum) expect(kinds.has(k), k).toBe(true);
    expect(kinds.has(null)).toBe(true);
    expect([...kinds].some((k) => k !== null && !field.enum.includes(k))).toBe(true);
    expect(
      new Set(MATRIX.filter((r) => r.distinct_id.startsWith("$")).map((r) => r.distinct_id)),
    ).toEqual(new Set(SHARED_DISTINCT_IDS));
    expect(MATRIX.filter((r) => r.count).map((r) => r.distinct_id_kind)).toEqual([...PERSON_KINDS]);
  });

  it("differs from the erase predicate only on NULL and unexpected kinds, by design", () => {
    const differ = MATRIX.filter((r) => r.erase !== r.count);
    expect(differ.length).toBeGreaterThan(0);
    for (const r of differ) {
      expect(
        r.distinct_id_kind === null ||
          !["user", "anonymous", "unknown", "group", "shared"].includes(r.distinct_id_kind),
      ).toBe(true);
      expect(r.erase && !r.count).toBe(true);
    }
  });

  it.each(MATRIX.map((r) => [`${r.distinct_id}|${r.distinct_id_kind}`, r] as const))(
    "%s",
    (_name, row) => {
      expect(keeps(row), row.note).toBe(row.count);
    },
  );
});
