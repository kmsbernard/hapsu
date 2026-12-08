import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CORE_PUBLIC_FILES,
  evaluateMergeGate,
  inputFromFixture,
  isContractPath,
  labelApproves,
  MINSIK_APPROVAL_PATHS,
  pullNumberFromEvent,
  reviewRecordPath,
  shaPrefixMatches,
} from "../src/merge-gate.ts";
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
  // Schema paths are also Minsik paths. The three contract fixtures that are
  // only about the contract gate use packages/core/src/index.ts. A schema file
  // without minsik-approved fails both gates, including after a record follow-up.
  "contract-without-approval.json": {
    ok: false,
    codes: ["contract-unapproved", "minsik-unapproved"],
  },
  "contract-with-approval.json": { ok: true, codes: [] },
  "contract-with-trailer.json": { ok: true, codes: [] },
  "contract-rename.json": { ok: false, codes: ["contract-unapproved"] },
  "trailer-outside-block.json": { ok: false, codes: ["contract-unapproved"] },
  "empty-template-section.json": { ok: false, codes: ["empty-template-section"] },
  "record-diverged.json": { ok: false, codes: ["review-record-diverged"] },
  "record-followup-needs-contract.json": {
    ok: false,
    codes: ["contract-unapproved", "minsik-unapproved"],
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
    [".github/CODEOWNERS", false],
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
});

const STAND_IN = ["stand-in/g2.txt"] as const;

interface LooseFixture {
  pull_request: { labels: { name: string }[] };
  files: { filename: string; previous_filename?: string }[];
  review_record: string | null;
}

function codesWith(
  patch: (fixture: LooseFixture) => void,
  minsikPaths?: readonly string[],
): string[] {
  const fixture = JSON.parse(JSON.stringify(load("pass-via-review.json"))) as LooseFixture;
  patch(fixture);
  const result = evaluateMergeGate(
    inputFromFixture(fixture),
    minsikPaths === undefined ? {} : { minsikPaths },
  );
  return result.failures.map((failure) => failure.code);
}

describe("minsik approval", () => {
  it("lists the G2 schema tree and the M3 publish files", () => {
    expect([...MINSIK_APPROVAL_PATHS]).toEqual([
      "packages/schema/",
      ".github/workflows/release.yml",
      "packages/cli/package.json",
      "packages/cli/build.mjs",
    ]);
  });

  it.each([
    ["packages/schema/tables/events.json", ["contract-unapproved", "minsik-unapproved"]],
    ["packages/schema/streams/events.schema.json", ["contract-unapproved", "minsik-unapproved"]],
    ["packages/schema/src/index.ts", ["contract-unapproved", "minsik-unapproved"]],
    [".github/workflows/release.yml", ["minsik-unapproved"]],
    ["packages/cli/package.json", ["minsik-unapproved"]],
    ["packages/cli/build.mjs", ["minsik-unapproved"]],
    ["docs/work-plan.md", []],
    ["docs/release-runbook.md", []],
    [".npmrc", []],
    ["package.json", []],
    ["apps/jobs/container/Dockerfile", []],
    ["packages/core/package.json", []],
    ["packages/cli/src/bin.ts", []],
    ["packages/schema-other/tables/events.json", []],
    [".github/workflows/ci.yml", []],
  ] as const)("%s without minsik-approved -> %j", (filename, expected) => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename }];
      }),
    ).toEqual([...expected]);
  });

  it("passes a schema path when minsik-approved and the other conditions are met", () => {
    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "packages/schema/tables/events.json" }];
        fixture.pull_request.labels = [{ name: "minsik-approved:0123456" }];
      }),
    ).toEqual(["contract-unapproved"]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "packages/schema/tables/events.json" }];
        fixture.pull_request.labels = [
          { name: "minsik-approved:0123456" },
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
    ).toEqual(["minsik-unapproved"]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
        fixture.pull_request.labels = [{ name: "minsik-approved:0123456" }];
      }, STAND_IN),
    ).toEqual([]);

    expect(
      codesWith((fixture) => {
        fixture.files = [{ filename: "stand-in/g2.txt" }];
        fixture.review_record =
          '---\nminsik_approved: "Minsik: go, https://example.com/approval"\n---\n';
      }, STAND_IN),
    ).toEqual([]);
  });

  it.each([
    ["minsik-approved:012345", ["minsik-unapproved"]],
    ["minsik-approved:fedcba9", ["minsik-unapproved"]],
    ["MINSIK-APPROVED:0123456", []],
    ["contract-approved:0123456", ["minsik-unapproved"]],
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
        fixture.review_record = '---\nminsik_approved: "   "\n---\n';
      }, STAND_IN),
    ).toEqual(["minsik-unapproved"]);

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
    ).toEqual(["minsik-unapproved"]);

    expect(
      codesWith(
        (fixture) => {
          fixture.files = [{ filename: "stand-in/nested/file.txt" }];
        },
        ["stand-in/"],
      ),
    ).toEqual(["minsik-unapproved"]);

    expect(
      codesWith(
        (fixture) => {
          fixture.files = [{ filename: "stand-in-other/file.txt" }];
        },
        ["stand-in/"],
      ),
    ).toEqual([]);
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
