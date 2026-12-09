import { describe, expect, it } from "vitest";
import type { LiveGraphIssue } from "../src/issue-audit.ts";
import { computeUnblockActions, targetStateAfterUnblock } from "../src/issue-unblock.ts";

function blockedIssue(
  number: number,
  labels: readonly string[],
  blockedBy: readonly { number: number; state: "OPEN" | "CLOSED" }[],
  state: "OPEN" | "CLOSED" = "OPEN",
): LiveGraphIssue {
  return { number, state, labels, blockedBy };
}

describe("issue auto-unblock", () => {
  it.each([
    [["kind:task", "state:blocked", "actor:implementer"], "state:ready"],
    [["kind:task", "state:blocked", "actor:mac"], "state:ready"],
    [["kind:task", "state:blocked", "actor:pm"], "state:ready"],
    [["kind:task", "state:blocked", "actor:human"], "state:needs-human"],
    [["kind:task", "state:blocked", "actor:human", "gate"], "state:needs-human"],
    [["kind:decision", "state:blocked", "actor:pm"], "state:needs-human"],
  ] as const)("maps %j -> %s", (labels, expected) => {
    expect(targetStateAfterUnblock(labels)).toBe(expected);
  });

  it("unblocks only open state:blocked issues whose blockers are all closed", () => {
    const candidates: LiveGraphIssue[] = [
      // All blockers closed -> ready
      blockedIssue(
        60,
        ["kind:task", "state:blocked", "actor:implementer"],
        [
          { number: 58, state: "CLOSED" },
          { number: 124, state: "CLOSED" },
        ],
      ),
      // Human gate with all blockers closed -> needs-human
      blockedIssue(
        107,
        ["kind:task", "state:blocked", "actor:human", "gate"],
        [
          { number: 52, state: "CLOSED" },
          { number: 57, state: "CLOSED" },
        ],
      ),
      // Still has an open blocker -> stays blocked
      blockedIssue(
        124,
        ["kind:task", "state:blocked", "actor:implementer"],
        [
          { number: 58, state: "CLOSED" },
          { number: 59, state: "OPEN" },
        ],
      ),
      // Already ready -> ignored
      blockedIssue(
        56,
        ["kind:task", "state:ready", "actor:implementer"],
        [{ number: 55, state: "CLOSED" }],
      ),
      // Closed issue -> ignored
      blockedIssue(
        99,
        ["kind:task", "state:blocked", "actor:implementer"],
        [{ number: 58, state: "CLOSED" }],
        "CLOSED",
      ),
    ];

    const actions = computeUnblockActions(candidates, 124);
    expect(actions).toEqual([
      {
        issue: 60,
        removeLabel: "state:blocked",
        addLabel: "state:ready",
        comment:
          "Blocker #124 closed and no open blockers remain. Automatically moved from `state:blocked` to `state:ready`.",
      },
      {
        issue: 107,
        removeLabel: "state:blocked",
        addLabel: "state:needs-human",
        comment:
          "Blocker #124 closed and no open blockers remain. Automatically moved from `state:blocked` to `state:needs-human`.",
      },
    ]);
  });
});
