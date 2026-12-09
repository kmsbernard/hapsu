/**
 * G-12. Every found row in the committed issue snapshot has a registry entry.
 *
 * A Found row is a table row whose cells contain "Found" and a YYYY-MM-DD date, or a
 * bullet that records the finding as "(found ...". The date form is what the open-task
 * and open-decision tables use. The bullet form is the shared-anonymous-ID note, which
 * has no task id. These are not Found rows: a task note that only says "found in review"
 * (I11), the Mixpanel group-actor exposure, and the GdprWorkflow bounded-wait follow-up.
 * They are not marked Found. D14 parts (3) and (4) are the same Found row as the two
 * wrong recipes; a missing recipe has no result to pin.
 *
 * A `defect` entry points at `it.fails` of the correct behavior. An `undecided` entry
 * points at a plain `it` whose title is the entry id, and its issue must carry
 * status:undecided. When that mark is gone, the check asks for the entry to be reclassified.
 *
 * The functions take text so a test can pass an in-memory copy.
 *
 * A pin may carry an optional one-line `note`. The note is stored and checked for shape.
 * It does not change whether the pin matches its row or its test.
 */

export interface DefectRow {
  readonly id: string;
  readonly line: number;
  readonly kind: "table" | "bullet";
  /** A short excerpt, for the failure message. */
  readonly text: string;
  /** The row's cells contain the stance word Undecided. */
  readonly undecided: boolean;
}

export type PinKind = "defect" | "undecided";

export interface KnownDefectPin {
  readonly id: string;
  readonly kind: PinKind;
  readonly row: string;
  readonly description: string;
  readonly layer: string;
  readonly test: string;
  /** Optional one-line reminder. Absent on pins that have nothing extra to say. */
  readonly note?: string;
}

const FOUND_DATE = /Found \d{4}-\d{2}-\d{2}/;
const BULLET_FOUND = /\(found\b/i;
const UNDECIDED = /\bUndecided\b/;
const FAILING_TEST = /it\.fails\s*\(\s*(['"])([^'"]+)\1/g;
/** A plain `it("title")`, not `it.fails` or `it.skip`. */
const PLAIN_TEST = /(?:^|[^.\w])it\s*\(\s*(['"])([^'"]+)\1/g;

export function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];
    if (ch === "\\" && next === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch ?? "";
  }
  cells.push(current.trim());
  return cells;
}

function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function plain(cell: string): string {
  return cell.replace(/[`*]/g, "").trim();
}

function excerpt(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 140 ? `${one.slice(0, 137)}...` : one;
}

/** Row id from the table's first column. Decision numbers are namespaced so "16" is not a task. */
export function defectRowId(header: readonly string[], cells: readonly string[]): string {
  const key = plain(header[0] ?? "");
  const value = plain(cells[0] ?? "");
  if (key === "#") return `decision:${value}`;
  if (key === "ID") return value;
  return `${slug(key) || "row"}:${value}`;
}

export function parseDefectRows(markdown: string): DefectRow[] {
  const rows: DefectRow[] = [];
  const lines = markdown.split("\n");
  let fence = false;
  let header: string[] | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      header = null;
      continue;
    }
    if (fence) continue;
    if (!line.trim().startsWith("|")) {
      header = null;
      const bullet = /^\s*-\s+(.*)$/.exec(line);
      if (bullet?.[1] && BULLET_FOUND.test(bullet[1])) {
        const bold = /\*\*([^*]+)\*\*/.exec(bullet[1]);
        const title = bold?.[1]?.trim() || excerpt(bullet[1]);
        rows.push({
          id: slug(title),
          line: index + 1,
          kind: "bullet",
          text: excerpt(title),
          undecided: UNDECIDED.test(bullet[1]),
        });
      }
      continue;
    }
    const cells = splitTableRow(line);
    if (header === null) {
      header = cells;
      continue;
    }
    if (isSeparator(cells)) continue;
    if (!FOUND_DATE.test(cells.join(" "))) continue;
    rows.push({
      id: defectRowId(header, cells),
      line: index + 1,
      kind: "table",
      text: excerpt(cells.find((cell) => FOUND_DATE.test(cell)) ?? cells.join(" ")),
      undecided: cells.some((cell) => UNDECIDED.test(cell)),
    });
  }
  return rows;
}

/** Titles of it.fails tests in a source file. The title is the pin id. */
export function failingTestNames(source: string): string[] {
  return [...source.matchAll(FAILING_TEST)]
    .map((match) => match[2] ?? "")
    .filter((name) => name.length > 0);
}

/** Titles of plain it tests. it.fails and it.skip are not included. */
export function plainTestNames(source: string): string[] {
  return [...source.matchAll(PLAIN_TEST)]
    .map((match) => match[2] ?? "")
    .filter((name) => name.length > 0);
}

function oneLine(value: string): boolean {
  return value.trim().length > 0 && !value.includes("\n") && value.trim() === value;
}

function testPathOk(test: string): boolean {
  return test.length > 0 && !test.startsWith("/") && !test.split("/").includes("..");
}

export function parsePins(body: unknown): { pins: KnownDefectPin[]; problems: string[] } {
  const problems: string[] = [];
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { pins: [], problems: ["known-defect registry must be an object"] };
  }
  const value = (body as { pins?: unknown }).pins;
  if (!Array.isArray(value)) return { pins: [], problems: ["pins must be an array"] };
  const pins: KnownDefectPin[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      problems.push("pin entry must be an object");
      continue;
    }
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    if (record.kind !== "defect" && record.kind !== "undecided") {
      problems.push(`pin ${id || "(missing id)"} kind must be "defect" or "undecided"`);
      continue;
    }
    let note: string | undefined;
    if (record.note !== undefined) {
      if (typeof record.note !== "string" || !oneLine(record.note)) {
        problems.push(`pin ${id || "(missing id)"} note must be one non-empty line when present`);
      } else {
        note = record.note;
      }
    }
    const pin: KnownDefectPin = {
      id,
      kind: record.kind,
      row: typeof record.row === "string" ? record.row : "",
      description: typeof record.description === "string" ? record.description : "",
      layer: typeof record.layer === "string" ? record.layer : "",
      test: typeof record.test === "string" ? record.test : "",
      ...(note !== undefined ? { note } : {}),
    };
    if (!pin.id) problems.push("pin is missing id");
    pins.push(pin);
  }
  return { pins, problems };
}

/**
 * Problems in the mapping. `tests` is the source of each pin's test file, keyed by the
 * path in the pin. A missing key means the file does not exist.
 */
export function defectPinProblems(
  markdown: string | readonly DefectRow[],
  pins: readonly KnownDefectPin[],
  tests: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  const rows = typeof markdown === "string" ? parseDefectRows(markdown) : markdown;
  const seenRows = new Set<string>();
  const rowById = new Map<string, DefectRow>();
  for (const row of rows) {
    if (seenRows.has(row.id)) problems.push(`duplicate defect row ${row.id} (line ${row.line})`);
    seenRows.add(row.id);
    if (!rowById.has(row.id)) rowById.set(row.id, row);
  }
  const seenPins = new Set<string>();
  const covered = new Set<string>();
  for (const pin of pins) {
    if (seenPins.has(pin.id)) problems.push(`duplicate pin id ${pin.id}`);
    seenPins.add(pin.id);
    if (!oneLine(pin.description))
      problems.push(`pin ${pin.id || "(missing id)"} description must be one non-empty line`);
    if (!oneLine(pin.layer))
      problems.push(`pin ${pin.id || "(missing id)"} layer must be one non-empty line`);
    if (!pin.row) {
      problems.push(`pin ${pin.id || "(missing id)"} names no row`);
    } else if (!seenRows.has(pin.row)) {
      problems.push(`pin ${pin.id} names row ${pin.row}, which is not a defect row`);
    } else {
      covered.add(pin.row);
      if (pin.kind === "undecided" && !rowById.get(pin.row)?.undecided) {
        problems.push(
          `pin ${pin.id} is undecided, but row ${pin.row} is not marked Undecided; reclassify the pin`,
        );
      }
    }
    if (!testPathOk(pin.test)) {
      problems.push(`pin ${pin.id} test path must stay inside the repo`);
      continue;
    }
    const source = tests.get(pin.test);
    if (source === undefined) {
      problems.push(`pin ${pin.id} test ${pin.test} does not exist`);
      continue;
    }
    if (pin.kind === "undecided") {
      if (!plainTestNames(source).includes(pin.id)) {
        problems.push(`pin ${pin.id} test ${pin.test} has no plain it("${pin.id}")`);
      }
    } else if (!failingTestNames(source).includes(pin.id)) {
      problems.push(`pin ${pin.id} test ${pin.test} has no it.fails("${pin.id}")`);
    }
  }
  for (const row of rows) {
    if (!covered.has(row.id)) {
      problems.push(`defect row ${row.id} (line ${row.line}) has no pin: ${row.text}`);
    }
  }
  return problems;
}
