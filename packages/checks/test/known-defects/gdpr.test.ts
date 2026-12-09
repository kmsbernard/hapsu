/**
 * GDPR shared-anonymous-ID pins.
 *
 * The work-plan bullet has no task id. It describes two outcomes of the deletion predicate:
 * erasing A then B does not delete d's user_id IS NULL events, and erasing B then A does;
 * a carried sole ID whose edges are already gone, and which a new account links before the
 * open partition closes, is neither deleted nor tombstoned.
 *
 * Both are pinned on resolve_targets, events_match, and edges_actions. That is the code the
 * weekly job uses to decide the rows. Reproducing it does not need the Iceberg catalog or a
 * live instance. The human has not chosen which consistent outcome the shared-device rule
 * should promise, so the order pin asserts only that the two orders agree, and the carried
 * pin asserts only that the ID is still deleted or tombstoned.
 *
 * test_carried_resolution_survives_deleted_edges_but_not_new_links currently expects the drop.
 * This pin does not change that test.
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

interface Probe {
  readonly erase_a_then_b: Erasure;
  readonly erase_b_then_a: Erasure;
  readonly carried: Carried;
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

  it.fails("gdpr-shared-anon-order", () => {
    expect(probe.erase_a_then_b).toEqual(probe.erase_b_then_a);
  });

  it.fails("gdpr-carried-anon-relink", () => {
    const carried = probe.carried;
    expect(carried.in_anonymous_ids || carried.in_conflicts || carried.event_deleted).toBe(true);
  });
});
