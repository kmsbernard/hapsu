import { describe, expect, it } from "vitest";
import recordedWebEngage from "../../fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-10.json" with {
  type: "json",
};
import recordedWebGroup from "../../fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-12.json" with {
  type: "json",
};
import { base64ToBytes, bytesToUtf8 } from "../core/index.ts";
import {
  buildScenario,
  CI_PERSONS,
  deliver,
  firstEdges,
  QUALITY_RENDERERS,
  QUESTIONS,
  type RenderedRequest,
  runRowChecks,
  type StoredEdge,
  type StoredEvent,
  sameRows,
} from "../quality/index.ts";

function decodeRenderedRecords(request: RenderedRequest): Record<string, unknown>[] {
  const parsed = JSON.parse(decodeRenderedText(request)) as unknown;
  return Array.isArray(parsed)
    ? (parsed as Record<string, unknown>[])
    : [parsed as Record<string, unknown>];
}

function decodeFixtureRecords(fixture: {
  request: { body_base64: string };
}): Record<string, unknown>[] {
  const raw = bytesToUtf8(base64ToBytes(fixture.request.body_base64));
  const data = new URLSearchParams(raw).get("data") ?? raw;
  const trimmed = data.trim();
  const text =
    trimmed.startsWith("[") || trimmed.startsWith("{")
      ? trimmed
      : bytesToUtf8(base64ToBytes(trimmed));
  const parsed = JSON.parse(text) as unknown;
  return Array.isArray(parsed)
    ? (parsed as Record<string, unknown>[])
    : [parsed as Record<string, unknown>];
}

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

describe("Mixpanel quality renderer wire fidelity & time oracle regression", () => {
  it("matches recorded Web 2.87.0 /engage and /groups wire shapes by omitting $time and $insert_id", () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;

    const recordedEngage = decodeFixtureRecords(recordedWebEngage).find((r) =>
      Object.hasOwn(r, "$set"),
    );
    const recordedGroup = decodeFixtureRecords(recordedWebGroup)[0];
    expect(recordedEngage).toBeDefined();
    expect(recordedGroup).toBeDefined();
    expect(recordedEngage).not.toHaveProperty("$time");
    expect(recordedEngage).not.toHaveProperty("$insert_id");
    expect(recordedGroup).not.toHaveProperty("$time");
    expect(recordedGroup).not.toHaveProperty("$insert_id");

    const batches = deliver(scenario, mixpanel.delivery);
    const webBatchWithIdentifyAndGroup = batches.find(
      (b) =>
        b.device.type === "web" &&
        b.actions.some((a) => a.kind === "identify" && Object.keys(a.traits).length > 0) &&
        b.actions.some((a) => a.kind === "group" && Object.keys(a.traits).length > 0),
    );
    expect(webBatchWithIdentifyAndGroup).toBeDefined();
    if (!webBatchWithIdentifyAndGroup) return;

    const rendered = mixpanel.render(webBatchWithIdentifyAndGroup);
    const requests = Array.isArray(rendered) ? rendered : [rendered];
    const engageReq = requests.find((r) => r.path.startsWith("/engage"));
    const groupReq = requests.find((r) => r.path.startsWith("/groups"));
    expect(engageReq).toBeDefined();
    expect(groupReq).toBeDefined();
    if (!engageReq || !groupReq) return;

    const renderedEngageRecords = decodeRenderedRecords(engageReq);
    const renderedGroupRecords = decodeRenderedRecords(groupReq);
    expect(renderedEngageRecords.length).toBeGreaterThan(0);
    expect(renderedGroupRecords.length).toBeGreaterThan(0);

    for (const rec of renderedEngageRecords) {
      expect(rec).toHaveProperty("$token");
      expect(rec).toHaveProperty("$distinct_id");
      expect(rec).toHaveProperty("$device_id");
      expect(rec).toHaveProperty("$user_id");
      expect(rec).toHaveProperty("$set");
      expect(rec).not.toHaveProperty("$time");
      expect(rec).not.toHaveProperty("$insert_id");
    }
    for (const rec of renderedGroupRecords) {
      expect(rec).toHaveProperty("$token");
      expect(rec).toHaveProperty("$group_key", "company");
      expect(rec).toHaveProperty("$group_id");
      expect(rec).toHaveProperty("$set");
      expect(rec).not.toHaveProperty("$time");
      expect(rec).not.toHaveProperty("$insert_id");
    }
  });

  it("reports FAIL (not KNOWN_GAP) if an unskewed ordinary event drifts > 5s from true time on Mixpanel", () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;
    const ordinaryAction = scenario.actions.find(
      (a) =>
        a.kind === "track" && a.device.clockSkewMs === 0 && !a.offline && a.device.type === "web",
    );
    expect(ordinaryAction).toBeDefined();
    if (!ordinaryAction) return;

    const driftedRow: StoredEvent = {
      project_id: mixpanel.projectId,
      event_id: ordinaryAction.mid,
      received_at: new Date(ordinaryAction.at + 1000).toISOString(),
      occurred_at: new Date(ordinaryAction.at + 60_000).toISOString(),
      time_basis: "client",
      event_kind: "track",
      event_name: ordinaryAction.name ?? "track",
      distinct_id: ordinaryAction.userId ?? `$device:${ordinaryAction.anonymousId}`,
      platform: "web",
      country_code: ordinaryAction.device.country,
      app_version: null,
    };
    const checks = runRowChecks({
      scenario: { ...scenario, actions: [ordinaryAction] },
      renderer: mixpanel,
      events: [driftedRow],
      edges: [],
      statuses: { "200": 1 },
      refused: {},
    });
    const r09 = checks.find((c) => c.id === "r09");
    expect(r09?.outcome).toBe("FAIL");
    expect(r09?.ok).toBe(false);
  });
});
