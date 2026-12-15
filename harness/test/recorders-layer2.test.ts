import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createLocalTlsCert,
  discoverPythonDrivers,
  startControlServer,
} from "../../apps/ingest/contract/run.ts";
import {
  discoverWebSenders,
  parseWebRecorderArgs,
  reconcileWebJourneyFiles,
  takePlannedFault,
  type WebPlannedFault,
} from "../../harness/recorders/web/helpers.mjs";
import {
  type Call,
  checkLayer2CallFacts,
  type ProtocolHarness,
  type Sender,
} from "../core/index.ts";
import { segmentManifest } from "../protocols/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const CLIENT_SENDER: Sender = {
  id: "web",
  kind: "sdk",
  class: "client",
  runtime: "web-playwright",
  version: "1.0.0",
  reportsAs: ["web"],
  automated: true,
  transport: "http",
  steps: ["track", "identify", "page", "alias"],
};

describe("H2a Layer 2 call facts (§7.2)", () => {
  it("matches marked calls in properties/traits, collapses duplicate event_id, counts unclaimed rows, and checks edges", () => {
    const calls: readonly Call[] = [
      { marker: "step#1", kind: "track", name: "Order Completed", user: "u-1" },
      { marker: "step#2", kind: "group", user: "u-1" },
      { kind: "identify", user: "u-1", edge: true },
      { kind: "flush" }, // lifecycle verb ignored
    ];
    const events = [
      {
        event_id: "e-1",
        event_kind: "track",
        event_name: "Order Completed",
        distinct_id: "u-1",
        properties: { hapsu_step: "step#1" },
      },
      // Duplicate event_id should collapse to 1 row.
      {
        event_id: "e-1",
        event_kind: "track",
        event_name: "Order Completed",
        distinct_id: "u-1",
        properties: { hapsu_step: "step#1" },
      },
      {
        event_id: "e-2",
        event_kind: "group",
        event_name: "$groupidentify",
        distinct_id: "u-1",
        traits: { hapsu_step: "step#2" },
      },
      {
        event_id: "e-3",
        event_kind: "identify",
        event_name: "$identify",
        distinct_id: "u-1",
        user_id: "u-1",
      },
      // Unclaimed SDK lifecycle event is allowed.
      {
        event_id: "e-lifecycle",
        event_kind: "track",
        event_name: "Application Opened",
        distinct_id: "u-1",
      },
    ];
    const edges = [{ from_id: "anon-1", to_id: "u-1", edge_type: "identify" }];

    const res = checkLayer2CallFacts({
      scenarioId: "journey",
      protocol: "test",
      sender: CLIENT_SENDER,
      calls,
      events,
      identityEdges: edges,
    });
    expect(res.failures).toEqual([]);
    expect(res.matchedCalls).toBe(3);
    expect(res.unclaimedRows).toBe(1);
  });

  it("catches duplicate markers, wrong event_name/event_kind/user, missing edges, and unexpected discarded rows", () => {
    const res = checkLayer2CallFacts({
      scenarioId: "broken",
      protocol: "test",
      sender: CLIENT_SENDER,
      calls: [
        { marker: "dup#1", kind: "track", name: "Buy" },
        { marker: "bad#2", kind: "track", name: "Expected Name", user: "u-expected" },
        { kind: "identify", user: "u-missing-edge", edge: true },
        { kind: "track", name: "TEST", discarded: true },
      ],
      events: [
        {
          event_id: "a",
          event_kind: "track",
          event_name: "Buy",
          properties: { hapsu_step: "dup#1" },
        },
        {
          event_id: "b",
          event_kind: "track",
          event_name: "Buy",
          properties: { hapsu_step: "dup#1" },
        },
        {
          event_id: "c",
          event_kind: "page",
          event_name: "Wrong Name",
          distinct_id: "u-wrong",
          properties: { hapsu_step: "bad#2" },
        },
        {
          event_id: "d",
          event_kind: "identify",
          event_name: "$identify",
          distinct_id: "u-missing-edge",
        },
        { event_id: "e", event_kind: "track", event_name: "TEST", distinct_id: "x" },
      ],
      identityEdges: [],
    });

    const keys = res.failures.map((f) => f.groupKey);
    expect(keys).toContain("call_fact:duplicate_marker");
    expect(keys).toContain("call_fact:event_kind");
    expect(keys).toContain("call_fact:event_name");
    expect(keys).toContain("call_fact:user_mismatch");
    expect(keys).toContain("edge_fact:missing_edge");
    expect(keys).toContain("call_fact:unexpected_discarded_row");
  });

  it("matches custom steps (e.g. set_profile) by marker alone (§6.3, B2) and rejects degenerate calls (N4)", () => {
    const customOk = checkLayer2CallFacts({
      scenarioId: "custom-step",
      protocol: "test",
      sender: CLIENT_SENDER,
      calls: [{ marker: "custom#1", kind: "set_profile", user: "u-1" }],
      events: [
        {
          event_id: "e-custom",
          event_kind: "identify",
          event_name: "$set",
          distinct_id: "u-1",
          traits: { hapsu_step: "custom#1" },
        },
      ],
      identityEdges: [],
    });
    expect(customOk.failures).toEqual([]);
    expect(customOk.matchedCalls).toBe(1);

    // Empty calls file fails.
    const emptyRes = checkLayer2CallFacts({
      scenarioId: "empty",
      protocol: "test",
      sender: CLIENT_SENDER,
      calls: [],
      events: [],
      identityEdges: [],
    });
    expect(emptyRes.failures.some((f) => f.groupKey === "call_fact:empty_calls")).toBe(true);

    // Unmarked identify without user, duplicate call markers, unmarked custom step, and 1-to-1 unmarked matching.
    const degenerate = checkLayer2CallFacts({
      scenarioId: "degenerate",
      protocol: "test",
      sender: CLIENT_SENDER,
      calls: [
        { kind: "identify" },
        { kind: "track" },
        { kind: "set_profile" },
        { marker: "same#1", kind: "track", name: "A" },
        { marker: "same#1", kind: "track", name: "A" },
        { kind: "identify", user: "u-once" },
        { kind: "identify", user: "u-once" },
      ],
      events: [
        {
          event_id: "a",
          event_kind: "track",
          event_name: "A",
          properties: { hapsu_step: "same#1" },
        },
        { event_id: "b", event_kind: "identify", event_name: "$identify", distinct_id: "u-once" },
      ],
      identityEdges: [],
    });
    const dKeys = degenerate.failures.map((f) => f.groupKey);
    expect(dKeys).toContain("call_fact:missing_user_on_identity_call");
    expect(dKeys).toContain("call_fact:underspecified_call");
    expect(dKeys).toContain("call_fact:unmarked_custom_step");
    expect(dKeys).toContain("call_fact:duplicate_call_marker");
    expect(dKeys).toContain("call_fact:missing_identity_call");
  });

  it("accepts any one of call.users on a marked call and rejects a third ID", () => {
    const call: Call = {
      marker: "users#1",
      kind: "track",
      name: "Viewed",
      user: "$device:d-1",
      users: ["$device:d-1", "u-1"],
    };
    const run = (row: { distinct_id?: string; user_id?: string }, c: Call = call) =>
      checkLayer2CallFacts({
        scenarioId: "users",
        protocol: "test",
        sender: CLIENT_SENDER,
        calls: [c],
        events: [
          {
            event_id: "e-users",
            event_kind: "track",
            event_name: "Viewed",
            ...row,
            properties: { hapsu_step: "users#1" },
          },
        ],
        identityEdges: [],
      });
    expect(run({ distinct_id: "$device:d-1" }).failures).toEqual([]);
    expect(run({ distinct_id: "u-1", user_id: "u-1" }).failures).toEqual([]);
    const miss = run({ distinct_id: "u-other", user_id: "u-other" });
    expect(miss.failures.map((f) => f.groupKey)).toEqual(["call_fact:user_mismatch"]);
    expect(miss.matchedCalls).toBe(0);
    // A listed ID in one field does not excuse an unlisted ID in the other.
    for (const row of [
      { distinct_id: "u-other", user_id: "u-1" },
      { distinct_id: "u-1", user_id: "u-other" },
    ]) {
      expect(run(row).failures.map((f) => f.groupKey)).toEqual(["call_fact:user_mismatch"]);
    }
    // The list is enforced even when `user` is omitted.
    const { user: _user, ...listOnly } = call;
    expect(run({ distinct_id: "u-1", user_id: "u-1" }, listOnly).failures).toEqual([]);
    expect(
      run({ distinct_id: "u-other", user_id: "u-other" }, listOnly).failures.map((f) => f.groupKey),
    ).toEqual(["call_fact:user_mismatch"]);
  });
});

describe("H2a & H2b protocol-agnostic recorders", () => {
  it("keeps recorders and shared CLI files free of hardcoded protocol names (§15 H2a/H2b)", () => {
    const filesToCheck = [
      "harness/core/call-facts.ts",
      "harness/core/drift.ts",
      "harness/core/oracle-runner.ts",
      "harness/import/check-types.ts",
      "harness/import/check-b.ts",
      "harness/import/check-c.ts",
      "harness/import/seed.ts",
      "apps/ingest/contract/run.ts",
      "apps/ingest/contract/sdk/harness.py",
      "harness/recorders/web/record.mjs",
      "harness/recorders/web/helpers.mjs",
      "harness/recorders/rn/recorder/upstream.ts",
      "harness/recorders/rn/recorder/recorder.ts",
      "harness/cli/record.ts",
      "harness/cli/recorder-proxy.ts",
      "harness/cli/record-webhook.ts",
      "harness/cli/record-webhook-live.ts",
      "harness/cli/preflight.ts",
      "harness/cli/drift.ts",
      "harness/cli/inventory.ts",
      "harness/cli/verify.ts",
      "harness/cli/verify-level3.ts",
      "harness/cli/index.ts",
      "e2e/src/import-runner.ts",
      "e2e/src/run.ts",
    ];
    // Boundary-free match catches camelCase protocol identifiers too (N21).
    const forbidden = /(segment|posthog|mixpanel|revenuecat)/i;

    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const codeOnly = rel.endsWith(".py")
        ? content.replace(/#.*$/gm, "")
        : content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(codeOnly, `${rel} must not hardcode protocol names`).not.toMatch(forbidden);
    }

    // Also verify harness/recorders/rn/recorder/lib.ts has no protocol names outside the
    // single backward-compat export alias for untouched PoC 5 postprocess.ts.
    const libContent = fs
      .readFileSync(path.join(REPO_ROOT, "harness/recorders/rn/recorder/lib.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/export const POSTHOG_FIXTURE_HEADERS = ADAPTER_FIXTURE_HEADERS;/g, "");
    expect(libContent, "harness/recorders/rn/recorder/lib.ts must not name protocols").not.toMatch(
      forbidden,
    );
  });

  it("runs manifest-driven Python control server over TLS in stub mode, enforces fail-closed keys, and blocks plain http for https-required senders", async () => {
    const tls = createLocalTlsCert();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-h2a-ctrl-"));
    const httpsManifest: ProtocolHarness = {
      ...segmentManifest,
      senders: segmentManifest.senders.map((s) =>
        s.id === "python" ? { ...s, transport: "https-required" as const } : s,
      ),
    };
    const drivers = discoverPythonDrivers([httpsManifest]);
    expect(drivers.length).toBe(1);

    const ctrl = await startControlServer({
      drivers,
      targets: {},
      mode: "payloads",
      upstream: "stub",
      outDir,
      tls,
    });
    try {
      // Plain http request for an https-required sender must be refused.
      const refusedHttp = await fetch(`${ctrl.url}/proxies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: httpsManifest.protocol, tls: false }),
      });
      expect(refusedHttp.status).toBe(400);

      // Open TLS proxy with one planned 429+Retry-After step before forwarding to stub.
      const openedRes = await fetch(`${ctrl.url}/proxies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol: httpsManifest.protocol,
          plan: [{ status: 429, headers: { "retry-after": "5" }, times: 1 }],
        }),
      });
      expect(openedRes.status).toBe(200);
      const opened = (await openedRes.json()) as { id: string; url: string; tls: boolean };
      expect(opened.tls).toBe(true);
      expect(opened.url.startsWith("https://127.0.0.1:")).toBe(true);

      const httpsPost = (payload: string) =>
        new Promise<{ status: number; retryAfter?: string | undefined; body: string }>(
          (resolvePromise, reject) => {
            const req = https.request(
              `${opened.url}/v1/b`,
              {
                method: "POST",
                ca: tls.cert,
                headers: {
                  "content-type": "application/json",
                  "content-length": String(Buffer.byteLength(payload)),
                },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () =>
                  resolvePromise({
                    status: res.statusCode ?? 0,
                    retryAfter:
                      typeof res.headers["retry-after"] === "string"
                        ? res.headers["retry-after"]
                        : undefined,
                    body: Buffer.concat(chunks).toString("utf8"),
                  }),
                );
              },
            );
            req.on("error", reject);
            req.write(payload);
            req.end();
          },
        );

      // 1. Real/unlisted key fails closed with 403, is NOT recorded, and increments refused counter (N5).
      const realKeyRes = await httpsPost(
        JSON.stringify({ writeKey: "REAL_LEAKED_KEY_12345", batch: [] }),
      );
      expect(realKeyRes.status).toBe(403);
      expect(ctrl.getRefusedKeyCount()).toBe(1);

      // 2. First fake-key ingest hits planned 429 + Retry-After: 5.
      const fakeKey = httpsManifest.wire.fakeKeys.python;
      const plannedRes = await httpsPost(
        JSON.stringify({
          writeKey: fakeKey,
          batch: [{ type: "track", event: "A", messageId: "m1" }],
        }),
      );
      expect(plannedRes.status).toBe(429);
      expect(plannedRes.retryAfter).toBe("5");

      // 3. Second fake-key ingest hits stub upstream -> 200 { success: true }.
      const stubRes = await httpsPost(
        JSON.stringify({
          writeKey: fakeKey,
          batch: [{ type: "track", event: "A", messageId: "m1" }],
        }),
      );
      expect(stubRes.status).toBe(200);
      expect(JSON.parse(stubRes.body)).toEqual({ success: true });

      const logRes = (await (await fetch(`${ctrl.url}/proxies/${opened.id}`)).json()) as {
        requests: { status: number; answered_by: string; route_kind: string }[];
      };
      // Only the 2 fake-key requests were recorded; the refused real-key request was NOT.
      expect(logRes.requests.length).toBe(2);
      expect(logRes.requests[0]?.answered_by).toBe("plan");
      expect(logRes.requests[1]?.answered_by).toBe("stub");
      expect(logRes.requests[1]?.route_kind).toBe("ingest");
    } finally {
      await ctrl.close();
      tls.cleanup();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("discovers web senders from manifests and applies planned fault steps in web recorder", () => {
    const webSenders = discoverWebSenders();
    expect(webSenders.length).toBeGreaterThanOrEqual(2);
    expect(parseWebRecorderArgs(["--mode=faults", "--profiles", "desktop"])).toMatchObject({
      mode: "faults",
      profiles: ["desktop"],
    });

    const queue: WebPlannedFault[] = [
      { status: 429, retryAfter: 2, times: 2, routes: "ingest" },
      { action: "drop", times: 1, routes: "ingest" },
    ];
    // Aux request does not consume ingest-only step.
    expect(takePlannedFault(queue, "aux")).toBeNull();
    expect(takePlannedFault(queue, "ingest")?.status).toBe(429);
    expect(takePlannedFault(queue, "ingest")?.status).toBe(429);
    expect(takePlannedFault(queue, "ingest")?.action).toBe("drop");
    expect(takePlannedFault(queue, "ingest")).toBeNull();
    expect(queue).toEqual([]);
  });

  it("reconciles a shorter second web recording by pruning stale tail fixtures while preserving sibling profiles", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-web-reconcile-"));
    try {
      // Seed an earlier 4-request desktop run (+ golden rows) and an unrelated iphone profile.
      for (const n of ["01", "02", "03", "04"]) {
        fs.writeFileSync(path.join(dir, `segment-desktop-${n}.json`), `{"old":${Number(n)}}\n`);
        fs.writeFileSync(
          path.join(dir, `segment-desktop-${n}.rows.json`),
          `{"events":[],"identity_edges":[]}\n`,
        );
      }
      fs.writeFileSync(path.join(dir, "segment-iphone-01.json"), `{"keep":"iphone"}\n`);
      fs.writeFileSync(path.join(dir, "segment-iphone.meta.json"), `{"profile":"iphone"}\n`);

      // Re-record segment-desktop with only 2 requests.
      const res = await reconcileWebJourneyFiles(dir, "segment-desktop", {
        "segment-desktop-01.json": `{"format":2,"seq":1}\n`,
        "segment-desktop-02.json": `{"format":2,"seq":2}\n`,
        "segment-desktop.calls.json": `{"calls":[]}\n`,
        "segment-desktop.meta.json": `{"mode":"segment","profile":"desktop"}\n`,
      });

      expect(res.writtenFiles).toHaveLength(4);
      expect(res.removedStaleFixtures.map((p) => path.basename(p)).sort()).toEqual([
        "segment-desktop-03.json",
        "segment-desktop-04.json",
      ]);
      expect(res.staleRowsFiles.map((p) => path.basename(p)).sort()).toEqual([
        "segment-desktop-03.rows.json",
        "segment-desktop-04.rows.json",
      ]);

      // Tail fixtures removed, new fixtures + meta written, sibling iphone untouched.
      expect(fs.existsSync(path.join(dir, "segment-desktop-03.json"))).toBe(false);
      expect(fs.existsSync(path.join(dir, "segment-desktop-04.json"))).toBe(false);
      expect(fs.existsSync(path.join(dir, "segment-desktop-02.json"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "segment-desktop.meta.json"))).toBe(true);
      expect(fs.readFileSync(path.join(dir, "segment-iphone-01.json"), "utf8")).toContain("iphone");
      expect(fs.existsSync(path.join(dir, "segment-iphone.meta.json"))).toBe(true);

      // Mid-publication failure (e.g. a directory occupying a destination filename) rolls back
      // previously replaced files so the existing journey stays intact.
      const blockerDir = path.join(dir, "segment-desktop-02.json");
      fs.unlinkSync(blockerDir);
      fs.mkdirSync(blockerDir);
      await expect(
        reconcileWebJourneyFiles(dir, "segment-desktop", {
          "segment-desktop-01.json": `{"format":2,"seq":1,"corrupted":true}\n`,
          "segment-desktop-02.json": `{"format":2,"seq":2}\n`,
        }),
      ).rejects.toThrow();
      expect(fs.readFileSync(path.join(dir, "segment-desktop-01.json"), "utf8")).toBe(
        `{"format":2,"seq":1}\n`,
      );

      // Pruning failure on a stale tail (directory occupying stale segment-desktop-02.json during
      // a 1-request shorter run) ALSO rolls back segment-desktop-01.json cleanly.
      await expect(
        reconcileWebJourneyFiles(dir, "segment-desktop", {
          "segment-desktop-01.json": `{"format":2,"seq":1,"shorter":true}\n`,
        }),
      ).rejects.toThrow();
      expect(fs.readFileSync(path.join(dir, "segment-desktop-01.json"), "utf8")).toBe(
        `{"format":2,"seq":1}\n`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
