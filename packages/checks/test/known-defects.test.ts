import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  defectPinTestProblems,
  failingTestNames,
  type KnownDefectPin,
  parsePins,
  plainTestNames,
} from "../src/known-defects.ts";
import { repoRoot } from "./repo.ts";

function read(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

const registry = parsePins(JSON.parse(read("packages/checks/known-defects.json")));

function sourcesOf(pins: readonly KnownDefectPin[]): Map<string, string> {
  const tests = new Map<string, string>();
  for (const pin of pins) {
    if (tests.has(pin.test)) continue;
    tests.set(pin.test, read(pin.test));
  }
  return tests;
}

describe("known-defect registry (offline)", () => {
  it("parses every pin and confirms its test file and test name exist", () => {
    expect(registry.problems).toEqual([]);
    expect(defectPinTestProblems(registry.pins, sourcesOf(registry.pins))).toEqual([]);
  });
});

describe("known-defect pin mutations (synthetic fixtures)", () => {
  const syntheticPins: readonly KnownDefectPin[] = [
    {
      id: "sample-defect-pin",
      kind: "defect",
      issue: 101,
      description: "sample defect description",
      layer: "sample layer",
      test: "tests/sample-defect.test.ts",
      note: "sample one-line reminder",
    },
    {
      id: "sample-undecided-pin",
      kind: "undecided",
      issue: 102,
      description: "sample undecided description",
      layer: "sample layer",
      test: "tests/sample-undecided.test.ts",
    },
  ];
  const syntheticTests = new Map<string, string>([
    ["tests/sample-defect.test.ts", 'it.fails("sample-defect-pin", () => {});\n'],
    ["tests/sample-undecided.test.ts", 'it("sample-undecided-pin", () => {});\n'],
  ]);

  it("accepts clean synthetic pins with or without an optional note", () => {
    expect(defectPinTestProblems(syntheticPins, syntheticTests)).toEqual([]);
    const withoutNote = syntheticPins.map(({ note: _note, ...rest }) => rest);
    expect(defectPinTestProblems(withoutNote, syntheticTests)).toEqual([]);
  });

  it("fails when a pin's test file or it.fails title is missing", () => {
    const first = syntheticPins[0];
    if (!first) throw new Error("missing synthetic pin");
    const missing: KnownDefectPin = {
      ...first,
      id: "missing-file",
      test: "no/such.test.ts",
    };
    const renamed: KnownDefectPin = { ...first, id: "renamed-pin" };
    const problems = defectPinTestProblems([...syntheticPins, missing, renamed], syntheticTests);
    expect(
      problems.some(
        (problem) => problem.includes("no/such.test.ts") && problem.includes("does not exist"),
      ),
    ).toBe(true);
    expect(problems.some((problem) => problem.includes('it.fails("renamed-pin")'))).toBe(true);
  });

  it("fails when an undecided entry points at it.fails", () => {
    const replaced = new Map(syntheticTests);
    replaced.set("tests/sample-undecided.test.ts", 'it.fails("sample-undecided-pin", () => {});\n');
    const problems = defectPinTestProblems(syntheticPins, replaced);
    expect(problems.some((problem) => problem.includes('plain it("sample-undecided-pin")'))).toBe(
      true,
    );
  });

  it("fails when a defect entry points at a plain it", () => {
    const replaced = new Map(syntheticTests);
    replaced.set("tests/sample-defect.test.ts", 'it("sample-defect-pin", () => {});\n');
    const problems = defectPinTestProblems(syntheticPins, replaced);
    expect(problems.some((problem) => problem.includes('it.fails("sample-defect-pin")'))).toBe(
      true,
    );
  });

  it("rejects malformed notes, missing kind, or invalid issue number", () => {
    const badNote = parsePins({
      pins: [
        {
          id: "x",
          kind: "defect",
          issue: 65,
          description: "d",
          layer: "l",
          test: "t.ts",
          note: 1,
        },
      ],
    });
    expect(
      badNote.problems.some((problem) => problem.includes("note must be one non-empty line")),
    ).toBe(true);

    const noKind = parsePins({
      pins: [{ id: "x", issue: 65, description: "d", layer: "l", test: "t.ts" }],
    });
    expect(noKind.problems.some((problem) => problem.includes("kind"))).toBe(true);
    expect(noKind.pins).toEqual([]);

    const badIssue = parsePins({
      pins: [{ id: "x", kind: "defect", issue: "M10", description: "d", layer: "l", test: "t.ts" }],
    });
    expect(badIssue.problems.some((problem) => problem.includes("GitHub issue number"))).toBe(true);
    expect(badIssue.pins).toEqual([]);
  });
});

describe("it.fails titles", () => {
  it("reads only the it.fails title", () => {
    const source = `
      it("plain", () => {});
      it.fails("pin-a", () => {});
      it.skip("skipped", () => {});
      it.fails('pin-b', () => {});
    `;
    expect(failingTestNames(source)).toEqual(["pin-a", "pin-b"]);
    expect(plainTestNames(source)).toEqual(["plain"]);
  });
});

function runFlip(body: string): { status: number; output: string } {
  const dir = mkdtempSync(path.join(repoRoot, "packages/checks/.pin-flip-"));
  try {
    writeFileSync(path.join(dir, "flip.test.ts"), body);
    writeFileSync(
      path.join(dir, "vitest.config.ts"),
      [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        '  test: { include: ["flip.test.ts"], watch: false, fileParallelism: false },',
        "});",
        "",
      ].join("\n"),
    );
    const bin = path.join(repoRoot, "packages/checks/node_modules/vitest/vitest.mjs");
    const result = spawnSync(process.execPath, [bin, "run", "--config", "vitest.config.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    return { status: result.status ?? 1, output: `${result.stdout}\n${result.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const STILL_BROKEN = `
import { expect, it } from "vitest";
it.fails("pin", () => {
  expect(1).toBe(2);
});
`;

const BUG_FIXED = `
import { expect, it } from "vitest";
it.fails("pin", () => {
  expect(1).toBe(1);
});
`;

const PIN_REMOVED = `
import { expect, it } from "vitest";
it("pin", () => {
  expect(1).toBe(1);
});
`;

describe("it.fails flip", () => {
  it("stays green while the bug remains, goes red when the assertion passes, and is green again once the pin is removed", () => {
    const broken = runFlip(STILL_BROKEN);
    expect(broken.status, broken.output).toBe(0);

    const fixed = runFlip(BUG_FIXED);
    expect(fixed.status, fixed.output).not.toBe(0);
    expect(fixed.output).toContain("Expect test to fail");

    const removed = runFlip(PIN_REMOVED);
    expect(removed.status, removed.output).toBe(0);
  }, 120_000);
});
