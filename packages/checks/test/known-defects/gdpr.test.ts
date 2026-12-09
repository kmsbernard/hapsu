/**
 * GDPR shared-anonymous-ID regression tests (issue #78).
 *
 * Verifies the finalized conservative shared-device erasure rules on resolve_targets,
 * events_match, and edges_actions:
 * 1. Erasing the two owners of a shared anonymous ID in either order (A then B, or B then A)
 *    produces identical deterministic outcomes: shared user_id IS NULL events are preserved
 *    and both erased owners' edges are tombstoned.
 * 2. A carried sole anonymous ID stays sticky in anonymous_ids even if a new account links it
 *    before the open partition closes, so deferred user_id IS NULL rows are deleted and never
 *    pass to the new account.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../repo.ts";

interface Erasure {
  readonly event_deleted: boolean;
  readonly remaining: readonly string[];
}

interface Carried {
  readonly in_anonymous_ids: boolean;
  readonly in_conflicts: boolean;
  readonly event_deleted: boolean;
}

interface AliasSuite {
  readonly erase_a_then_b: Erasure;
  readonly erase_b_then_a: Erasure;
  readonly erase_together: Erasure;
}

interface Probe {
  readonly erase_a_then_b: Erasure;
  readonly erase_b_then_a: Erasure;
  readonly forward_alias: AliasSuite;
  readonly reverse_alias: AliasSuite;
  readonly carried: Carried;
  readonly carried_promoted_to_user_id: Carried;
}

function runProbe(): Probe {
  const result = spawnSync(
    "uv",
    [
      "run",
      "--project",
      "apps/jobs/container",
      "--frozen",
      "python",
      "apps/jobs/container/tests/known_defect_gdpr_probe.py",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    throw new Error("gdpr probe could not run: uv is not on PATH");
  }
  if (result.status !== 0) {
    throw new Error(`gdpr probe exited ${result.status}: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout) as Probe;
}

const probe = runProbe();

describe("GDPR shared anonymous ID", () => {
  it("runs the predicate for both orders and the carried relink", () => {
    for (const erasure of [probe.erase_a_then_b, probe.erase_b_then_a]) {
      expect(typeof erasure.event_deleted).toBe("boolean");
      expect(Array.isArray(erasure.remaining)).toBe(true);
    }
    expect(typeof probe.carried.in_anonymous_ids).toBe("boolean");
    expect(typeof probe.carried.in_conflicts).toBe("boolean");
    expect(typeof probe.carried.event_deleted).toBe("boolean");
  });

  it("gdpr-shared-anon-order: erasing shared owners in either order preserves NULL rows and tombstones both edges", () => {
    expect(probe.erase_a_then_b).toEqual({
      event_deleted: false,
      remaining: ["tombstone", "tombstone"],
    });
    expect(probe.erase_b_then_a).toEqual(probe.erase_a_then_b);
  });

  it("gdpr-shared-anon-order: forward and reverse alias orientations are order-independent", () => {
    const expectedForward = {
      event_deleted: false,
      remaining: ["d->tombstone:alias", "d->tombstone:identify"],
    };
    expect(probe.forward_alias.erase_a_then_b).toEqual(expectedForward);
    expect(probe.forward_alias.erase_b_then_a).toEqual(expectedForward);
    expect(probe.forward_alias.erase_together).toEqual(expectedForward);

    const expectedReverse = {
      event_deleted: false,
      remaining: ["d->tombstone:identify", "tombstone->d:alias"],
    };
    expect(probe.reverse_alias.erase_a_then_b).toEqual(expectedReverse);
    expect(probe.reverse_alias.erase_b_then_a).toEqual(expectedReverse);
    expect(probe.reverse_alias.erase_together).toEqual(expectedReverse);
  });

  it("gdpr-carried-anon-relink: carried sole anonymous ID stays sticky across relink and incoming identify", () => {
    const expected = {
      in_anonymous_ids: true,
      in_conflicts: false,
      event_deleted: true,
    };
    expect(probe.carried).toEqual(expected);
    expect(probe.carried_promoted_to_user_id).toEqual(expected);
  });
});
