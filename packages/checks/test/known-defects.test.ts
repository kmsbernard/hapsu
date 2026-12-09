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
    expect(registry.pins.length).toBeGreaterThan(0);
    expect(defectPinTestProblems(registry.pins, sourcesOf(registry.pins))).toEqual([]);
  });
});

describe("known-defect pin mutations", () => {
  const pins = registry.pins;
  const tests = sourcesOf(pins);

  it("fails when a pin's test file or it.fails title is missing", () => {
    const first = pins[0];
    if (!first) throw new Error("registry is empty");
    const missing: KnownDefectPin = { ...first, id: "missing-file", test: "no/such.test.ts" };
    const renamed: KnownDefectPin = { ...first, id: "renamed-pin" };
    const problems = defectPinTestProblems([...pins, missing, renamed], tests);
    expect(
      problems.some(
        (problem) => problem.includes("no/such.test.ts") && problem.includes("does not exist"),
      ),
    ).toBe(true);
    expect(problems.some((problem) => problem.includes('it.fails("renamed-pin")'))).toBe(true);
  });

  it("fails when an undecided entry points at it.fails", () => {
    const pin = pins.find((item) => item.kind === "undecided");
    if (!pin) throw new Error("undecided entry missing");
    const replaced = new Map(tests);
    replaced.set(pin.test, `it.fails(${JSON.stringify(pin.id)}, () => {});\n`);
    const problems = defectPinTestProblems(pins, replaced);
    expect(problems.some((problem) => problem.includes(`plain it("${pin.id}")`))).toBe(true);
  });

  it("fails when a defect entry points at a plain it", () => {
    const pin = pins.find((item) => item.id === "m10-quarantine-not-visible");
    if (!pin) throw new Error("m10 entry missing");
    const replaced = new Map(tests);
    replaced.set(pin.test, `it(${JSON.stringify(pin.id)}, () => {});\n`);
    const problems = defectPinTestProblems(pins, replaced);
    expect(problems.some((problem) => problem.includes(`it.fails("${pin.id}")`))).toBe(true);
  });

  it("keeps an optional note without changing the pin mapping", () => {
    const pin = registry.pins.find((item) => item.id === "gdpr-carried-anon-relink");
    expect(pin?.note).toBe(
      "fixing this also requires updating pytest test_carried_resolution_survives_deleted_edges_but_not_new_links",
    );
    const without = registry.pins.map((item) => {
      if (item.id !== "gdpr-carried-anon-relink") return item;
      const { note: _note, ...rest } = item;
      return rest;
    });
    expect(defectPinTestProblems(without, tests)).toEqual([]);
    const parsed = parsePins({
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
      parsed.problems.some((problem) => problem.includes("note must be one non-empty line")),
    ).toBe(true);
    expect(parsed.pins[0]?.note).toBeUndefined();
  });

  it("rejects a registry entry with no kind or invalid issue number", () => {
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
