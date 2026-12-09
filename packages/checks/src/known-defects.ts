/**
 * G-12. Known-defect and undecided-decision pin registry.
 *
 * Each pin in packages/checks/known-defects.json references a live GitHub issue number:
 * - `defect` pins point at `it.fails("<id>")` asserting the desired fixed behavior.
 *   When the bug is fixed, Vitest fails with XPASS until the pin is removed and converted
 *   into a normal passing test.
 * - `undecided` pins point at a plain `it("<id>")` documenting current behavior while the
 *   decision issue remains open under `kind:decision` + `state:needs-human`.
 *
 * Offline `pnpm test` validates registry shape, test file existence, and test names.
 * Live CI (`packages/checks/src/issue-audit.ts`) validates that every pinned issue is
 * still open, that every open `kind:defect` issue has a pin, and that `undecided` pins
 * match open `kind:decision` + `state:needs-human` issues.
 */

export type PinKind = "defect" | "undecided";

export interface KnownDefectPin {
  readonly id: string;
  readonly kind: PinKind;
  readonly issue: number;
  readonly description: string;
  readonly layer: string;
  readonly test: string;
  /** Optional one-line reminder. Absent on pins that have nothing extra to say. */
  readonly note?: string;
}

const FAILING_TEST = /it\.fails\s*\(\s*(['"])([^'"]+)\1/g;
/** A plain `it("title")`, not `it.fails` or `it.skip`. */
const PLAIN_TEST = /(?:^|[^.\w])it\s*\(\s*(['"])([^'"]+)\1/g;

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

function isIssueNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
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
    if (!isIssueNumber(record.issue)) {
      problems.push(`pin ${id || "(missing id)"} must name a positive GitHub issue number`);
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
      issue: record.issue,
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
 * Offline validation of the pin registry against test source files.
 * `tests` maps repo-relative test path -> file source. Missing key means file does not exist.
 */
export function defectPinTestProblems(
  pins: readonly KnownDefectPin[],
  tests: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  const seenPins = new Set<string>();
  for (const pin of pins) {
    if (seenPins.has(pin.id)) problems.push(`duplicate pin id ${pin.id}`);
    seenPins.add(pin.id);
    if (!oneLine(pin.description)) {
      problems.push(`pin ${pin.id || "(missing id)"} description must be one non-empty line`);
    }
    if (!oneLine(pin.layer)) {
      problems.push(`pin ${pin.id || "(missing id)"} layer must be one non-empty line`);
    }
    if (!isIssueNumber(pin.issue)) {
      problems.push(`pin ${pin.id || "(missing id)"} must name a positive GitHub issue number`);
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
  return problems;
}
