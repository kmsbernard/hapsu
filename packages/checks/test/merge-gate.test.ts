import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CORE_PUBLIC_FILES,
  DEPRECATED_MAINTAINER_APPROVAL_ALIAS,
  evaluateMergeGate,
  fullBaseSha,
  GATE_CONTRACT_FILES,
  inputFromFixture,
  isContractPath,
  labelApproves,
  MAINTAINER_APPROVAL_PATHS,
  type MergeGateResult,
  maintainerApprovalForWorkPlan,
  maintainerApprovalFromBase,
  maintainerApprovalWhenUnreadable,
  normalizeRepoPath,
  pullNumberFromEvent,
  reviewRecordPath,
  shaPrefixMatches,
} from "../src/merge-gate.ts";
import { readTaskRow, WORK_PLAN_REL } from "../src/spec-trace.ts";
import { repoRoot } from "./repo.ts";

const fixtureDir = path.join(repoRoot, "packages/checks/test/fixtures/merge-gate");
const HEAD = "0123456789abcdef0123456789abcdef01234567";

const EXPECTED: Readonly<
  Record<string, { readonly ok: boolean; readonly codes: readonly string[] }>
> = {
  "pass-via-review.json": { ok: true, codes: [] },
  "pass-via-record.json": { ok: true, codes: [] },
  "pass-via-record-followup.json": { ok: true, codes: [] },
  "no-review.json": { ok: false, codes: ["no-independent-review"] },
  "comment-only.json": { ok: false, codes: ["no-independent-review"] },
  "self-review.json": { ok: false, codes: ["self-review"] },
  "same-person-record.json": { ok: false, codes: ["reviewer-is-implementer"] },
  "stale-review.json": { ok: false, codes: ["stale-review"] },
  // The default catalog lists schema, so these fixtures fail both gates.
  // The active list drops schema until G2 is done; that is the G2 status suite,
  // which passes work-plan fixtures rather than docs/work-plan.md.
  // The three contract fixtures that are only about the contract gate use
  // packages/core/src/index.ts. A schema file on the catalog without
  // maintainer-approved fails both gates, including after a record follow-up.
  "contract-without-approval.json": {
    ok: false,
    codes: ["contract-unapproved", "maintainer-unapproved"],
  },
  "contract-with-approval.json": { ok: true, codes: [] },
  "contract-with-trailer.json": { ok: true, codes: [] },
  "contract-rename.json": { ok: false, codes: ["contract-unapproved"] },
  "trailer-outside-block.json": { ok: false, codes: ["contract-unapproved"] },
  "empty-template-section.json": { ok: false, codes: ["empty-template-section"] },
  "record-diverged.json": { ok: false, codes: ["review-record-diverged"] },
  "record-followup-needs-contract.json": {
    ok: false,
    codes: ["contract-unapproved", "maintainer-unapproved"],
  },
  "review-overrides-bad-record.json": { ok: true, codes: [] },
};

function load(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixtureDir, name), "utf8")) as unknown;
}

function codesOf(name: string): string[] {
  return evaluateMergeGate(inputFromFixture(load(name))).failures.map((failure) => failure.code);
}

describe("merge gate fixtures", () => {
  it("covers every fixture file", () => {
    const names = readdirSync(fixtureDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    expect(names).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.entries(EXPECTED))("%s", (name, expected) => {
    const result = evaluateMergeGate(inputFromFixture(load(name)));
    expect(result.ok).toBe(expected.ok);
    expect(result.failures.map((failure) => failure.code).sort()).toEqual(
      [...expected.codes].sort(),
    );
  });

  it("names the empty template section", () => {
    const result = evaluateMergeGate(inputFromFixture(load("empty-template-section.json")));
    expect(result.failures).toEqual([{ code: "empty-template-section", detail: "Summary" }]);
  });
});

describe("approval token", () => {
  it.each([
    ["0123456", true],
    ["0123456789abcdef0123456789abcdef01234567", true],
    ["0123456789ABCDEF", true],
    ["012345", false],
    ["fedcba9", false],
    ["0123456zzzz", false],
    ["", false],
  ])("sha prefix %j -> %s", (token, expected) => {
    expect(shaPrefixMatches(token, HEAD)).toBe(expected);
  });

  it.each([
    ["contract-approved:0123456", true],
    ["CONTRACT-APPROVED:0123456", true],
    [" contract-approved:0123456 ", true],
    ["contract-approved:012345", false],
    ["contract-approved:fedcba9", false],
    ["contract-approved: 0123456", false],
    ["approved:0123456", false],
  ])("label %j -> %s", (label, expected) => {
    expect(labelApproves(label, HEAD)).toBe(expected);
  });
});

describe("contract paths", () => {
  it.each([
    ["packages/schema/tables/events.json", true],
    ["./packages/schema/package.json", true],
    ["/packages/schema/src/index.ts", true],
    ["packages/schema", true],
    ["packages/schematables/nope", false],
    ["packages/core/src/index.ts", true],
    ["packages/core/src/time.ts", true],
    ["packages/core/src/webcrypto.ts", false],
    ["packages/core/test/time.test.ts", false],
    ["packages/core/package.json", false],
    ["harness/core/index.ts", true],
    ["harness/core/drift.ts", true],
    ["harness/cli/drift.ts", false],
    ["harness/protocols/index.ts", false],
    ["docs/reviews/1.md", false],
    [".github/CODEOWNERS", true],
    [".github/workflows/merge-gate.yml", true],
    ["packages/checks/src/merge-gate.ts", true],
    ["./packages/checks/src/pr-template.ts", true],
    ["packages/checks/src/spec-trace.ts", true],
    ["packages/checks/src/main-health.ts", false],
    ["packages/checks/test/merge-gate.test.ts", false],
    [".github/workflows/ci.yml", false],
    [".github/workflows/release.yml", false],
    ["packages/checks/src/merge-gate.ts.bak", false],
  ])("%s contract=%s", (file, expected) => {
    expect(isContractPath(file)).toBe(expected);
  });

  it("matches CODEOWNERS and the public exports", () => {
    const codeowners = readFileSync(path.join(repoRoot, ".github/CODEOWNERS"), "utf8");
    const owners = codeowners
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .flatMap((line) => [...line.matchAll(/@\S+/g)].map((hit) => hit[0] ?? ""));
    expect(new Set(owners)).toEqual(new Set(["@kmsbernard"]));
    expect(codeowners).toContain("/packages/schema/ @kmsbernard");
    expect(codeowners).toContain("/harness/core/ @kmsbernard");
    const rules = codeowners
      .split("\n")
      .filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"));
    expect(rules.some((line) => line.includes("webcrypto"))).toBe(false);
    for (const file of CORE_PUBLIC_FILES) {
      expect(codeowners).toContain(`/${file} @kmsbernard`);
      expect(isContractPath(file)).toBe(true);
    }
    for (const file of GATE_CONTRACT_FILES) {
      expect(codeowners).toContain(`/${file} @kmsbernard`);
      expect(isContractPath(file)).toBe(true);
    }
    const gateSource = readFileSync(
      path.join(repoRoot, "packages/checks/src/merge-gate.ts"),
      "utf8",
    );
    expect(gateSource).toContain("export const MAINTAINER_APPROVAL_PATHS");
    expect(gateSource).toContain("export const GATE_CONTRACT_FILES");
    expect(gateSource).toContain("export function isContractPath");

    const index = readFileSync(path.join(repoRoot, "packages/core/src/index.ts"), "utf8");
    const sources = [...index.matchAll(/from\s+"(\.\/[^"]+\.ts)"/g)].map((hit) => {
      const spec = hit[1];
      if (spec === undefined) throw new Error("missing export");
      return `packages/core/src/${spec.slice(2)}`;
    });
    expect([...sources, "packages/core/src/index.ts"].sort()).toEqual(
      [...CORE_PUBLIC_FILES].sort(),
    );
    const coreExports = packageExportMap("packages/core/package.json");
    expect(coreExports["."]).toBe("./src/index.ts");

    const harnessDir = path.join(repoRoot, "harness/core");
    const harnessIndex = readFileSync(path.join(harnessDir, "index.ts"), "utf8");
    const exported = [...harnessIndex.matchAll(/export \* from "(\.\/[^"]+\.ts)"/g)].map((hit) => {
      const spec = hit[1];
      if (spec === undefined) throw new Error("missing export");
      return spec.slice(2);
    });
    const files = readdirSync(harnessDir)
      .filter((name) => name.endsWith(".ts") && name !== "index.ts")
      .sort();
    expect(exported.sort()).toEqual(files);
    for (const name of [...files, "index.ts"]) {
      expect(isContractPath(`harness/core/${name}`)).toBe(true);
    }
    const harnessExports = packageExportMap("harness/package.json");
    expect(harnessExports["."]).toBe("./core/index.ts");
    expect(harnessExports["./core"]).toBe("./core/index.ts");
    expect(reviewRecordPath(70)).toBe("docs/reviews/70.md");
  });

  it("lists every local module the gate imports", () => {
    const seen = new Set<string>();
    const pending = ["packages/checks/src/merge-gate.ts"];
    while (pending.length > 0) {
      const rel = pending.pop();
      if (rel === undefined || seen.has(rel)) continue;
      seen.add(rel);
      for (const child of localImports(rel)) {
        expect(GATE_CONTRACT_FILES, child).toContain(child);
        expect(isContractPath(child)).toBe(true);
        pending.push(child);
      }
    }
    expect([...seen].sort()).toEqual([
      "packages/checks/src/merge-gate.ts",
      "packages/checks/src/pr-template.ts",
      "packages/checks/src/spec-trace.ts",
    ]);
  });
});

describe("a head that rewrites the gate", () => {
  it("is still judged by this module, which requires contract-approved", () => {
    const input = inputFromFixture(load("pass-via-review.json"));
    const edited = {
      ...input,
      files: [{ filename: "packages/checks/src/merge-gate.ts", previousFilename: null }],
    };
    // A head copy that returns false from isContractPath for its own file is
    // the same as evaluating the diff with that path removed. This module, the
    // one the base checkout runs, still sees the path and requires the label.
    const head = evaluateMergeGate({
      ...edited,
      files: edited.files.filter(
        (file) => normalizeRepoPath(file.filename) !== "packages/checks/src/merge-gate.ts",
      ),
    });
    expect(head.ok).toBe(true);
    expect(head.failures).toEqual([]);

    const base = evaluateMergeGate(edited);
    expect(base.ok).toBe(false);
    expect(base.failures.map((failure) => failure.code)).toEqual(["contract-unapproved"]);
  });

  it.each(GATE_CONTRACT_FILES)("%s unlabeled fails and labeled passes", (filename) => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename }];
      }),
    ).toEqual(["contract-unapproved"]);
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename }];
        fixture.pull_request.labels = [{ name: "contract-approved:0123456" }];
      }),
    ).toEqual([]);
  });

  it("counts a rename away from the gate file", () => {
    expect(
      codesWith((fixture) => {
        fixture.files = [
          { filename: "docs/elsewhere.ts", previous_filename: "packages/checks/src/merge-gate.ts" },
        ];
      }),
    ).toEqual(["contract-unapproved"]);
    expect(
      codesWith((fixture) => {
        fixture.files = [
          { filename: "docs/elsewhere.ts", previous_filename: "packages/checks/src/merge-gate.ts" },
        ];
        fixture.pull_request.labels = [{ name: "contract-approved:0123456" }];
      }),
    ).toEqual([]);
  });
});

const STAND_IN = ["stand-in/g2.txt"] as const;

interface LooseFixture {
  pull_request: { labels: { name: string }[] };
  files: { filename: string; previous_filename?: string }[];
  review_record: string | null;
}

function resultWith(
  patch: (fixture: LooseFixture) => void,
  maintainerPaths?: readonly string[],
): MergeGateResult {
  const fixture = JSON.parse(JSON.stringify(load("pass-via-review.json"))) as LooseFixture;
  patch(fixture);
  return evaluateMergeGate(
    inputFromFixture(fixture),
    maintainerPaths === undefined ? {} : { maintainerPaths },
  );
}

function codesWith(
  patch: (fixture: LooseFixture) => void,
  maintainerPaths?: readonly string[],
): string[] {
  return resultWith(patch, maintainerPaths).failures.map((failure) => failure.code);
}

const REASON_FILES = ["fixtures/rows-changelog.json", "harness/recording-waivers.json"] as const;

describe("maintainer approval", () => {
  it("lists the G2 schema tree, the M3 publish files, and the reason files", () => {
    expect([...MAINTAINER_APPROVAL_PATHS]).toEqual([
      "packages/schema/",
      ".github/workflows/release.yml",
      "packages/cli/package.json",
      "packages/cli/build.mjs",
      "fixtures/rows-changelog.json",
      "harness/recording-waivers.json",
    ]);
  });

  it.each([
    ["packages/schema/tables/events.json", ["contract-unapproved", "maintainer-unapproved"]],
    [
      "packages/schema/streams/events.schema.json",
      ["contract-unapproved", "maintainer-unapproved"],
    ],
    ["packages/schema/src/index.ts", ["contract-unapproved", "maintainer-unapproved"]],
    [".github/workflows/release.yml", ["maintainer-unapproved"]],
    ["packages/cli/package.json", ["maintainer-unapproved"]],
    ["packages/cli/build.mjs", ["maintainer-unapproved"]],
    ["fixtures/rows-changelog.json", ["maintainer-unapproved"]],
    ["harness/recording-waivers.json", ["maintainer-unapproved"]],
    ["fixtures/segment/web/page.json", []],
    ["harness/protocols/segment/index.ts", []],
    ["docs/work-plan.md", []],
    ["docs/release-runbook.md", []],
    [".npmrc", []],
    ["package.json", []],
    ["apps/jobs/container/Dockerfile", []],
    ["packages/core/package.json", []],
    ["packages/cli/src/bin.ts", []],
    ["packages/schema-other/tables/events.json", []],
    [".github/workflows/ci.yml", []],
  ] as const)("%s without maintainer-approved -> %j", (filename, expected) => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename }];
      }),
    ).toEqual([...expected]);
  });

  it("passes a schema path when maintainer-approved and the other conditions are met", () => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "packages/schema/tables/events.json" }];
        fixture.pull_request.labels = [{ name: "maintainer-approved:0123456" }];
      }),
    ).toEqual(["contract-unapproved"]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "packages/schema/tables/events.json" }];
        fixture.pull_request.labels = [
          { name: "maintainer-approved:0123456" },
          { name: "contract-approved:0123456" },
        ];
      }),
    ).toEqual([]);
  });

  it("fails a stand-in path without approval and passes with a label or a quote", () => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
      }, STAND_IN),
    ).toEqual(["maintainer-unapproved"]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
        fixture.pull_request.labels = [{ name: "maintainer-approved:0123456" }];
      }, STAND_IN),
    ).toEqual([]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
        fixture.review_record =
          '---\nmaintainer_approved: "approved, https://example.com/approval"\n---\n';
      }, STAND_IN),
    ).toEqual([]);
  });

  it.each([
    ["maintainer-approved:012345", ["maintainer-unapproved"]],
    ["maintainer-approved:fedcba9", ["maintainer-unapproved"]],
    ["MAINTAINER-APPROVED:0123456", []],
    ["contract-approved:0123456", ["maintainer-unapproved"]],
    ["minsik-approved:012345", ["maintainer-unapproved"]],
  ] as const)("label %j -> %j", (label, expected) => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
        fixture.pull_request.labels = [{ name: label }];
      }, STAND_IN),
    ).toEqual([...expected]);
  });

  it("ignores a blank quote and a path outside the list", () => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
        fixture.review_record = '---\nmaintainer_approved: "   "\n---\n';
      }, STAND_IN),
    ).toEqual(["maintainer-unapproved"]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/other.txt" }];
      }, STAND_IN),
    ).toEqual([]);
  });

  it("counts a rename's old path and a directory entry", () => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "docs/elsewhere.txt", previous_filename: "stand-in/g2.txt" }];
      }, STAND_IN),
    ).toEqual(["maintainer-unapproved"]);

    expect(
      codesWith(
        (fixture) => {
          fixture.files = [{ filename: "stand-in/nested/file.txt" }];
        },
        ["stand-in/"],
      ),
    ).toEqual(["maintainer-unapproved"]);

    expect(
      codesWith(
        (fixture) => {
          fixture.files = [{ filename: "stand-in-other/file.txt" }];
        },
        ["stand-in/"],
      ),
    ).toEqual([]);
  });

  it("accepts the deprecated label and review field, and prints a notice", () => {
    const byLabel = resultWith((fixture) => {
      fixture.files = [{ filename: "stand-in/g2.txt" }];
      fixture.pull_request.labels = [{ name: "minsik-approved:0123456" }];
    }, STAND_IN);
    expect(byLabel.ok).toBe(true);
    expect(byLabel.notices).toHaveLength(1);
    expect(byLabel.notices[0]).toContain(DEPRECATED_MAINTAINER_APPROVAL_ALIAS.label);
    expect(byLabel.notices[0]).toContain(DEPRECATED_MAINTAINER_APPROVAL_ALIAS.reviewField);
    expect(byLabel.notices[0]).toContain("Removed after the transition");

    const byQuote = resultWith((fixture) => {
      fixture.files = [{ filename: "stand-in/g2.txt" }];
      fixture.review_record = '---\nminsik_approved: "approved"\n---\n';
    }, STAND_IN);
    expect(byQuote.ok).toBe(true);
    expect(byQuote.notices).toEqual(byLabel.notices);

    const both = resultWith((fixture) => {
      fixture.files = [{ filename: "stand-in/g2.txt" }];
      fixture.pull_request.labels = [
        { name: "maintainer-approved:0123456" },
        { name: "MINSIK-APPROVED:0123456" },
      ];
    }, STAND_IN);
    expect(both.ok).toBe(true);
    expect(both.notices).toEqual(byLabel.notices);
  });

  it("ignores a blank deprecated quote and does not treat it as used", () => {
    const result = resultWith((fixture) => {
      fixture.files = [{ filename: "stand-in/g2.txt" }];
      fixture.review_record = '---\nminsik_approved: "   "\n---\n';
    }, STAND_IN);
    expect(result.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
    expect(result.notices).toEqual([]);
  });

  it("registers the deprecated alias once, with an owning task and an expiry", () => {
    const registry = JSON.parse(
      readFileSync(path.join(repoRoot, "packages/checks/approval-aliases.json"), "utf8"),
    ) as unknown;
    expect(registry).toEqual([
      {
        id: "minsik-approved",
        label: DEPRECATED_MAINTAINER_APPROVAL_ALIAS.label,
        review_field: DEPRECATED_MAINTAINER_APPROVAL_ALIAS.reviewField,
        reason: "Open pull requests may still carry the previous approval label and field.",
        task: "G-07",
        expires_when: "all open PRs migrated to maintainer-approved; remove in the follow-up PR",
      },
    ]);
    const gateSource = readFileSync(
      path.join(repoRoot, "packages/checks/src/merge-gate.ts"),
      "utf8",
    );
    expect(gateSource).toContain("Removed after the transition");
    expect(gateSource).toContain("export const DEPRECATED_MAINTAINER_APPROVAL_ALIAS");
  });
});

const G2_OPEN = [
  "| For | Action |",
  "| --- | --- |",
  "| G2 | Approve the freeze of the promoted columns |",
  "| M3 | Approve publishing |",
].join("\n");

const G2_DONE = [
  "| For | Action | Status |",
  "| --- | --- | --- |",
  "| G2 | Approve the freeze of the promoted columns | done |",
  "| M3 | Approve publishing | pending |",
].join("\n");

const G2_MISSING = [
  "| ID | Item | Status |",
  "| --- | --- | --- |",
  "| F7 | mixpanel value | in progress |",
].join("\n");

const G2_FENCED = ["```", "| G2 | done |", "```", "| F7 | mixpanel | in progress |"].join("\n");

const G2_PROSE = ["| For | Action |", "| --- | --- |", "| G2 (human) | Approve the freeze |"].join(
  "\n",
);

const G2_SHORT = "| G2 |";

const SCHEMA_FILE = "packages/schema/tables/events.json";

function gateForPlan(plan: string, patch: (fixture: LooseFixture) => void): MergeGateResult {
  const fixture = JSON.parse(JSON.stringify(load("pass-via-review.json"))) as LooseFixture;
  patch(fixture);
  const approval = maintainerApprovalForWorkPlan(plan);
  return evaluateMergeGate(inputFromFixture(fixture), {
    maintainerPaths: approval.paths,
    g2Reason: approval.reason,
  });
}

function withSchema(labels: readonly string[]): (fixture: LooseFixture) => void {
  return (fixture) => {
    fixture.files = [{ filename: SCHEMA_FILE }];
    fixture.pull_request.labels = labels.map((name) => ({ name }));
  };
}

function schemaFixture(labels: readonly string[]): LooseFixture {
  const fixture = JSON.parse(JSON.stringify(load("pass-via-review.json"))) as LooseFixture;
  withSchema(labels)(fixture);
  return fixture;
}

describe("G2 status", () => {
  it("leaves schema off the maintainer list until the G2 row is done", () => {
    const open = maintainerApprovalForWorkPlan(G2_OPEN);
    expect(open.reason).toBeNull();
    expect([...open.paths]).toEqual([
      ".github/workflows/release.yml",
      "packages/cli/package.json",
      "packages/cli/build.mjs",
      "fixtures/rows-changelog.json",
      "harness/recording-waivers.json",
    ]);
    const done = maintainerApprovalForWorkPlan(G2_DONE);
    expect(done.reason).toBeNull();
    expect([...done.paths]).toEqual([...MAINTAINER_APPROVAL_PATHS]);
  });

  it("passes a schema change with contract-approved while G2 is open", () => {
    const pass = gateForPlan(G2_OPEN, withSchema(["contract-approved:0123456"]));
    expect(pass.ok).toBe(true);
    expect(pass.failures).toEqual([]);
    expect(pass.notes).toEqual([]);

    const fail = gateForPlan(G2_OPEN, withSchema([]));
    expect(fail.ok).toBe(false);
    expect(fail.failures.map((failure) => failure.code)).toEqual(["contract-unapproved"]);
  });

  it("requires maintainer-approved for schema once G2 is done", () => {
    const contractOnly = gateForPlan(G2_DONE, withSchema(["contract-approved:0123456"]));
    expect(contractOnly.ok).toBe(false);
    expect(contractOnly.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
    expect(contractOnly.failures[0]?.detail).not.toContain("treating G2 as done");

    const pass = gateForPlan(
      G2_DONE,
      withSchema(["maintainer-approved:0123456", "contract-approved:0123456"]),
    );
    expect(pass.ok).toBe(true);
    expect(pass.failures).toEqual([]);
    expect(pass.notes).toEqual([]);
  });

  it.each([
    ["missing", G2_MISSING, "No G2 task row"],
    ["fenced", G2_FENCED, "No G2 task row"],
    ["prose", G2_PROSE, "could not be parsed"],
    ["one cell", G2_SHORT, "could not be parsed"],
  ] as const)("fails closed when the G2 row is %s", (_name, plan, snippet) => {
    const result = gateForPlan(plan, withSchema(["contract-approved:0123456"]));
    expect(result.ok).toBe(false);
    expect(result.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
    const detail = result.failures[0]?.detail ?? "";
    expect(detail).toContain(snippet);
    expect(detail).toContain("treating G2 as done");
    expect(detail).toContain("packages/schema/");
    expect(result.notes[0]).toContain(snippet);
  });

  it("reports an unreadable work plan and still requires maintainer-approved", () => {
    const approval = maintainerApprovalWhenUnreadable(new Error("ENOENT"));
    expect([...approval.paths]).toEqual([...MAINTAINER_APPROVAL_PATHS]);
    expect(approval.reason).toContain("Could not read");
    expect(approval.reason).toContain(WORK_PLAN_REL);
    expect(approval.reason).toContain("treating G2 as done");
    const fixture = JSON.parse(JSON.stringify(load("pass-via-review.json"))) as LooseFixture;
    withSchema(["contract-approved:0123456"])(fixture);
    const result = evaluateMergeGate(inputFromFixture(fixture), {
      maintainerPaths: approval.paths,
      g2Reason: approval.reason,
    });
    expect(result.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
    expect(result.failures[0]?.detail).toContain("Could not read");
    expect(result.notes).toEqual([approval.reason]);
  });

  it("keeps the reason when a fail-closed schema change is otherwise approved", () => {
    const result = gateForPlan(
      G2_PROSE,
      withSchema(["maintainer-approved:0123456", "contract-approved:0123456"]),
    );
    expect(result.ok).toBe(true);
    expect(result.notes[0]).toContain("could not be parsed");
    expect(result.notes[0]).toContain("treating G2 as done");
  });

  it.each([G2_OPEN, G2_DONE] as const)("requires maintainer-approved for release.yml", (plan) => {
    const result = gateForPlan(plan, (fixture) => {
      fixture.files = [{ filename: ".github/workflows/release.yml" }];
    });
    expect(result.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
  });

  it.each(REASON_FILES)("%s requires maintainer-approved before and after G2", (filename) => {
    for (const plan of [G2_OPEN, G2_DONE]) {
      const missing = gateForPlan(plan, (fixture) => {
        fixture.files = [{ filename }];
      });
      expect(missing.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
      expect(missing.notices).toEqual([]);

      const labeled = gateForPlan(plan, (fixture) => {
        fixture.files = [{ filename }];
        fixture.pull_request.labels = [{ name: "maintainer-approved:0123456" }];
      });
      expect(labeled.ok).toBe(true);
      expect(labeled.notices).toEqual([]);

      const aliased = gateForPlan(plan, (fixture) => {
        fixture.files = [{ filename }];
        fixture.pull_request.labels = [{ name: "minsik-approved:0123456" }];
      });
      expect(aliased.ok).toBe(true);
      expect(aliased.failures).toEqual([]);
      expect(aliased.notices).toHaveLength(1);
    }
  });

  it.each(REASON_FILES)("a rename into or out of %s is gated before and after G2", (filename) => {
    for (const plan of [G2_OPEN, G2_DONE]) {
      const out = gateForPlan(plan, (fixture) => {
        fixture.files = [{ filename: "docs/moved.txt", previous_filename: filename }];
      });
      expect(out.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);

      const into = gateForPlan(plan, (fixture) => {
        fixture.files = [{ filename, previous_filename: "docs/moved.txt" }];
      });
      expect(into.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
    }
  });

  it("does not gate an unrelated fixtures or harness protocol edit", () => {
    for (const filename of [
      "fixtures/segment/web/page.json",
      "harness/protocols/segment/index.ts",
    ]) {
      for (const plan of [G2_OPEN, G2_DONE]) {
        const result = gateForPlan(plan, (fixture) => {
          fixture.files = [{ filename }];
        });
        expect(result.ok).toBe(true);
        expect(result.notices).toEqual([]);
      }
    }
  });

  it("requires maintainer-approved when the base has G2 done and the head un-marks it", () => {
    const approval = maintainerApprovalFromBase({ base: G2_DONE, head: G2_OPEN });
    expect(approval.reason).toBeNull();
    expect(approval.paths).toContain("packages/schema/");
    const result = evaluateMergeGate(
      inputFromFixture(schemaFixture(["contract-approved:0123456"])),
      {
        maintainerPaths: approval.paths,
        g2Reason: approval.reason,
      },
    );
    expect(result.ok).toBe(false);
    expect(result.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
  });

  it("accepts contract-approved when the base has G2 open and the head marks it done", () => {
    const approval = maintainerApprovalFromBase({ base: G2_OPEN, head: G2_DONE });
    expect(approval.reason).toBeNull();
    expect(approval.paths).not.toContain("packages/schema/");
    const result = evaluateMergeGate(
      inputFromFixture(schemaFixture(["contract-approved:0123456"])),
      {
        maintainerPaths: approval.paths,
        g2Reason: approval.reason,
      },
    );
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it("fails closed when the base work plan is unavailable", () => {
    const approval = maintainerApprovalFromBase({ base: null, head: G2_OPEN });
    expect(approval.paths).toContain("packages/schema/");
    expect(approval.reason).toContain("base");
    expect(approval.reason).toContain(WORK_PLAN_REL);
    expect(approval.reason).toContain("unavailable");
    expect(approval.reason).toContain("treating G2 as done");
    const result = evaluateMergeGate(
      inputFromFixture(schemaFixture(["contract-approved:0123456"])),
      {
        maintainerPaths: approval.paths,
        g2Reason: approval.reason,
      },
    );
    expect(result.ok).toBe(false);
    expect(result.failures.map((failure) => failure.code)).toEqual(["maintainer-unapproved"]);
    expect(result.failures[0]?.detail).toContain("unavailable");
    expect(result.notes).toEqual([approval.reason]);
  });

  it("refuses a base SHA that is not 40 hex digits", () => {
    const full = "0123456789abcdef0123456789abcdef01234567";
    expect(fullBaseSha(full)).toBe(full);
    expect(fullBaseSha(`  ${full.toUpperCase()}  `)).toBe(full);
    expect(fullBaseSha(full.slice(0, 7))).toBeNull();
    expect(fullBaseSha("")).toBeNull();
    expect(fullBaseSha(undefined)).toBeNull();
    expect(fullBaseSha("$(rm -rf /)")).toBeNull();
    expect(fullBaseSha("abc; cat /etc/passwd")).toBeNull();
    expect(fullBaseSha(`${full};touch /tmp/x`)).toBeNull();
  });

  it("parses the repository G2 row as open or done", () => {
    const markdown = readFileSync(path.join(repoRoot, WORK_PLAN_REL), "utf8");
    const row = readTaskRow(markdown, "G2");
    const approval = maintainerApprovalForWorkPlan(markdown);
    expect(row.state === "open" || row.state === "done").toBe(true);
    expect(approval.reason).toBeNull();
    if (row.state === "open") {
      expect(approval.paths).not.toContain("packages/schema/");
    } else {
      expect(approval.paths).toContain("packages/schema/");
    }
  });
});

describe("pull request event", () => {
  it("reads the pull request number from review and pull payloads", () => {
    expect(pullNumberFromEvent({ pull_request: { number: 70 } })).toBe(70);
    expect(pullNumberFromEvent({ number: 70, pull_request: { number: 71 } })).toBe(71);
    expect(() => pullNumberFromEvent({})).toThrow(/pull request number/);
    expect(codesOf("pass-via-review.json")).toEqual([]);
  });
});

function localImports(rel: string): string[] {
  const source = readFileSync(path.join(repoRoot, rel), "utf8");
  const dir = path.posix.dirname(rel);
  return [...source.matchAll(/from ["'](\.\/[^"']+)["']/g)].map((hit) => {
    const spec = hit[1];
    if (spec === undefined) throw new Error(`missing import in ${rel}`);
    return path.posix.normalize(`${dir}/${spec}`);
  });
}

function packageExportMap(rel: string): Record<string, string> {
  const parsed = JSON.parse(readFileSync(path.join(repoRoot, rel), "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null) throw new Error(`${rel} is not an object`);
  const exports = (parsed as { exports?: unknown }).exports;
  if (typeof exports !== "object" || exports === null) throw new Error(`${rel} has no exports`);
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(exports)) {
    if (typeof entry !== "string") throw new Error(`${rel} export ${key} is not a string`);
    out[key] = entry;
  }
  return out;
}
