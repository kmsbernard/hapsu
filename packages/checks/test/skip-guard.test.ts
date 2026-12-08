/**
 * A3. Vitest status `skipped` fails unless skip-allowlist.json names the test with a reason
 * and expires_when. The synthetic it.skip is a real Vitest JSON report, then the CLI.
 * Proof is this test, not a throwaway CI commit.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadPackages, packagesWithVitestTest, vitestReportFilename } from "../src/ci-coverage.ts";
import {
  evaluateSkips,
  type GuardInput,
  type GuardProblem,
  parseSkipAllowlist,
  skippedLogLines,
  testsFromReport,
} from "../src/skip-guard.ts";
import { repoRoot } from "./repo.ts";

const require = createRequire(import.meta.url);
const FILE = "/repo/packages/cli/test/import-posthog.test.ts";
const REL = "packages/cli/test/import-posthog.test.ts";
const SUITE = "X3 TS stager -> X2 Python import_load PyIceberg parity";

function report(
  tests: readonly { readonly fullName: string; readonly status: string; readonly title?: string }[],
): unknown {
  return {
    testResults: [
      {
        name: FILE,
        assertionResults: tests.map((test) => ({
          ancestorTitles: [],
          fullName: test.fullName,
          status: test.status,
          title: test.title ?? test.fullName,
        })),
      },
    ],
  };
}

function guard(
  partial: Partial<GuardInput> & Pick<GuardInput, "reports" | "allowlist">,
): GuardProblem[] {
  return evaluateSkips({
    expectedReports: partial.expectedReports ?? ["report.json"],
    presentReports: partial.presentReports ?? ["report.json"],
    ...partial,
  });
}

function kinds(problems: readonly GuardProblem[]): string[] {
  return problems.map((problem) => problem.kind);
}

describe("vitest skip guard", () => {
  it("flags a skipped test and ignores passed, todo, and pending", () => {
    const problems = guard({
      reports: [
        {
          name: "report.json",
          body: report([
            { fullName: "kept", status: "passed" },
            { fullName: "later", status: "todo" },
            { fullName: "focused", status: "pending" },
            { fullName: "not yet", status: "skipped" },
          ]),
        },
      ],
      allowlist: { entries: [], invalid: [] },
    });
    expect(problems).toEqual([{ kind: "unallowlisted", detail: `${FILE} :: not yet` }]);
  });

  it("allowlists a suite title and still fails a sibling skip", () => {
    const problems = guard({
      reports: [
        {
          name: "report.json",
          body: report([
            { fullName: `${SUITE} loads chunks`, status: "skipped" },
            { fullName: "other skipped", status: "skipped" },
          ]),
        },
      ],
      allowlist: {
        entries: [
          {
            file: REL,
            name: SUITE,
            reason: "PyIceberg is not installed in this job",
            expires_when: "when uv sync runs before pnpm test",
          },
        ],
        invalid: [],
      },
    });
    expect(problems).toEqual([{ kind: "unallowlisted", detail: `${FILE} :: other skipped` }]);
  });

  it("treats an unused allowlist entry as stale", () => {
    const problems = guard({
      reports: [{ name: "report.json", body: report([{ fullName: "kept", status: "passed" }]) }],
      allowlist: {
        entries: [
          {
            file: REL,
            name: SUITE,
            reason: "was skipped",
            expires_when: "when the suite started running",
          },
        ],
        invalid: [],
      },
    });
    expect(kinds(problems)).toEqual(["stale"]);
  });

  it("rejects an entry without expires_when and still reports the skip", () => {
    const parsed = parseSkipAllowlist({
      entries: [{ file: REL, name: "not yet", reason: "because", expires_when: " " }],
    });
    const problems = guard({
      reports: [
        { name: "report.json", body: report([{ fullName: "not yet", status: "skipped" }]) },
      ],
      allowlist: parsed,
    });
    expect(kinds(problems)).toEqual(["invalid", "unallowlisted"]);
    expect(problems[0]?.detail).toContain("expires_when");
  });

  it.each([
    ["python-parity: SKIPPED, neither uv nor python3 could run gdpr_queue.py", 1],
    ["Tests  1 skipped", 0],
    ["", 0],
  ])("counts skipped-check warnings (%i)", (log, count) => {
    expect(skippedLogLines(log)).toHaveLength(count);
  });

  it.each([
    [{ HARNESS_SKIP_GOLDEN: "1" }, ["HARNESS_SKIP_GOLDEN"]],
    [{ HARNESS_FILTER_PROTOCOL: "segment" }, ["HARNESS_FILTER_PROTOCOL"]],
    [{ QUALITY_PERSONS: "secret-value" }, ["QUALITY_PERSONS"]],
    [{ QUALITY_OUT_DIR: "/tmp/out", HAPSU_NO_STORED_AUTH: "1" }, ["QUALITY_OUT_DIR"]],
    [{ HAPSU_NO_STORED_AUTH: "1" }, []],
  ])("env %j reports %j", (env, keys) => {
    const problems = guard({
      reports: [],
      expectedReports: [],
      presentReports: [],
      allowlist: { entries: [], invalid: [] },
      env,
    });
    expect(
      problems.filter((problem) => problem.kind === "env").map((problem) => problem.detail),
    ).toEqual(keys);
    expect(JSON.stringify(problems)).not.toContain("secret-value");
  });

  it("fails when a vitest package did not write its report", () => {
    const problems = guard({
      reports: [],
      expectedReports: ["hapsu-core.json"],
      presentReports: [],
      allowlist: { entries: [], invalid: [] },
    });
    expect(problems).toEqual([{ kind: "missing-report", detail: "hapsu-core.json" }]);
  });

  it("points every vitest package at the report file the guard reads", () => {
    const packages = packagesWithVitestTest(loadPackages(repoRoot));
    expect(packages.length).toBeGreaterThan(0);
    for (const pkg of packages) {
      const config = readFileSync(path.join(repoRoot, pkg.dir, "vitest.config.ts"), "utf8");
      expect(config, pkg.packageJson).toContain("HAPSU_VITEST_REPORT_DIR");
      expect(config, pkg.packageJson).toContain(vitestReportFilename(pkg.name));
    }
  });

  it("fails the CLI on a real it.skip JSON report", () => {
    const dir = mkdtempSync(path.join(repoRoot, "packages/checks/.skip-guard-fixture-"));
    try {
      const fixture = path.join(dir, "skip-fixture.ts");
      const config = path.join(dir, "vitest.config.ts");
      const reportPath = path.join(dir, "report.json");
      const allowPath = path.join(dir, "allow.json");
      const logPath = path.join(dir, "test.log");
      writeFileSync(
        fixture,
        [
          'import { describe, it } from "vitest";',
          'describe.skipIf(true)("synthetic suite", () => {',
          '  it("inside skipIf", () => {});',
          "});",
          'it.skip("synthetic skip", () => {});',
          'it.todo("synthetic todo");',
          'it("synthetic pass", () => {});',
          "",
        ].join("\n"),
      );
      writeFileSync(
        config,
        [
          'import { defineConfig } from "vitest/config";',
          "export default defineConfig({",
          "  test: {",
          '    include: ["skip-fixture.ts"],',
          '    reporters: ["json"],',
          `    outputFile: ${JSON.stringify(reportPath)},`,
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      writeFileSync(allowPath, '{ "entries": [] }\n');
      writeFileSync(logPath, "python-parity ran\n");
      const vitestPkg = path.dirname(require.resolve("vitest/package.json"));
      const env = { ...process.env };
      delete env.HAPSU_VITEST_REPORT_DIR;
      const vitest = spawnSync(
        process.execPath,
        [path.join(vitestPkg, "vitest.mjs"), "run", "--config", config, "--root", dir, fixture],
        { cwd: dir, env, encoding: "utf8" },
      );
      expect(vitest.status, `${vitest.stdout}\n${vitest.stderr}`).toBe(0);
      const body = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
      const tests = testsFromReport(body);
      expect(tests.find((test) => test.title === "synthetic skip")?.status).toBe("skipped");
      expect(tests.find((test) => test.title === "inside skipIf")?.status).toBe("skipped");
      expect(tests.find((test) => test.title === "synthetic todo")?.status).toBe("todo");
      expect(tests.find((test) => test.title === "synthetic pass")?.status).toBe("passed");
      const problems = evaluateSkips({
        reports: [{ name: "report.json", body }],
        expectedReports: ["report.json"],
        presentReports: ["report.json"],
        allowlist: { entries: [], invalid: [] },
      });
      expect(problems.map((problem) => problem.detail).join("\n")).toContain("synthetic skip");
      expect(kinds(problems)).toEqual(["unallowlisted", "unallowlisted"]);

      const cli = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          path.join(repoRoot, "packages/checks/src/skip-guard.ts"),
          "--reports",
          dir,
          "--log",
          logPath,
          "--allowlist",
          allowPath,
          "--expect",
          "report.json",
        ],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      expect(cli.status, `${cli.stdout}\n${cli.stderr}`).toBe(1);
      expect(cli.stderr).toContain("unallowlisted");
      expect(cli.stderr).toContain("synthetic skip");
      expect(cli.stderr).toContain("inside skipIf");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
