/**
 * A2. Every `test` script and every test_*.py / *_test.py must be run from ci.yml or named in
 * packages/checks/ci-allowlist.json with a reason and expires_when.
 *
 * expires_when is a condition, not a date: a covered target that is still listed is stale.
 * Coverage rules are the rows below. The repo row checks the real workflow.
 */

import { describe, expect, it } from "vitest";
import {
  type AllowFile,
  type AllowScript,
  type CoverageProblem,
  evaluateCoverage,
  loadCoverageInput,
  type PackageInfo,
  parseCiAllowlist,
} from "../src/ci-coverage.ts";
import { repoRoot } from "./repo.ts";

const REASON = "not executed by the current CI steps";
const EXPIRES = "when a ci.yml step runs it";

const INGEST: PackageInfo = {
  packageJson: "apps/ingest/package.json",
  dir: "apps/ingest",
  name: "@hapsu/ingest",
  workspace: true,
  scripts: { test: "vitest run" },
};

const JOBS: PackageInfo = {
  packageJson: "apps/jobs/package.json",
  dir: "apps/jobs",
  name: "@hapsu/jobs",
  workspace: true,
  scripts: {
    test: "vitest run",
    "test:container": "uv run --project container --frozen pytest container/tests",
  },
};

const RECORDER: PackageInfo = {
  packageJson: "harness/recorders/web/package.json",
  dir: "harness/recorders/web",
  name: "web-recorder",
  workspace: false,
  scripts: { test: "vitest run" },
};

const GDPR = "apps/jobs/container/tests/test_gdpr.py";
const EXTRA = "apps/jobs/container/tests-extra/test_a.py";
const EXAMPLE = "harness/tools/example/test_example.py";
const PROVISION = "harness/tools/provision/test_provision.py";

function root(script: string): PackageInfo {
  return {
    packageJson: "package.json",
    dir: "",
    name: "hapsu-monorepo",
    workspace: false,
    scripts: { test: script },
  };
}

function scriptEntry(packageJson: string): AllowScript {
  return { package: packageJson, reason: REASON, expires_when: EXPIRES };
}

function fileEntry(file: string): AllowFile {
  return { path: file, reason: REASON, expires_when: EXPIRES };
}

interface Row {
  readonly name: string;
  readonly packages: readonly PackageInfo[];
  readonly python?: readonly string[];
  readonly steps: readonly { readonly run: string }[];
  readonly scripts?: readonly AllowScript[];
  readonly files?: readonly AllowFile[];
  readonly raw?: unknown;
  readonly want: readonly string[];
}

const ROWS: readonly Row[] = [
  {
    name: "recursive pnpm test covers workspace scripts only",
    packages: [root("pnpm -r test"), INGEST, RECORDER],
    steps: [{ run: "pnpm test" }],
    want: ["uncovered-script:harness/recorders/web/package.json"],
  },
  {
    name: "a non-recursive root script does not cover workspace packages",
    packages: [root("vitest run"), INGEST],
    steps: [{ run: "pnpm test" }],
    want: ["uncovered-script:apps/ingest/package.json"],
  },
  {
    name: "pnpm --filter covers that package and not its neighbor",
    packages: [JOBS, INGEST],
    steps: [{ run: "pnpm --filter @hapsu/jobs test" }],
    want: ["uncovered-script:apps/ingest/package.json"],
  },
  {
    name: "pnpm --filter ./apps/jobs run test covers the package directory",
    packages: [JOBS],
    steps: [{ run: "pnpm --filter ./apps/jobs run test" }],
    want: [],
  },
  {
    name: "a filter invocation is not the root recursive test",
    packages: [root("pnpm -r test"), INGEST, JOBS],
    steps: [{ run: "pnpm --filter @hapsu/jobs test" }],
    want: ["uncovered-script:apps/ingest/package.json", "uncovered-script:package.json"],
  },
  {
    name: "pnpm run test and pnpm --recursive test cover workspace scripts",
    packages: [root("pnpm --recursive test"), INGEST],
    steps: [{ run: "pnpm run test" }],
    want: [],
  },
  {
    name: "a piped pnpm test still counts",
    packages: [root("pnpm -r test"), INGEST],
    steps: [{ run: "set -o pipefail\npnpm test 2>&1 | tee log" }],
    want: [],
  },
  {
    name: "a python path in the step covers that file only",
    packages: [],
    python: [EXAMPLE, PROVISION],
    steps: [{ run: "uv run --script harness/tools/example/test_example.py" }],
    want: [`uncovered-file:${PROVISION}`],
  },
  {
    name: "the provision pytest path covers test_provision.py",
    packages: [],
    python: [PROVISION],
    steps: [
      {
        run: "uv run --project apps/jobs/container --frozen pytest -q -p no:cacheprovider harness/tools/provision/test_provision.py",
      },
    ],
    want: [],
  },
  {
    name: "a package script directory covers child tests and not a sibling prefix",
    packages: [JOBS],
    python: [GDPR, EXTRA],
    steps: [{ run: "pnpm --filter @hapsu/jobs test:container" }],
    want: [`uncovered-file:${EXTRA}`, "uncovered-script:apps/jobs/package.json"],
  },
  {
    name: "recursion plus test:container leaves only the sibling uncovered",
    packages: [root("pnpm -r test"), JOBS],
    python: [GDPR, EXTRA],
    steps: [{ run: "pnpm test" }, { run: "pnpm --filter @hapsu/jobs test:container" }],
    want: [`uncovered-file:${EXTRA}`],
  },
  {
    name: "an allowlist entry with reason and expires_when covers a script and a file",
    packages: [RECORDER],
    python: [PROVISION],
    steps: [],
    scripts: [scriptEntry(RECORDER.packageJson)],
    files: [fileEntry(PROVISION)],
    want: [],
  },
  {
    name: "a missing expires_when does not cover the script",
    packages: [RECORDER],
    steps: [],
    raw: {
      scripts: [{ package: RECORDER.packageJson, reason: REASON, expires_when: "  " }],
      files: [],
    },
    want: ["invalid:ci-allowlist", "uncovered-script:harness/recorders/web/package.json"],
  },
  {
    name: "a blank reason does not cover the file",
    packages: [],
    python: [PROVISION],
    steps: [],
    raw: {
      scripts: [],
      files: [{ path: PROVISION, reason: "", expires_when: EXPIRES }],
    },
    want: [`invalid:ci-allowlist`, `uncovered-file:${PROVISION}`],
  },
  {
    name: "allowlisting a file ci already runs is stale",
    packages: [],
    python: [EXAMPLE],
    steps: [{ run: "uv run --script harness/tools/example/test_example.py" }],
    files: [fileEntry(EXAMPLE)],
    want: [`stale-file:${EXAMPLE}`],
  },
  {
    name: "allowlisting a path that is not a test file is stale",
    packages: [],
    steps: [],
    files: [fileEntry("missing_test.py")],
    want: ["stale-file:missing_test.py"],
  },
  {
    name: "a duplicate allowlist entry is invalid and the first still covers",
    packages: [RECORDER],
    steps: [],
    raw: {
      scripts: [scriptEntry(RECORDER.packageJson), scriptEntry(RECORDER.packageJson)],
      files: [],
    },
    want: ["invalid:ci-allowlist"],
  },
];

function problemsOf(row: Row): CoverageProblem[] {
  const allowlist = row.raw
    ? parseCiAllowlist(row.raw)
    : { scripts: row.scripts ?? [], files: row.files ?? [], invalid: [] };
  return evaluateCoverage({
    packages: row.packages,
    pythonFiles: row.python ?? [],
    steps: row.steps,
    allowlist,
  });
}

function codes(problems: readonly CoverageProblem[]): string[] {
  return problems.map((problem) => `${problem.kind}:${problem.id}`);
}

describe("CI test coverage", () => {
  it.each(ROWS)("$name", (row) => {
    expect(codes(problemsOf(row))).toEqual(row.want);
  });

  it("covers every repo test script and python test from ci.yml or the allowlist", () => {
    expect(evaluateCoverage(loadCoverageInput(repoRoot))).toEqual([]);
  });
});
