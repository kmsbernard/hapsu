import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import legacyWriteKeys from "../../apps/ingest/test/write-keys.json" with { type: "json" };
import {
  allCredentialValues,
  base64ToBytes,
  buildLevel1Report,
  bytesToBase64,
  bytesToUtf8,
  type Format2Fixture,
  gunzipBytes,
  gzipBytes,
  HarnessRegistry,
  isGzipMagic,
  matchRoutePattern,
  miniflareBindingsFromCredentials,
  type ProtocolHarness,
  parseCredentialsEnv,
  utf8ToBytes,
  validateProjectsConfig,
} from "../core/index.ts";
import credentials from "../credentials.json" with { type: "json" };
import { registerBuiltinProtocols } from "../protocols/index.ts";
import { registerBuiltinRuntimes } from "../runtimes/index.ts";

describe("harness/core unit tests", () => {
  it("keeps harness/credentials.json writeKeys in sync with apps/ingest/test/write-keys.json", () => {
    for (const [key, projectId] of Object.entries(legacyWriteKeys)) {
      expect(credentials.writeKeys[key as keyof typeof credentials.writeKeys]).toBe(projectId);
    }
    const bindings = miniflareBindingsFromCredentials(credentials);
    expect(JSON.parse(bindings.INGEST_WRITE_KEYS as string)).toEqual(credentials.writeKeys);
    expect(bindings.INGEST_WEBHOOK_REVENUECAT).toBeDefined();
    expect(allCredentialValues(credentials)).toContain("FAKE_WEBHOOK_TOKEN_revenuecat");
  });

  it("round-trips base64 and gzip through Web Standards", async () => {
    const text = "한글 테스트 🎉 — hello world";
    const bytes = utf8ToBytes(text);
    expect(bytesToUtf8(base64ToBytes(bytesToBase64(bytes)))).toBe(text);

    const gz = await gzipBytes(bytes);
    expect(isGzipMagic(gz)).toBe(true);
    expect(bytesToUtf8(await gunzipBytes(gz))).toBe(text);
  });

  it("matches Hono-style route patterns", () => {
    expect(
      matchRoutePattern("/v1/projects/:writeKey/settings", "/v1/projects/abc/settings"),
    ).toEqual({ writeKey: "abc" });
    expect(
      matchRoutePattern("/v1/projects/:writeKey/settings", "/v1/projects//settings"),
    ).toBeNull();
    expect(matchRoutePattern("/v1/b", "/v1/batch")).toBeNull();
  });

  it("registers builtin protocols and runtimes into HarnessRegistry", () => {
    const registry = new HarnessRegistry();
    registerBuiltinRuntimes(registry);
    registerBuiltinProtocols(registry);

    expect(registry.listRuntimes().length).toBe(4);
    expect(registry.listProtocols().length).toBe(2);

    // Every sender references a registered runtime.
    for (const manifest of registry.listProtocols()) {
      for (const sender of manifest.senders) {
        expect(
          registry.getRuntime(sender.runtime),
          `${manifest.protocol}/${sender.id} runtime ${sender.runtime}`,
        ).toBeDefined();
      }
    }
  });

  it("keeps harness/core free of hardcoded protocol or vendor lists (§3 rule 4)", () => {
    const coreDir = path.resolve(import.meta.dirname, "../core");
    const forbidden = /\b(segment|posthog|mixpanel|revenuecat)\b/i;
    for (const file of fs.readdirSync(coreDir)) {
      if (!file.endsWith(".ts")) continue;
      const content = fs.readFileSync(path.join(coreDir, file), "utf8");
      // Strip single-line and JSDoc comments so design-example comments don't trigger false positives.
      const codeOnly = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(
        codeOnly,
        `harness/core/${file} must not hardcode protocol or vendor names`,
      ).not.toMatch(forbidden);
    }
  });

  it("validates projects.json roles and rejects duplicate project IDs across roles", () => {
    const good = validateProjectsConfig({
      version: 1,
      projects: [
        { service: "s1", role: "scratch", host: "https://us.example.com", project_id: "p1" },
        { service: "s1", role: "seeded", host: "https://us.example.com", project_id: "p2" },
        { service: "s1", role: "sample", host: "https://us.example.com", project_id: "p3" },
      ],
    });
    expect(good.ok).toBe(true);

    const dupProject = validateProjectsConfig({
      version: 1,
      projects: [
        { service: "s1", role: "scratch", host: "https://us.example.com", project_id: "p1" },
        { service: "s1", role: "seeded", host: "https://us.example.com", project_id: "p1" },
      ],
    });
    expect(dupProject.ok).toBe(false);
    expect(dupProject.errors.some((e) => e.includes("multiple roles"))).toBe(true);
  });

  it("parses credentials.env cleanly", () => {
    const parsed = parseCredentialsEnv(`
      # comment
      FOO=bar
      QUOTED="baz=qux"
      SINGLE='abc'
      EMPTY=
    `);
    expect(parsed).toEqual({ FOO: "bar", QUOTED: "baz=qux", SINGLE: "abc" });
  });

  it("reports unadapted fixtures in coverage without failing or silently skipping (§7.3)", () => {
    const unadaptedManifest: ProtocolHarness = {
      protocol: "proto_x",
      wire: {
        classify: () => ({ kind: "ingest" }),
        stubResponses: [{ method: "POST", path: "/track", status: 200, body: 1 }],
        decode: async () => ({ text: "{}", json: {}, gzip: false }),
        events: () => [],
        findKeys: () => [],
        fakeKeys: { py: "FAKE_X" },
      },
      senders: [
        {
          id: "py",
          kind: "sdk",
          class: "server",
          runtime: "python-uv",
          version: "1.0.0",
          reportsAs: ["proto-x-py"],
          automated: true,
          transport: "http",
          steps: ["track"],
        },
      ],
    };
    const fixture: Format2Fixture = {
      format: 2,
      id: "fixtures/proto_x/py/1.0.0/recorded/track-01",
      protocol: "proto_x",
      scenario: "track",
      seq: 1,
      origin: "recorded",
      upstream: "stub",
      wire: "original",
      sender: { id: "py", version: "1.0.0" },
      received_at: "2026-12-05T00:00:00.000Z",
      client_ip: "192.0.2.10",
      request: {
        method: "POST",
        path: "/track",
        query: "",
        headers: {},
        body_base64: "",
        body_text: null,
      },
      response: { status: 200, body: 1 },
      expect: { rejected: [], discarded: {}, time_basis: ["client", "corrected"] },
    };
    const report = buildLevel1Report({
      manifests: [unadaptedManifest],
      outcomes: [
        {
          fixture,
          routeKind: "ingest",
          adapted: false,
          hasCallFacts: false,
          failures: [],
        },
      ],
    });
    expect(report.verdict).toBe("PASS");
    expect(report.coverage[0]).toMatchObject({
      protocol: "proto_x",
      senderId: "py",
      total: 1,
      unadapted: 1,
      skipped: 0,
      failed: 0,
    });
  });
});
