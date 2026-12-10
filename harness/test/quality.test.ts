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
  type Action,
  attributedPersonIds,
  attributedScenario,
  buildScenario,
  CI_PERSONS,
  deliver,
  firstEdges,
  firstSendAtByMid,
  limitationCounts,
  predictedMixpanelActionTime,
  QUALITY_RENDERERS,
  QUESTIONS,
  type QualityRenderer,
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

// Issue #67: a phone handed over without an SDK reset, and backend events that carry both an
// anonymous ID and an account ID (the only source of `observed` edges).
describe("quality identity situations: no-reset handover and backend-observed links", () => {
  const byProtocol = (p: string) =>
    QUALITY_RENDERERS.find((r) => r.protocol === p) as QualityRenderer;
  const segment = byProtocol("segment");
  const posthog = byProtocol("posthog");
  const posthogV1 = byProtocol("posthog-v1");
  const mixpanel = byProtocol("mixpanel");
  const personOf = new Map(scenario.persons.map((p) => [p.id, p]));
  const personOfUser = new Map(scenario.persons.filter((p) => p.userId).map((p) => [p.userId, p]));
  const switches = scenario.actions.filter((a) => a.replacedUserId !== null);
  const backendBoth = scenario.actions.filter(
    (a) => a.device.type === "server" && a.anonymousId !== null && a.userId !== null,
  );
  /** Browsers whose only link to their account is a backend event carrying both IDs. */
  const serverOnlyAnons = (() => {
    const clientLinked = new Set(
      scenario.actions
        .filter((a) => a.kind === "identify" && a.device.type !== "server" && a.anonymousId)
        .map((a) => a.anonymousId),
    );
    return new Set(
      backendBoth.map((a) => a.anonymousId as string).filter((id) => !clientLinked.has(id)),
    );
  })();

  it("hands phones over without a reset: the next person's calls go out as the owner's until their login", () => {
    expect(switches.length).toBeGreaterThan(0);
    for (const login of switches) {
      const next = personOf.get(login.personId);
      const owner = personOfUser.get(login.replacedUserId as string);
      expect(login.kind).toBe("identify");
      expect(["ios", "android"]).toContain(login.device.type);
      expect(login.userId).toBe(next?.userId);
      expect(owner && owner !== next).toBe(true);
      const onPhone = scenario.actions.filter((a) => a.device.key === login.device.key);
      const before = onPhone.filter((a) => a.at < login.at);
      const after = onPhone.filter((a) => a.at > login.at);
      expect(before.length).toBeGreaterThan(0);
      expect(after.length).toBeGreaterThan(0);
      // The SDK kept the owner's account and anonymous ID: the owner's phone identified it first.
      for (const a of before) {
        expect(a.personId).toBe(next?.id);
        expect(a.userId).toBe(owner?.userId);
        expect(a.anonymousId).toBe(login.anonymousId);
      }
      for (const a of after) expect(a.userId).toBe(next?.userId);
      const ownerLink = scenario.actions.find(
        (a) =>
          a.kind === "identify" &&
          a.personId === owner?.id &&
          a.anonymousId === login.anonymousId &&
          a.replacedUserId === null,
      );
      expect(ownerLink).toBeDefined();
      // At least two days earlier, so no late offline delivery reorders the links.
      expect(login.at - (ownerLink?.at ?? 0)).toBeGreaterThan(2 * 86_400_000);
    }
  });

  it("has backend events carrying both IDs, some of them the browser's only link to its account", () => {
    expect(backendBoth.length).toBeGreaterThan(0);
    expect(backendBoth.every((a) => a.kind === "track")).toBe(true);
    expect(serverOnlyAnons.size).toBeGreaterThan(0);
    for (const anon of serverOnlyAnons) {
      const browser = scenario.actions.filter(
        (a) => a.anonymousId === anon && a.device.type === "web",
      );
      expect(browser.length).toBeGreaterThan(0);
      // The web app never learned the account: the browser stays anonymous.
      expect(browser.every((a) => a.userId === null)).toBe(true);
    }
  });

  it("renders the backend's anonymous ID only where the server SDK has a field for it", () => {
    const event = backendBoth.find((a) => a.name === "Account Created") as Action;
    const batch = { sendAt: event.at + 400, device: event.device, actions: [event], retry: false };
    const records = (renderer: QualityRenderer) => {
      const rendered = renderer.render(batch);
      return (Array.isArray(rendered) ? rendered : [rendered]).flatMap((r) => {
        const parsed = JSON.parse(decodeRenderedText(r)) as Record<string, unknown>;
        return (
          (parsed.batch as Record<string, unknown>[] | undefined) ??
          (Array.isArray(parsed) ? parsed : [parsed])
        );
      }) as Record<string, unknown>[];
    };
    // analytics-python: `track(user_id=..., anonymous_id=...)`.
    const seg = records(segment)[0];
    expect(seg?.userId).toBe(event.userId);
    expect(seg?.anonymousId).toBe(event.anonymousId);
    // mixpanel python: server-side identity management with `$device_id` and `$user_id`.
    const mp = records(mixpanel)[0]?.properties as Record<string, unknown>;
    expect(mp.mp_lib).toBe("python");
    expect(mp.$device_id).toBe(event.anonymousId);
    expect(mp.$user_id).toBe(event.userId);
    // posthog-python 7.x / posthog 8.x capture has no anonymous-ID field.
    for (const renderer of [posthog, posthogV1]) {
      const text = JSON.stringify(records(renderer));
      expect(text).not.toContain(event.anonymousId as string);
      expect(text).toContain(event.userId as string);
    }
    expect(segment.traits.serverAnonymousId).toBe(true);
    expect(mixpanel.traits.serverAnonymousId).toBe(true);
    expect(posthog.traits.serverAnonymousId ?? false).toBe(false);
    expect(posthogV1.traits.serverAnonymousId ?? false).toBe(false);
  });

  it("renders a no-reset login as each SDK sends it", () => {
    const login = switches[0] as Action;
    const batch = { sendAt: login.at + 1000, device: login.device, actions: [login], retry: false };
    const text = (renderer: QualityRenderer) => {
      const rendered = renderer.render(batch);
      return (Array.isArray(rendered) ? rendered : [rendered]).map(decodeRenderedText).join("\n");
    };
    // Mixpanel identify(B) sends the previous distinct ID (account A), which links nothing.
    const mp = decodeRenderedRecords(
      (mixpanel.render(batch) as RenderedRequest[])[0] as RenderedRequest,
    )[0]?.properties as Record<string, unknown>;
    expect(mp.$anon_distinct_id).toBe(login.replacedUserId);
    expect(mp.$identified_id).toBe(login.userId);
    // Segment and PostHog RN identify(B) keep the device's anonymous UUID (recorded).
    expect(text(segment)).toContain(`"anonymousId":"${login.anonymousId}"`);
    expect(text(posthog)).toContain(`"$anon_distinct_id":"${login.anonymousId}"`);
    expect(text(posthogV1)).toContain(`"$anon_distinct_id":"${login.anonymousId}"`);
  });

  it("predicts where each row lands: the owner for pre-login calls, a separate person for an unlinked browser on PostHog only", () => {
    for (const renderer of [segment, posthog, posthogV1, mixpanel]) {
      const attributed = attributedPersonIds(scenario, renderer.traits);
      for (const login of switches) {
        const owner = personOfUser.get(login.replacedUserId as string);
        for (const a of scenario.actions.filter(
          (x) => x.device.key === login.device.key && x.at < login.at,
        )) {
          expect(attributed.get(a.mid)).toBe(owner?.id);
        }
        expect(attributed.get(login.mid)).toBe(login.personId);
      }
      for (const a of scenario.actions) {
        if (!a.anonymousId || !serverOnlyAnons.has(a.anonymousId) || a.device.type === "server") {
          continue;
        }
        expect(attributed.get(a.mid)).toBe(
          renderer.traits.serverAnonymousId ? a.personId : `${a.personId}~${a.anonymousId}`,
        );
      }
      const counts = limitationCounts(scenario, renderer.traits);
      expect(counts.noResetCarryover).toBeGreaterThan(0);
      expect(counts.unlinked > 0).toBe(!renderer.traits.serverAnonymousId);
      // Everyone else's rows stay on themselves.
      const moved = scenario.actions.filter((a) => attributed.get(a.mid) !== a.personId).length;
      expect(moved).toBe(counts.noResetCarryover + counts.unlinked);
      const rewritten = attributedScenario(scenario, renderer.traits);
      expect(rewritten.truth).toBe(scenario);
      expect(rewritten.actions.map((a) => a.mid)).toEqual(scenario.actions.map((a) => a.mid));
    }
  });

  /**
   * Rows as a correct adapter stores them, by the documented rules: `distinct_id` is the account
   * ID when the SDK held one, else the device's anonymous ID; an identify links its anonymous
   * ID; a backend event with both IDs links them as `observed` where the protocol has a field
   * for it. (The Worker replay in apps/ingest/test/quality-scenario.test.ts checks the real one.)
   */
  function modelRows(renderer: QualityRenderer): { events: StoredEvent[]; edges: StoredEdge[] } {
    const events: StoredEvent[] = [];
    const edges: StoredEdge[] = [];
    const seen = new Set<string>();
    const anon = (id: string) =>
      renderer.traits.separateProfileAndGroupEndpoints ? `$device:${id}` : id;
    for (const a of scenario.actions) {
      const at = new Date(a.at).toISOString();
      events.push({
        project_id: renderer.projectId,
        event_id: a.mid,
        received_at: at,
        occurred_at: at,
        time_basis: "client",
        event_kind: a.kind,
        event_name: a.kind === "track" ? (a.name as string) : a.kind,
        distinct_id: a.userId ?? anon(a.anonymousId as string),
        platform: a.device.type,
        country_code: a.device.country,
        app_version:
          a.device.type === "ios" || a.device.type === "android" ? a.device.appVersion : null,
      });
      if (!a.anonymousId || !a.userId) continue;
      const client = a.device.type !== "server";
      if (client && a.kind === "identify") {
        // Mixpanel links nothing for an account-to-account identify.
        if (renderer.traits.separateProfileAndGroupEndpoints && a.replacedUserId) continue;
        edges.push({
          project_id: renderer.projectId,
          from_id: anon(a.anonymousId),
          to_id: a.userId,
          received_at: at,
          edge_type: "identify",
        });
      } else if (!client && renderer.traits.serverAnonymousId) {
        const key = `${a.anonymousId}|${a.userId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          project_id: renderer.projectId,
          from_id: anon(a.anonymousId),
          to_id: a.userId,
          received_at: at,
          edge_type: "observed",
        });
      }
    }
    return { events, edges };
  }
  const rowChecks = (
    renderer: QualityRenderer,
    rows: { events: StoredEvent[]; edges: StoredEdge[] },
  ) =>
    runRowChecks({
      scenario,
      renderer: { ...renderer, midOf: (row) => row.event_id },
      batches: deliver(scenario, renderer.delivery),
      ...rows,
      statuses: { "200": 1 },
      refused: {},
    });
  const outcome = (checks: ReturnType<typeof runRowChecks>, id: string) =>
    checks.find((c) => c.id === id)?.outcome;

  it.each([
    ["segment", true],
    ["posthog", false],
    ["posthog-v1", false],
    ["mixpanel", true],
  ] as const)(
    "%s: correct rows pass r12/r13, and r05-r08 differ from the truth only as predicted",
    (protocol, observed) => {
      const renderer = byProtocol(protocol);
      const rows = modelRows(renderer);
      const checks = rowChecks(renderer, rows);
      expect(outcome(checks, "r12")).toBe("PASS");
      expect(outcome(checks, "r13")).toBe("PASS");
      const r12 = checks.find((c) => c.id === "r12");
      expect(((r12?.want ?? {}) as { edges?: number }).edges ?? 0).toSatisfy((n: number) =>
        observed ? n > 0 : n === 0,
      );
      // The no-reset handover mixes the owner's account with the next person on every protocol.
      expect(outcome(checks, "r07")).toBe("KNOWN_GAP");
      expect(outcome(checks, "r08")).toBe("KNOWN_GAP");
      for (const id of ["r05", "r06", "r07", "r08"]) {
        expect(["PASS", "KNOWN_GAP"]).toContain(outcome(checks, id));
      }
      // r04 and r11 also need Mixpanel's /engage and /groups rows, which this model leaves out.
      const identityChecks = ["r03", "r05", "r06", "r07", "r08", "r09", "r10", "r12", "r13"];
      expect(
        checks
          .filter((c) => identityChecks.includes(c.id) && c.outcome === "FAIL")
          .map((c) => c.id),
      ).toEqual([]);
    },
  );

  it("fails r12 when an observed edge is lost, repeated, or invented", () => {
    const rows = modelRows(segment);
    const observedAt = rows.edges.findIndex((e) => e.edge_type === "observed");
    const lost = { ...rows, edges: rows.edges.filter((_, i) => i !== observedAt) };
    expect(outcome(rowChecks(segment, lost), "r12")).toBe("FAIL");
    const repeated = { ...rows, edges: [...rows.edges, rows.edges[observedAt] as StoredEdge] };
    expect(outcome(rowChecks(segment, repeated), "r12")).toBe("FAIL");
    const posthogRows = modelRows(posthog);
    const invented = {
      ...posthogRows,
      edges: [
        ...posthogRows.edges,
        { ...(rows.edges[observedAt] as StoredEdge), project_id: posthog.projectId },
      ],
    };
    expect(outcome(rowChecks(posthog, invented), "r12")).toBe("FAIL");
  });

  it("fails r13 (and does not excuse r08) when a row lands anywhere the prediction does not say", () => {
    for (const renderer of [segment, mixpanel]) {
      const rows = modelRows(renderer);
      // A row of a backend-linked browser moved onto another account.
      const victim = scenario.actions.find(
        (a) => a.device.type === "web" && a.anonymousId && serverOnlyAnons.has(a.anonymousId),
      ) as Action;
      const other = scenario.persons.find((p) => p.userId && p.id !== victim.personId);
      const events = rows.events.map((e) =>
        e.event_id === victim.mid ? { ...e, distinct_id: other?.userId as string } : e,
      );
      const checks = rowChecks(renderer, { ...rows, events });
      expect(outcome(checks, "r13")).toBe("FAIL");
      expect(outcome(checks, "r08")).toBe("FAIL");
    }
    // On PostHog the unlinked browser is predicted separate: merging it anyway is off-prediction.
    const rows = modelRows(posthog);
    const anon = [...serverOnlyAnons][0] as string;
    const owner = personOf.get(
      scenario.actions.find((a) => a.anonymousId === anon)?.personId as string,
    );
    const merged = {
      ...rows,
      edges: [
        ...rows.edges,
        {
          project_id: posthog.projectId,
          from_id: anon,
          to_id: owner?.userId as string,
          received_at: "2026-11-09T00:00:00.000Z",
          edge_type: "identify",
        },
      ],
    };
    expect(outcome(rowChecks(posthog, merged), "r13")).toBe("FAIL");
  });

  it("classifies a question answer as the truth (PASS), the exact identity prediction (KNOWN_GAP), or anything else (FAIL)", () => {
    let affected = 0;
    for (const renderer of [segment, posthog, posthogV1, mixpanel]) {
      const ctx = {
        protocol: renderer.protocol,
        projectId: renderer.projectId,
        scenario,
        traits: renderer.traits,
        batches: deliver(scenario, renderer.delivery),
      };
      const limited = { ...ctx, scenario: attributedScenario(scenario, renderer.traits) };
      for (const question of QUESTIONS) {
        const truth = question.expected(ctx);
        expect(classifyQuestionOutcome(question, ctx, { rows: truth }).outcome).toBe("PASS");
        const predicted = question.expected(limited);
        if (sameRows(predicted, truth)) continue;
        if (
          question.knownGap?.expectedUnderLimitation &&
          question.knownGap.protocols?.includes(renderer.protocol)
        )
          continue;
        affected++;
        const known = classifyQuestionOutcome(question, ctx, { rows: predicted });
        expect(known.outcome, `${renderer.protocol} ${question.id}`).toBe("KNOWN_GAP");
        expect(known.note).toContain("reset()");
        const wrong = predicted.map((row) => row.map((v) => (typeof v === "number" ? v + 1 : v)));
        expect(classifyQuestionOutcome(question, ctx, { rows: wrong }).outcome).toBe("FAIL");
      }
    }
    expect(affected).toBeGreaterThan(0);
  });

  it("q13 on Mixpanel: one extra fallback session per account-switching identify, and nothing else", () => {
    const q13 = QUESTIONS.find((q) => q.id === "q13");
    const ctx = {
      protocol: "mixpanel",
      projectId: mixpanel.projectId,
      scenario,
      traits: mixpanel.traits,
      batches: deliver(scenario, mixpanel.delivery),
    };
    if (!q13) throw new Error("q13 missing");
    const truth = q13.expected(ctx)[0]?.[0] as number;
    const bounded = q13.knownGap?.expectedUnderLimitation?.(ctx);
    expect(bounded).toEqual([[truth + switches.length]]);
    expect(classifyQuestionOutcome(q13, ctx, { rows: bounded ?? [] }).outcome).toBe("KNOWN_GAP");
    expect(
      classifyQuestionOutcome(q13, ctx, { rows: [[truth + switches.length + 1]] }).outcome,
    ).toBe("FAIL");
    // Segment uses the same fallback but sends the anonymous ID on every row.
    const segCtx = {
      ...ctx,
      protocol: "segment",
      projectId: segment.projectId,
      traits: segment.traits,
    };
    expect(classifyQuestionOutcome(q13, segCtx, { rows: bounded ?? [] }).outcome).toBe("FAIL");
  });
});
