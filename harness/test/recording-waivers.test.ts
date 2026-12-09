import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type RecordingWaiverRef, recordingWaiverProblems } from "../cli/recording-waivers.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const LEDGER = path.join(REPO_ROOT, "harness/recording-waivers.json");

const KEPT = {
  id: "kept",
  scope: "segment/rn-legacy",
  reason: "placeholder",
  approved_by: "pending",
  approved_on: "pending",
};

function refs(ids: readonly string[]): RecordingWaiverRef[] {
  return ids.map((id) => ({ manifest: "segment", id }));
}

describe("recording waivers", () => {
  it("accepts the committed ledger and the manifest references together", () => {
    const ledger = JSON.parse(readFileSync(LEDGER, "utf8")) as unknown;
    const references = BUILTIN_PROTOCOLS.flatMap((manifest) =>
      (manifest.uncovered ?? []).flatMap((entry) =>
        entry.recordingWaiverId === undefined
          ? []
          : [{ manifest: manifest.protocol, id: entry.recordingWaiverId }],
      ),
    );
    expect(recordingWaiverProblems(ledger, references)).toEqual([]);
  });

  it("fails a referenced id that the ledger does not contain", () => {
    const problems = recordingWaiverProblems([], refs(["missing"]));
    expect(problems.map((problem) => problem.code)).toEqual(["missing-ledger-id"]);
  });

  it("fails a ledger id that no manifest references", () => {
    const problems = recordingWaiverProblems([KEPT], []);
    expect(problems.map((problem) => problem.code)).toEqual(["orphan-ledger-id"]);
  });

  it("fails both directions when a mutation drops the match", () => {
    const problems = recordingWaiverProblems([KEPT], refs(["other"]));
    expect(problems.map((problem) => problem.code).sort()).toEqual([
      "missing-ledger-id",
      "orphan-ledger-id",
    ]);
  });

  it("leaves route, journey, and recorded-deliveries entries off the ledger", () => {
    for (const manifest of BUILTIN_PROTOCOLS) {
      for (const entry of manifest.uncovered ?? []) {
        expect(entry.recordingWaiverId).toBeUndefined();
      }
    }
    const segment = BUILTIN_PROTOCOLS.find((manifest) => manifest.protocol === "segment");
    const legacy = segment?.senders.find((sender) => sender.id === "rn-legacy");
    expect(legacy?.pinnedLegacyReason).toContain("2.20");
  });
});
