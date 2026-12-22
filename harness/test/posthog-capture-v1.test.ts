import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverPythonDrivers,
  parseContractArgs,
  selectPythonDrivers,
} from "../../apps/ingest/contract/run.ts";
import { buildRecordDispatchPlan, parseRecordArgs, resolveRecordSender } from "../cli/record.ts";
import { findStubResponse, utf8ToBytes } from "../core/index.ts";
import { posthogManifest } from "../protocols/index.ts";
import { BUILTIN_RUNTIMES } from "../runtimes/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("PostHog Capture v1 senders, wire spec, and RN 5.x build config (#63)", () => {
  it("registers python-v1, node-v1, rn-android-v1, and rn-ios-v1 senders and node runtime", () => {
    const byId = new Map(posthogManifest.senders.map((s) => [s.id, s]));

    expect(byId.get("python-v1")).toMatchObject({
      package: "posthog",
      version: "8.20.1",
      runtime: "python-uv",
      class: "server",
      automated: true,
    });
    expect(byId.get("node-v1")).toMatchObject({
      package: "posthog-node",
      version: "6.13.3",
      runtime: "node",
      class: "server",
      automated: true,
    });
    expect(byId.get("rn-android-v1")).toMatchObject({
      package: "posthog-react-native",
      version: "5.2.4",
      runtime: "rn-expo",
      class: "client",
      automated: false,
    });
    expect(byId.get("rn-ios-v1")).toMatchObject({
      package: "posthog-react-native",
      version: "5.2.4",
      runtime: "rn-expo",
      class: "client",
      automated: false,
    });

    expect(BUILTIN_RUNTIMES.some((r) => r.id === "node" && r.registry === "npm")).toBe(true);
  });

  it("classifies Capture v1 routes, extracts Bearer keys, and returns { results: {} } stub", async () => {
    const fakeKey = posthogManifest.wire.fakeKeys["python-v1"];
    expect(fakeKey).toBeTruthy();

    for (const v1Path of ["/i/v1/analytics/events", "/i/v1/ai/events"]) {
      const req = {
        method: "POST",
        path: v1Path,
        query: "",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fakeKey}`,
        },
        body: utf8ToBytes(
          JSON.stringify({
            created_at: "2026-12-09T00:00:00Z",
            batch: [
              {
                event: "order_completed",
                uuid: "019ac9e2-0000-7000-8000-000000000001",
                distinct_id: "u1",
                timestamp: "2026-12-09T00:00:00Z",
                options: {},
                properties: { $lib: "posthog-python", $lib_version: "8.15.2" },
              },
            ],
          }),
        ),
      };
      expect(posthogManifest.wire.classify(req)).toEqual({ kind: "ingest" });
      const decoded = await posthogManifest.wire.decode(req);
      expect(decoded.parseError).toBeUndefined();
      expect(posthogManifest.wire.findKeys(decoded, req)).toEqual([fakeKey]);
      expect(posthogManifest.wire.events(decoded, req)).toEqual([
        {
          id: "019ac9e2-0000-7000-8000-000000000001",
          kind: "track",
          name: "order_completed",
        },
      ]);
      const stub = findStubResponse(posthogManifest.wire, "POST", v1Path);
      expect(stub).toMatchObject({ status: 200, body: { results: {} } });
    }
  });

  it("renders Capture v1 payloads matching recorded Python and Node SDK semantics", async () => {
    const fakeKey = posthogManifest.wire.fakeKeys["python-v1"] as string;
    const now = new Date("2026-12-09T00:00:00.000Z");

    const loadRecordedEvents = (relPath: string) => {
      const fixture = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8")) as {
        request: { body_text: string };
      };
      return (
        JSON.parse(fixture.request.body_text) as {
          batch: {
            event: string;
            distinct_id: string;
            session_id?: string;
            window_id?: string;
            options: Record<string, unknown>;
            properties: Record<string, unknown>;
          }[];
        }
      ).batch;
    };

    const pyRecorded = loadRecordedEvents(
      "fixtures/posthog/python-v1/8.15.2/recorded/batch-rich-plain-01.json",
    );
    const nodeRecorded = loadRecordedEvents(
      "fixtures/posthog/node-v1/6.8.3/recorded/batch-rich-plain-01.json",
    );

    const calls = [
      {
        kind: "track" as const,
        name: "report_exported",
        user: "u1",
        properties: { $session_id: "sess-1", $window_id: "win-1" },
      },
      {
        kind: "track" as const,
        name: "options_lifted",
        user: "u1",
        properties: { $ignore_sent_at: true, $process_person_profile: false },
      },
      {
        kind: "identify" as const,
        user: "u1",
        anonymousId: "anon-1",
        traits: { plan: "pro" },
      },
      {
        kind: "group" as const,
        user: "u1",
        groupType: "company",
        groupId: "acme",
        traits: { name: "Acme" },
      },
      {
        kind: "alias" as const,
        user: "u1",
        previousId: "anon-1",
      },
    ];
    const eventIds = calls.map((_, i) => `019ac9e2-0000-7000-8000-00000000000${i + 1}`);

    const renderBatch = async (senderId: "python-v1" | "node-v1") => {
      const rendered = await posthogManifest.wire.render?.(calls, {
        key: fakeKey,
        now,
        eventIds,
        senderId,
      });
      expect(rendered?.path).toBe("/i/v1/analytics/events");
      expect(rendered?.headers.authorization).toBe(`Bearer ${fakeKey}`);
      const parsed = JSON.parse(new TextDecoder().decode(rendered?.body ?? undefined)) as {
        created_at: string;
        api_key?: string;
        batch: {
          event: string;
          distinct_id: string;
          session_id?: string;
          window_id?: string;
          options: Record<string, unknown>;
          properties: Record<string, unknown>;
        }[];
      };
      expect(parsed.api_key).toBeUndefined();
      expect(parsed.created_at).toBe("2026-12-09T00:00:00.000Z");
      return parsed.batch;
    };

    const pyBatch = await renderBatch("python-v1");
    const nodeBatch = await renderBatch("node-v1");

    // 1. Both promote $session_id and $window_id out of properties, matching committed fixtures.
    for (const [renderedBatch, recordedBatch] of [
      [pyBatch, pyRecorded],
      [nodeBatch, nodeRecorded],
    ] as const) {
      const recSession = recordedBatch.find((e) => e.event === "report_exported");
      expect(recSession?.session_id).toBeTruthy();
      expect(recSession?.window_id).toBeTruthy();
      expect(recSession?.properties.$session_id).toBeUndefined();
      expect(recSession?.properties.$window_id).toBeUndefined();

      const renSession = renderedBatch[0];
      expect(renSession?.session_id).toBe("sess-1");
      expect(renSession?.window_id).toBe("win-1");
      expect(renSession?.properties.$session_id).toBeUndefined();
      expect(renSession?.properties.$window_id).toBeUndefined();
      expect(renSession?.options).toEqual({});

      // 2. Legacy option properties lifted out of properties into options.
      const recOpts = recordedBatch.find((e) => e.event === "options_lifted");
      expect(recOpts?.options).toEqual({
        disable_skew_correction: true,
        process_person_profile: false,
      });
      expect(recOpts?.properties.$ignore_sent_at).toBeUndefined();
      expect(recOpts?.properties.$process_person_profile).toBeUndefined();

      const renOpts = renderedBatch[1];
      expect(renOpts?.options).toEqual({
        disable_skew_correction: true,
        process_person_profile: false,
      });
      expect(renOpts?.properties.$ignore_sent_at).toBeUndefined();
      expect(renOpts?.properties.$process_person_profile).toBeUndefined();

      // 3. Identify-style events ($identify, $groupidentify, $create_alias) carry process_person_profile=true.
      for (const evName of ["$identify", "$groupidentify", "$create_alias"]) {
        const recEv = recordedBatch.find((e) => e.event === evName);
        const renEv = renderedBatch.find((e) => e.event === evName);
        expect(recEv?.options.process_person_profile, `${evName} recorded`).toBe(true);
        expect(renEv?.options.process_person_profile, `${evName} rendered`).toBe(true);
      }
    }

    // 4. Alias wire direction matches each SDK's committed recording:
    //    Python: distinct_id = previousId (anon), properties.alias = user
    //    Node:   distinct_id = user, properties.alias = previousId (anon)
    const pyRecAlias = pyRecorded.find((e) => e.event === "$create_alias");
    const pyRenAlias = pyBatch[4];
    expect(pyRecAlias?.distinct_id).toContain("-anon");
    expect(pyRecAlias?.properties.alias).toContain("-user");
    expect(pyRenAlias?.distinct_id).toBe("anon-1");
    expect(pyRenAlias?.properties.distinct_id).toBe("anon-1");
    expect(pyRenAlias?.properties.alias).toBe("u1");

    const nodeRecAlias = nodeRecorded.find((e) => e.event === "$create_alias");
    const nodeRenAlias = nodeBatch[4];
    expect(nodeRecAlias?.distinct_id).toContain("-user");
    expect(nodeRecAlias?.properties.alias).toContain("-anon");
    expect(nodeRenAlias?.distinct_id).toBe("u1");
    expect(nodeRenAlias?.properties.distinct_id).toBe("u1");
    expect(nodeRenAlias?.properties.alias).toBe("anon-1");
  });

  it("dispatches python-v1 (8.15.2) and node-v1 (6.8.3) through unified `pnpm harness record`", () => {
    const allPyDrivers = discoverPythonDrivers([posthogManifest]);
    expect(allPyDrivers.map((d) => d.sender.id)).toEqual(["python", "python-v1"]);

    // 1. `pnpm harness record posthog python-v1` passes `--sender python-v1` and selects posthog 8.15.2.
    const pyV1Args = parseRecordArgs([
      "posthog",
      "python-v1",
      "--mode",
      "faults",
      "--upstream",
      "stub",
      "--out",
      "/tmp/ph-py-v1",
    ]);
    expect(pyV1Args.ok).toBe(true);
    if (!pyV1Args.ok) return;
    const pyV1Sender = resolveRecordSender(posthogManifest, pyV1Args.sender);
    expect(pyV1Sender?.id).toBe("python-v1");
    if (!pyV1Sender) return;
    const pyV1Plan = buildRecordDispatchPlan(posthogManifest, pyV1Sender, pyV1Args, REPO_ROOT);
    expect(pyV1Plan.kind).toBe("spawn");
    if (pyV1Plan.kind !== "spawn") return;
    expect(pyV1Plan.args).toContain("--sender");
    expect(pyV1Plan.args).toContain("python-v1");
    const parsedContract = parseContractArgs(pyV1Plan.args.slice(2));
    const selectedPyV1 = selectPythonDrivers(allPyDrivers, parsedContract);
    expect(selectedPyV1).toHaveLength(1);
    expect(selectedPyV1[0]?.sender.id).toBe("python-v1");
    expect(selectedPyV1[0]?.sender.version).toBe("8.20.1");
    expect(selectedPyV1[0]?.scriptPath).toBe(
      path.join(REPO_ROOT, "apps/ingest/contract/sdk/posthog_v1_contract.py"),
    );

    // Legacy `posthog python` still resolves 7.91.4.
    const pyV0Args = parseRecordArgs(["posthog", "python", "--mode", "payloads"]);
    expect(pyV0Args.ok).toBe(true);
    if (pyV0Args.ok) {
      const pyV0Sender = resolveRecordSender(posthogManifest, pyV0Args.sender);
      if (!pyV0Sender) throw new Error("expected python sender");
      const pyV0Plan = buildRecordDispatchPlan(posthogManifest, pyV0Sender, pyV0Args, REPO_ROOT);
      expect(pyV0Plan.kind).toBe("spawn");
      if (pyV0Plan.kind === "spawn") {
        const selectedPyV0 = selectPythonDrivers(
          allPyDrivers,
          parseContractArgs(pyV0Plan.args.slice(2)),
        );
        expect(selectedPyV0[0]?.sender.id).toBe("python");
        expect(selectedPyV0[0]?.sender.version).toBe("7.91.4");
      }
    }

    // 2. `pnpm harness record posthog node-v1` dispatches to posthog_node_v1_contract.mjs (6.13.3)
    //    in stub mode and fails closed with BLOCKED_ENV on explicit `--upstream worker`.
    const nodeArgs = parseRecordArgs([
      "posthog",
      "node-v1",
      "--mode",
      "faults",
      "--upstream",
      "stub",
      "--out",
      "/tmp/ph-node-v1",
    ]);
    expect(nodeArgs.ok).toBe(true);
    if (!nodeArgs.ok) return;
    const nodeSender = resolveRecordSender(posthogManifest, nodeArgs.sender);
    expect(nodeSender?.id).toBe("node-v1");
    expect(nodeSender?.version).toBe("6.13.3");
    if (!nodeSender) return;
    const nodePlan = buildRecordDispatchPlan(posthogManifest, nodeSender, nodeArgs, REPO_ROOT);
    expect(nodePlan.kind).toBe("spawn");
    if (nodePlan.kind === "spawn") {
      expect(nodePlan.runtime).toBe("node");
      expect(nodePlan.args).toEqual([
        "--experimental-strip-types",
        path.join(REPO_ROOT, "apps/ingest/contract/node/posthog_node_v1_contract.mjs"),
        "--mode",
        "faults",
        "--out",
        "/tmp/ph-node-v1",
      ]);
    }

    const nodeWorkerArgs = parseRecordArgs([
      "posthog",
      "node-v1",
      "--mode",
      "payloads",
      "--upstream",
      "worker",
    ]);
    expect(nodeWorkerArgs.ok).toBe(true);
    if (nodeWorkerArgs.ok) {
      const blocked = buildRecordDispatchPlan(
        posthogManifest,
        nodeSender,
        nodeWorkerArgs,
        REPO_ROOT,
      );
      expect(blocked.kind).toBe("blocked");
      if (blocked.kind === "blocked") {
        expect(blocked.verdict).toBe("BLOCKED_ENV");
        expect(blocked.message).toContain("--upstream stub");
      }
    }
  });

  it("preserves the RN 4.90.1 base config, provides a reproducible 5.2.4 build config, and resolves SDK versions dynamically", () => {
    const appPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "harness/recorders/rn/app/package.json"), "utf8"),
    ) as { dependencies: Record<string, string>; overrides: Record<string, string> };
    expect(appPkg.dependencies["posthog-react-native"]).toBe("4.90.1");
    expect(appPkg.overrides["@posthog/core"]).toBe("1.69.9");

    const v1Pkg = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "harness/recorders/rn/app/variants/posthog-v1/package.json"),
        "utf8",
      ),
    ) as { dependencies: Record<string, string>; overrides: Record<string, string> };
    expect(v1Pkg.dependencies["posthog-react-native"]).toBe("5.2.4");
    expect(v1Pkg.overrides["@posthog/core"]).toBe("1.73.3");

    const v1Lock = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "harness/recorders/rn/app/variants/posthog-v1/package-lock.json"),
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string }> };
    expect(v1Lock.packages["node_modules/posthog-react-native"]?.version).toBe("5.2.4");
    expect(v1Lock.packages["node_modules/@posthog/core"]?.version).toBe("1.73.3");

    const configTs = fs.readFileSync(
      path.join(REPO_ROOT, "harness/recorders/rn/app/src/config.ts"),
      "utf8",
    );
    expect(configTs).not.toContain("4.87.3");
    expect(configTs).toContain('from "../package.json"');
    expect(configTs).toContain("resolveSdkVersions");
  });
});
