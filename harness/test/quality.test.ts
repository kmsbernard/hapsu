import { describe, expect, it } from "vitest";
import recordedWebEngage from "../../fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-10.json" with {
  type: "json",
};
import recordedWebGroup from "../../fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-12.json" with {
  type: "json",
};
import { classifyQuestionOutcome, computeQualityExitCode } from "../cli/quality.ts";
import { base64ToBytes, bytesToUtf8 } from "../core/index.ts";
import {
  buildScenario,
  CI_PERSONS,
  deliver,
  firstEdges,
  firstSendAtByMid,
  predictedMixpanelActionTime,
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

  it("reports FAIL (not KNOWN_GAP) when an unskewed web /track row is mutated to +60s and time_basis='received'", () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;
    const webTrack = scenario.actions.find(
      (a) =>
        a.kind === "track" && a.device.clockSkewMs === 0 && !a.offline && a.device.type === "web",
    );
    expect(webTrack).toBeDefined();
    if (!webTrack) return;

    const mutatedAt = new Date(webTrack.at + 60_000).toISOString();
    const mutatedRow: StoredEvent = {
      project_id: mixpanel.projectId,
      event_id: webTrack.mid,
      received_at: mutatedAt,
      occurred_at: mutatedAt,
      time_basis: "received",
      event_kind: "track",
      event_name: webTrack.name ?? "track",
      distinct_id: webTrack.userId ?? `$device:${webTrack.anonymousId}`,
      platform: "web",
      country_code: webTrack.device.country,
      app_version: null,
    };
    const subScenario = { ...scenario, actions: [webTrack] };
    const checks = runRowChecks({
      scenario: subScenario,
      renderer: mixpanel,
      events: [mutatedRow],
      edges: [],
      statuses: { "200": 1 },
      refused: {},
    });
    const r09 = checks.find((c) => c.id === "r09");
    expect(r09?.outcome).toBe("FAIL");
    expect(r09?.ok).toBe(false);
    expect(
      computeQualityExitCode([
        {
          protocol: "mixpanel",
          persons: CI_PERSONS,
          requests: 1,
          rowChecks: checks,
          questions: [],
        },
      ]),
    ).toBe(1);
  });

  it("reports FAIL (not KNOWN_GAP) on r09 and r10 when a skewed device row shifts -100 days (unrelated to its simulated skew)", () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;
    const skewedAction = scenario.actions.find(
      (a) => a.kind === "track" && a.device.clockSkewMs < 0,
    );
    expect(skewedAction).toBeDefined();
    if (!skewedAction) return;

    const subScenario = { ...scenario, actions: [skewedAction] };
    const batches = deliver(subScenario, mixpanel.delivery);
    const sendAt = firstSendAtByMid(batches).get(skewedAction.mid) ?? skewedAction.at + 1000;
    const predicted = predictedMixpanelActionTime(skewedAction, sendAt);

    // Positive contrast: the exact predicted skewed timestamp is classified as KNOWN_GAP.
    const validSkewRow: StoredEvent = {
      project_id: mixpanel.projectId,
      event_id: `h1:${skewedAction.mid}`,
      received_at: new Date(sendAt).toISOString(),
      occurred_at: new Date(predicted.occurredAt).toISOString(),
      time_basis: predicted.timeBasis,
      event_kind: "track",
      event_name: skewedAction.name ?? "track",
      distinct_id: skewedAction.userId ?? `$device:${skewedAction.anonymousId}`,
      platform: skewedAction.device.type,
      country_code: skewedAction.device.country,
      app_version: skewedAction.device.appVersion,
      properties: { hapsu_mid: skewedAction.mid },
    };
    const validChecks = runRowChecks({
      scenario: subScenario,
      renderer: mixpanel,
      batches,
      events: [validSkewRow],
      edges: [],
      statuses: { "200": 1 },
      refused: {},
    });
    expect(validChecks.find((c) => c.id === "r09")?.outcome).toBe("KNOWN_GAP");

    // Fault injection: shift the same skewed action by -100 days (unrelated to its simulated skew).
    const corruptedRow: StoredEvent = {
      ...validSkewRow,
      occurred_at: new Date(skewedAction.at - 100 * 86_400_000).toISOString(),
      time_basis: "client",
    };
    const corruptedChecks = runRowChecks({
      scenario: subScenario,
      renderer: mixpanel,
      batches,
      events: [corruptedRow],
      edges: [],
      statuses: { "200": 1 },
      refused: {},
    });
    expect(corruptedChecks.find((c) => c.id === "r09")?.outcome).toBe("FAIL");
    expect(corruptedChecks.find((c) => c.id === "r10")?.outcome).toBe("FAIL");
    expect(
      computeQualityExitCode([
        {
          protocol: "mixpanel",
          persons: CI_PERSONS,
          requests: 1,
          rowChecks: corruptedChecks,
          questions: [],
        },
      ]),
    ).toBe(1);
  });

  it("reports FAIL (not KNOWN_GAP) on r04, q01, q14 and non-zero exit when unscheduled extra r1: web group rows are appended (1 or 500 copies)", () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;
    const webGroup = scenario.actions.find(
      (a) =>
        a.device.type === "web" &&
        a.kind === "group" &&
        a.groupId !== null &&
        Object.keys(a.traits).length > 0,
    );
    expect(webGroup).toBeDefined();
    if (!webGroup) return;

    const subScenario = { ...scenario, actions: [webGroup] };
    const singleBatch = [
      {
        sendAt: webGroup.at + 3000,
        device: webGroup.device,
        actions: [webGroup],
        retry: false,
      },
    ];
    const sendIso = new Date(webGroup.at + 3000).toISOString();
    const engageRow: StoredEvent = {
      project_id: mixpanel.projectId,
      event_id: "r1:00000000-0000-4000-8000-000000000001",
      received_at: sendIso,
      occurred_at: sendIso,
      time_basis: "received",
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: webGroup.userId ?? `$device:${webGroup.anonymousId}`,
      platform: "unknown",
      country_code: null,
      app_version: null,
      traits: { company: [webGroup.groupId], hapsu_mid: webGroup.mid },
    };
    const groupRow: StoredEvent = {
      project_id: mixpanel.projectId,
      event_id: "r1:00000000-0000-4000-8000-000000000002",
      received_at: sendIso,
      occurred_at: sendIso,
      time_basis: "received",
      event_kind: "group",
      event_name: "$groupidentify",
      distinct_id: `$group:${JSON.stringify(["company", webGroup.groupId])}`,
      platform: "unknown",
      country_code: null,
      app_version: null,
      traits: { ...webGroup.traits },
    };

    for (const extraCount of [1, 500]) {
      const extraCopies: StoredEvent[] = Array.from({ length: extraCount }, (_, i) => ({
        ...groupRow,
        event_id: `r1:extra-${String(i + 1).padStart(4, "0")}`,
      }));
      const checks = runRowChecks({
        scenario: subScenario,
        renderer: mixpanel,
        batches: singleBatch,
        events: [engageRow, groupRow, ...extraCopies],
        edges: [],
        statuses: { "200": 1 },
        refused: {},
      });
      const r04 = checks.find((c) => c.id === "r04");
      expect(r04?.outcome, `extra=${extraCount}`).toBe("FAIL");
      expect(r04?.ok, `extra=${extraCount}`).toBe(false);

      const ctx = {
        protocol: "mixpanel",
        projectId: mixpanel.projectId,
        scenario: subScenario,
        traits: mixpanel.traits,
        batches: singleBatch,
      };
      const q01 = QUESTIONS.find((q) => q.id === "q01");
      const q14 = QUESTIONS.find((q) => q.id === "q14");
      expect(q01).toBeDefined();
      expect(q14).toBeDefined();
      if (!q01 || !q14) return;

      const q01Outcome = classifyQuestionOutcome(q01, ctx, { rows: [[2 + extraCount]] });
      const q14Outcome = classifyQuestionOutcome(q14, ctx, { rows: [["unknown", 2 + extraCount]] });
      expect(q01Outcome.outcome, `q01 extra=${extraCount}`).toBe("FAIL");
      expect(q14Outcome.outcome, `q14 extra=${extraCount}`).toBe("FAIL");
      expect(
        computeQualityExitCode([
          {
            protocol: "mixpanel",
            persons: CI_PERSONS,
            requests: 1,
            rowChecks: checks,
            questions: [q01Outcome, q14Outcome],
          },
        ]),
      ).toBe(1);
    }
  });

  it("reports FAIL (not KNOWN_GAP) and non-zero exit when q03 returns an arbitrary wrong SQL answer [['1900-01-01', 999999]]", () => {
    const mixpanel = QUALITY_RENDERERS.find((r) => r.protocol === "mixpanel");
    expect(mixpanel).toBeDefined();
    if (!mixpanel) return;
    const q03 = QUESTIONS.find((q) => q.id === "q03");
    expect(q03).toBeDefined();
    if (!q03) return;

    const batches = deliver(scenario, mixpanel.delivery);
    const ctx = {
      protocol: "mixpanel",
      projectId: mixpanel.projectId,
      scenario,
      traits: mixpanel.traits,
      batches,
    };

    // Positive contrast: the exact constrained §6.3 prediction is classified as KNOWN_GAP.
    const constrainedRows = q03.knownGap?.expectedUnderLimitation?.(ctx);
    expect(constrainedRows).toBeDefined();
    if (!constrainedRows) return;
    const boundedOutcome = classifyQuestionOutcome(q03, ctx, { rows: constrainedRows });
    expect(boundedOutcome.outcome).toBe("KNOWN_GAP");
    expect(
      computeQualityExitCode([
        {
          protocol: "mixpanel",
          persons: CI_PERSONS,
          requests: 1,
          rowChecks: [],
          questions: [boundedOutcome],
        },
      ]),
    ).toBe(0);

    // Fault injection: arbitrary wrong successful SQL answer must FAIL with exit code 1.
    const nonsenseOutcome = classifyQuestionOutcome(q03, ctx, { rows: [["1900-01-01", 999999]] });
    expect(nonsenseOutcome.outcome).toBe("FAIL");
    expect(
      computeQualityExitCode([
        {
          protocol: "mixpanel",
          persons: CI_PERSONS,
          requests: 1,
          rowChecks: [],
          questions: [nonsenseOutcome],
        },
      ]),
    ).toBe(1);
  });
});
