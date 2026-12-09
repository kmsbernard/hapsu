import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { discoverPythonDrivers, parseContractArgs } from "../../apps/ingest/contract/run.ts";
import { findStubResponse, utf8ToBytes } from "../core/index.ts";
import { posthogManifest } from "../protocols/index.ts";
import { BUILTIN_RUNTIMES } from "../runtimes/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("PostHog Capture v1 senders, wire spec, and RN 5.x build config (#63)", () => {
  it("registers python-v1, node-v1, rn-android-v1, and rn-ios-v1 senders and node runtime", () => {
    const byId = new Map(posthogManifest.senders.map((s) => [s.id, s]));

    expect(byId.get("python-v1")).toMatchObject({
      package: "posthog",
      version: "8.15.2",
      runtime: "python-uv",
      class: "server",
      automated: true,
    });
    expect(byId.get("node-v1")).toMatchObject({
      package: "posthog-node",
      version: "6.8.3",
      runtime: "node",
      class: "server",
      automated: true,
    });
    expect(byId.get("rn-android-v1")).toMatchObject({
      package: "posthog-react-native",
      version: "5.1.0",
      runtime: "rn-expo",
      class: "client",
      automated: false,
    });
    expect(byId.get("rn-ios-v1")).toMatchObject({
      package: "posthog-react-native",
      version: "5.1.0",
      runtime: "rn-expo",
      class: "client",
      automated: false,
    });

    expect(BUILTIN_RUNTIMES.some((r) => r.id === "node" && r.registry === "npm")).toBe(true);
  });

  it("classifies Capture v1 routes, extracts Bearer keys, returns { results: {} } stub, and renders v1 payloads", async () => {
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

    const rendered = await posthogManifest.wire.render?.(
      [
        {
          kind: "track",
          name: "Order Completed",
          user: "u1",
          properties: { $session_id: "sess-1" },
        },
      ],
      {
        key: fakeKey as string,
        now: new Date("2026-12-09T00:00:00.000Z"),
        eventIds: ["019ac9e2-0000-7000-8000-000000000099"],
        senderId: "node-v1",
      },
    );
    expect(rendered?.path).toBe("/i/v1/analytics/events");
    expect(rendered?.headers.authorization).toBe(`Bearer ${fakeKey}`);
    const parsedRendered = JSON.parse(new TextDecoder().decode(rendered?.body ?? undefined)) as {
      created_at: string;
      api_key?: string;
      batch: { session_id?: string; properties: Record<string, unknown> }[];
    };
    expect(parsedRendered.api_key).toBeUndefined();
    expect(parsedRendered.created_at).toBe("2026-12-09T00:00:00.000Z");
    expect(parsedRendered.batch[0]?.session_id).toBe("sess-1");
    expect(parsedRendered.batch[0]?.properties.$session_id).toBeUndefined();
  });

  it("discovers both PostHog python and python-v1 drivers and parses --sender in contract/run.ts", () => {
    const drivers = discoverPythonDrivers([posthogManifest]);
    expect(drivers.map((d) => d.sender.id)).toEqual(["python", "python-v1"]);

    const parsed = parseContractArgs([
      "posthog",
      "--sender",
      "python-v1",
      "--mode",
      "payloads",
      "--upstream",
      "stub",
    ]);
    expect(parsed.protocols).toEqual(["posthog"]);
    expect(parsed.sender).toBe("python-v1");
    expect(parsed.mode).toBe("payloads");
    expect(parsed.upstream).toBe("stub");
  });

  it("preserves RN 4.87.3 config, provides reproducible 5.1.0 build config, and resolves SDK versions dynamically", () => {
    const appPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "poc/5/rn-recorder/app/package.json"), "utf8"),
    ) as { dependencies: Record<string, string>; overrides: Record<string, string> };
    expect(appPkg.dependencies["posthog-react-native"]).toBe("4.87.3");
    expect(appPkg.overrides["@posthog/core"]).toBe("1.69.2");

    const v1Pkg = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "poc/5/rn-recorder/app/variants/posthog-v1/package.json"),
        "utf8",
      ),
    ) as { dependencies: Record<string, string>; overrides: Record<string, string> };
    expect(v1Pkg.dependencies["posthog-react-native"]).toBe("5.1.0");
    expect(v1Pkg.overrides["@posthog/core"]).toBe("1.72.0");

    const v1Lock = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "poc/5/rn-recorder/app/variants/posthog-v1/package-lock.json"),
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string }> };
    expect(v1Lock.packages["node_modules/posthog-react-native"]?.version).toBe("5.1.0");
    expect(v1Lock.packages["node_modules/@posthog/core"]?.version).toBe("1.72.0");

    const configTs = fs.readFileSync(
      path.join(REPO_ROOT, "poc/5/rn-recorder/app/src/config.ts"),
      "utf8",
    );
    expect(configTs).not.toContain("4.87.3");
    expect(configTs).toContain('from "../package.json"');
    expect(configTs).toContain("resolveSdkVersions");
  });
});
