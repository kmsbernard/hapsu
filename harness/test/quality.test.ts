import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToUtf8 } from "../core/index.ts";
import {
  buildScenario,
  CI_PERSONS,
  deliver,
  firstEdges,
  QUALITY_RENDERERS,
  QUESTIONS,
  type RenderedRequest,
  type StoredEdge,
  sameRows,
} from "../quality/index.ts";

function decodeRenderedText(request: RenderedRequest): string {
  if (typeof request.body !== "string") return JSON.stringify(request.body);
  const data = new URLSearchParams(request.body).get("data");
  if (data === null) return request.body;
  const trimmed = data.trim();
  return trimmed.startsWith("[") || trimmed.startsWith("{")
    ? trimmed
    : bytesToUtf8(base64ToBytes(trimmed));
}

// The population every-commit CI replays: the hard cases must exist in it.
const scenario = buildScenario({ persons: CI_PERSONS });

describe("quality scenario", () => {
  it("is the same for the same seed and differs for another", () => {
    const again = buildScenario({ persons: CI_PERSONS });
    expect(JSON.stringify(again.actions)).toBe(JSON.stringify(scenario.actions));
    const other = buildScenario({ persons: CI_PERSONS, seed: 7 });
    expect(JSON.stringify(other.actions)).not.toBe(JSON.stringify(scenario.actions));
  });

  it("contains the situations the checks are about", () => {
    const { actions, persons } = scenario;
    expect(new Set(actions.map((a) => a.mid)).size).toBe(actions.length);
    expect(actions.every((a) => a.at >= scenario.startMs && a.at < scenario.endMs)).toBe(true);
    const types = new Set(actions.map((a) => a.device.type));
    expect([...types].sort()).toEqual(["android", "ios", "server", "web"]);
    // Anonymous use before an account exists, and accounts seen on more than one device.
    expect(actions.some((a) => a.userId === null && a.device.type !== "server")).toBe(true);
    const devices = new Map<string, Set<string>>();
    for (const a of actions) {
      if (a.anonymousId) {
        devices.set(a.personId, (devices.get(a.personId) ?? new Set()).add(a.anonymousId));
      }
    }
    expect([...devices.values()].some((ids) => ids.size > 1)).toBe(true);
    expect(actions.some((a) => a.offline)).toBe(true);
    expect(actions.some((a) => a.device.clockSkewMs > 0)).toBe(true);
    expect(actions.some((a) => a.device.clockSkewMs < 0)).toBe(true);
    expect(actions.some((a) => a.device.key.includes("handover"))).toBe(true);
    expect(actions.some((a) => a.device.type === "server" && a.kind === "identify")).toBe(true);
    expect(actions.some((a) => a.name === "Subscription Cancelled")).toBe(true);
    expect(persons.some((p) => p.userId === null)).toBe(true);
    expect(persons.some((p) => p.plan === "pro")).toBe(true);
    expect(persons.some((p) => p.company !== null)).toBe(true);
  });
});

describe.each(QUALITY_RENDERERS.map((r) => [r.protocol, r] as const))(
  "%s renderer",
  (_p, renderer) => {
    const batches = deliver(scenario, renderer.delivery);

    it("delivers every call, in send order, retries included", () => {
      const delivered = new Set(batches.flatMap((b) => b.actions.map((a) => a.mid)));
      expect(delivered.size).toBe(scenario.actions.length);
      expect(batches.every((b, i) => i === 0 || b.sendAt >= (batches[i - 1]?.sendAt ?? 0))).toBe(
        true,
      );
      expect(batches.some((b) => b.retry)).toBe(true);
    });

    it("gives each event an ID that ends with its call's mid", () => {
      for (const batch of batches.slice(0, 200)) {
        const rendered = renderer.render(batch);
        const requests = Array.isArray(rendered) ? rendered : [rendered];
        const body = requests.map(decodeRenderedText).join("\n");
        for (const action of batch.actions) expect(body).toContain(`${action.mid}"`);
      }
    });

    it("has an expectation for every question", () => {
      const ctx = {
        protocol: renderer.protocol,
        projectId: renderer.projectId,
        scenario,
        traits: renderer.traits,
      };
      for (const question of QUESTIONS) {
        expect(question.sql(ctx)).toContain(renderer.projectId);
        expect(question.expected(ctx).length, question.id).toBeGreaterThan(0);
      }
    });
  },
);

describe("comparison helpers", () => {
  it("sameRows ignores row order and float noise, not values", () => {
    expect(
      sameRows(
        [
          ["a", 1],
          ["b", 2.0000000001],
        ],
        [
          ["b", 2],
          ["a", 1],
        ],
      ),
    ).toBe(true);
    expect(sameRows([["a", 1]], [["a", 2]])).toBe(false);
    expect(
      sameRows(
        [["a", 1]],
        [
          ["a", 1],
          ["b", 1],
        ],
      ),
    ).toBe(false);
  });

  it("firstEdges keeps the earliest link and never follows a user-to-user link", () => {
    const edge = (from_id: string, to_id: string, received_at: string, edge_type = "identify") =>
      ({ project_id: "p", from_id, to_id, received_at, edge_type }) as StoredEdge;
    const merged = firstEdges([
      edge("anon-1", "user-b", "2026-11-10T00:00:00Z"),
      edge("anon-1", "user-a", "2026-11-09T00:00:00Z"),
      edge("user-a", "user-b", "2026-11-09T00:00:00Z"),
      edge("anon-2", "user-c", "2026-11-09T00:00:00Z", "alias"),
    ]);
    expect([...merged]).toEqual([["anon-1", "user-a"]]);
  });
});
