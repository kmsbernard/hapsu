import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findConstructedFixtures,
  type RecordingWaiverRef,
  recordingWaiverProblems,
} from "../cli/recording-waivers.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const LEDGER = path.join(REPO_ROOT, "harness/recording-waivers.json");
const FIXTURE = "fixtures/segment/rn-legacy/2.20.5/constructed/batch-android.json";

const KEPT = {
  id: "kept",
  scope: "segment/rn-legacy",
  fixtures: [FIXTURE],
  reason: "placeholder",
  approved_by: "maintainer",
  approved_on: "2026-12-10",
};

function refs(ids: readonly string[], manifest = "segment"): RecordingWaiverRef[] {
  return ids.map((id) => ({ manifest, id }));
}

function manifestRefs(): RecordingWaiverRef[] {
  return BUILTIN_PROTOCOLS.flatMap((manifest) =>
    (manifest.uncovered ?? []).flatMap((entry) =>
      entry.recordingWaiverId === undefined
        ? []
        : [{ manifest: manifest.protocol, id: entry.recordingWaiverId }],
    ),
  );
}

function codes(problems: readonly { readonly code: string }[]): string[] {
  return problems.map((problem) => problem.code).sort();
}

describe("recording waivers: committed ledger", () => {
  it("accepts the committed ledger, the manifest references, and the constructed fixtures together", () => {
    const ledger = JSON.parse(readFileSync(LEDGER, "utf8")) as unknown;
    const scan = findConstructedFixtures(REPO_ROOT);
    expect(scan.problems).toEqual([]);
    expect(scan.constructed.length).toBeGreaterThan(0);
    expect(recordingWaiverProblems(ledger, manifestRefs(), scan.constructed)).toEqual([]);
  });

  it("gives every committed waiver a maintainer approval and a written reason", () => {
    const ledger = JSON.parse(readFileSync(LEDGER, "utf8")) as Record<string, unknown>[];
    for (const waiver of ledger) {
      expect(waiver.approved_by).toBe("maintainer");
      expect(String(waiver.reason).length).toBeGreaterThan(40);
    }
  });

  it("links recording waivers only from 'other' entries; route and journey gaps stay off the ledger", () => {
    for (const manifest of BUILTIN_PROTOCOLS) {
      for (const entry of manifest.uncovered ?? []) {
        if (entry.kind === "route" || entry.kind === "journey") {
          expect(entry.recordingWaiverId).toBeUndefined();
        }
      }
    }
    const segment = BUILTIN_PROTOCOLS.find((manifest) => manifest.protocol === "segment");
    const legacy = segment?.senders.find((sender) => sender.id === "rn-legacy");
    expect(legacy?.pinnedLegacyReason).toContain("2.20");
  });
});

describe("recording waivers: manifest references", () => {
  it("fails a referenced id that the ledger does not contain", () => {
    const problems = recordingWaiverProblems([], refs(["missing"]));
    expect(codes(problems)).toEqual(["missing-ledger-id"]);
  });

  it("fails a ledger id that no manifest references", () => {
    const problems = recordingWaiverProblems([KEPT], []);
    expect(codes(problems)).toEqual(["orphan-ledger-id"]);
  });

  it("fails both directions when a mutation drops the match", () => {
    const problems = recordingWaiverProblems([KEPT], refs(["other"]));
    expect(codes(problems)).toEqual(["missing-ledger-id", "orphan-ledger-id"]);
  });

  it("fails a reference from a manifest outside the waiver scope", () => {
    const problems = recordingWaiverProblems([KEPT], refs(["kept"], "posthog"));
    expect(codes(problems)).toEqual(["scope-mismatch"]);
  });
});

describe("recording waivers: constructed fixture coverage", () => {
  it("passes when every constructed fixture is listed", () => {
    expect(recordingWaiverProblems([KEPT], refs(["kept"]), [FIXTURE])).toEqual([]);
  });

  it("fails an unwaived constructed fixture", () => {
    const extra = "fixtures/segment/rn-legacy/2.20.5/constructed/batch-ios.json";
    const problems = recordingWaiverProblems([KEPT], refs(["kept"]), [FIXTURE, extra]);
    expect(codes(problems)).toEqual(["unwaived-constructed-fixture"]);
    expect(problems[0]?.detail).toContain(extra);
  });

  it("fails a dangling waiver whose fixture no longer exists or is not constructed", () => {
    const problems = recordingWaiverProblems([KEPT], refs(["kept"]), []);
    expect(codes(problems)).toEqual(["dangling-fixture"]);
  });

  it("fails a listed fixture outside the waiver scope", () => {
    const other = "fixtures/posthog/rn-ios/4.0/constructed/batch.json";
    const waiver = { ...KEPT, fixtures: [other] };
    const problems = recordingWaiverProblems([waiver], refs(["kept"]), [other]);
    expect(codes(problems)).toEqual(["scope-mismatch"]);
  });

  it("fails a fixture listed by two waivers", () => {
    const problems = recordingWaiverProblems(
      [KEPT, { ...KEPT, id: "twice" }],
      refs(["kept", "twice"]),
      [FIXTURE],
    );
    expect(codes(problems)).toEqual(["duplicate-fixture"]);
  });
});

describe("recording waivers: ledger schema", () => {
  const rows: readonly [string, unknown][] = [
    ["not an array", { waivers: [] }],
    ["entry not an object", ["kept"]],
    ["empty reason", [{ ...KEPT, reason: " " }]],
    ["missing approved_by", [{ ...KEPT, approved_by: undefined }]],
    ["approved_on pending", [{ ...KEPT, approved_on: "pending" }]],
    ["approved_on invalid", [{ ...KEPT, approved_on: "invalid" }]],
    ["approved_on 2026-02-31 (rolls over)", [{ ...KEPT, approved_on: "2026-02-31" }]],
    ["approved_on 2026-99-99", [{ ...KEPT, approved_on: "2026-99-99" }]],
    ["approved_on 2025-02-29 (not a leap year)", [{ ...KEPT, approved_on: "2025-02-29" }]],
    ["no fixtures", [{ ...KEPT, fixtures: [] }]],
    ["fixtures not a list", [{ ...KEPT, fixtures: FIXTURE }]],
    ["fixture outside fixtures/", [{ ...KEPT, fixtures: ["harness/x.json"] }]],
    ["fixture with ../ traversal", [{ ...KEPT, fixtures: ["fixtures/segment/../x.json"] }]],
    ["fixture with leading /", [{ ...KEPT, fixtures: [`/${FIXTURE}`] }]],
    ["fixture with empty segment", [{ ...KEPT, fixtures: ["fixtures/segment//x.json"] }]],
    ["fixture with . segment", [{ ...KEPT, fixtures: ["fixtures/segment/./x.json"] }]],
    ["fixture with backslash", [{ ...KEPT, fixtures: ["fixtures/segment/rn-legacy\\x.json"] }]],
    ["repeated fixture", [{ ...KEPT, fixtures: [FIXTURE, FIXTURE] }]],
    ["both scope and scenario", [{ ...KEPT, scenario: "batch-android" }]],
    ["neither scope nor scenario", [{ ...KEPT, scope: undefined }]],
  ];
  it.each(rows)("rejects %s", (_name, ledger) => {
    expect(codes(recordingWaiverProblems(ledger, refs(["kept"]), [FIXTURE]))).toEqual([
      "invalid-ledger",
    ]);
  });

  it("rejects a duplicate id", () => {
    const problems = recordingWaiverProblems([KEPT, KEPT], refs(["kept"]), [FIXTURE]);
    expect(codes(problems)).toEqual(["duplicate-ledger-id"]);
  });

  it.each(["2024-02-29", "2026-12-10"])("accepts the real calendar date %s", (approvedOn) => {
    const waiver = { ...KEPT, approved_on: approvedOn };
    expect(recordingWaiverProblems([waiver], refs(["kept"]), [FIXTURE])).toEqual([]);
  });

  it("accepts a legal file name that starts with two dots", () => {
    const legal = "fixtures/segment/rn-legacy/2.20.5/constructed/..legal.json";
    const waiver = { ...KEPT, fixtures: [legal] };
    expect(recordingWaiverProblems([waiver], refs(["kept"]), [legal])).toEqual([]);
  });

  it("accepts a scenario-scoped waiver", () => {
    const waiver = { ...KEPT, scope: undefined, scenario: "batch-android" };
    expect(recordingWaiverProblems([waiver], refs(["kept"]), [FIXTURE])).toEqual([]);
  });

  it("binds a scenario-scoped waiver to the protocol folder of its fixtures", () => {
    const waiver = { ...KEPT, scope: undefined, scenario: "rn-legacy:android" };
    const problems = recordingWaiverProblems([waiver], refs(["kept"], "revenuecat"), [FIXTURE]);
    expect(codes(problems)).toEqual(["scope-mismatch"]);
  });
});

describe("recording waivers: findConstructedFixtures", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function write(rel: string, body: unknown): void {
    if (root === undefined) throw new Error("no root");
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  }

  function scan(): { constructed: readonly string[]; codes: string[] } {
    if (root === undefined) throw new Error("no root");
    const result = findConstructedFixtures(root);
    return { constructed: result.constructed, codes: codes(result.problems) };
  }

  it("finds constructed request files and origin-constructed files, and skips siblings", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    const dir = "fixtures/demo/rn/1.0/constructed";
    write(`${dir}/batch-01.json`, { origin: "constructed" });
    write(`${dir}/batch-01.rows.json`, []);
    write(`${dir}/batch.calls.json`, []);
    write(`${dir}/batch.meta.json`, {});
    write(`${dir}/README.md`, "# notes");
    write("fixtures/demo/rn/1.0/recorded/batch-01.json", { origin: "recorded" });
    write("fixtures/demo/rn/1.0/recorded/odd-01.json", { origin: "constructed" });
    write("fixtures/demo/export/v1/day.seed.json", { origin: "constructed" });
    write("fixtures/demo/export/v1/broken.json", "{not json");
    expect(scan()).toEqual({
      constructed: [
        "fixtures/demo/export/v1/day.seed.json",
        `${dir}/batch-01.json`,
        "fixtures/demo/rn/1.0/recorded/odd-01.json",
      ],
      codes: [],
    });
  });

  it("finds a sibling-suffixed file whose origin is constructed", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    write("fixtures/demo/rn/1.0/constructed/extra.meta.json", { origin: "constructed" });
    write("fixtures/demo/rn/1.0/recorded/extra.calls.json", { origin: "constructed" });
    expect(scan().constructed).toEqual([
      "fixtures/demo/rn/1.0/constructed/extra.meta.json",
      "fixtures/demo/rn/1.0/recorded/extra.calls.json",
    ]);
  });

  it("finds non-JSON payloads such as .jsonl under constructed/", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    write("fixtures/demo/export/v1/constructed/day.jsonl", '{"event":"x"}\n');
    write("fixtures/demo/export/v1/recorded/day.jsonl", '{"event":"x"}\n');
    expect(scan().constructed).toEqual(["fixtures/demo/export/v1/constructed/day.jsonl"]);
  });

  it("finds files in a nested directory under constructed/", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    write("fixtures/demo/rn/1.0/constructed/nested/deeper/batch-01.json", { batch: [] });
    write("fixtures/demo/rn/1.0/constructed/nested/README.md", "# notes");
    expect(scan().constructed).toEqual([
      "fixtures/demo/rn/1.0/constructed/nested/deeper/batch-01.json",
    ]);
  });

  it("reports a symlinked file under constructed/ instead of following it", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    write("outside/batch-01.json", { origin: "constructed" });
    mkdirSync(path.join(root, "fixtures/demo/rn/1.0/constructed"), { recursive: true });
    symlinkSync(
      path.join(root, "outside/batch-01.json"),
      path.join(root, "fixtures/demo/rn/1.0/constructed/batch-01.json"),
    );
    expect(scan()).toEqual({ constructed: [], codes: ["fixture-symlink"] });
  });

  it("reports a symlinked directory under constructed/ instead of following it", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    write("outside/dir/batch-01.json", { origin: "constructed" });
    mkdirSync(path.join(root, "fixtures/demo/rn/1.0/constructed"), { recursive: true });
    symlinkSync(
      path.join(root, "outside/dir"),
      path.join(root, "fixtures/demo/rn/1.0/constructed/linked"),
      "dir",
    );
    expect(scan()).toEqual({ constructed: [], codes: ["fixture-symlink"] });
  });

  it("fails CI when an unwaived constructed fixture is added to the tree", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    write(FIXTURE, { origin: "constructed" });
    write("fixtures/segment/rn-legacy/2.20.5/constructed/new-01.json", { origin: "constructed" });
    const problems = recordingWaiverProblems([KEPT], refs(["kept"]), scan().constructed);
    expect(codes(problems)).toEqual(["unwaived-constructed-fixture"]);
  });

  it("fails CI when a waived fixture is deleted from the tree", () => {
    root = mkdtempSync(path.join(tmpdir(), "hapsu-waivers-"));
    mkdirSync(path.join(root, "fixtures"), { recursive: true });
    const problems = recordingWaiverProblems([KEPT], refs(["kept"]), scan().constructed);
    expect(codes(problems)).toEqual(["dangling-fixture"]);
  });
});
