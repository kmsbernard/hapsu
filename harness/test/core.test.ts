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
  checkLayer1Invariants,
  type Format2FixtureFile,
  gunzipBytes,
  gzipBytes,
  HarnessRegistry,
  isGzipMagic,
  type LoadedFixture,
  loadFixtureFile,
  matchLegacySidecar,
  matchRoutePattern,
  miniflareBindingsFromCredentials,
  type ProtocolHarness,
  parseCredentialsEnv,
  protocolFromFixturePath,
  utf8ToBytes,
  validateProjectsConfig,
} from "../core/index.ts";
import credentials from "../credentials.json" with { type: "json" };
import {
  BUILTIN_PROTOCOLS,
  posthogManifest,
  registerBuiltinProtocols,
  segmentManifest,
} from "../protocols/index.ts";
import { BUILTIN_RUNTIMES, registerBuiltinRuntimes } from "../runtimes/index.ts";

describe("harness/core unit tests", () => {
  it("keeps harness/credentials.json writeKeys bidirectionally identical to apps/ingest/test/write-keys.json", () => {
    expect(credentials.writeKeys).toEqual(legacyWriteKeys);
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

  it("matches Hono-style route patterns and infers protocol from fixture paths", () => {
    expect(
      matchRoutePattern("/v1/projects/:writeKey/settings", "/v1/projects/abc/settings"),
    ).toEqual({ writeKey: "abc" });
    expect(
      matchRoutePattern("/v1/projects/:writeKey/settings", "/v1/projects//settings"),
    ).toBeNull();
    expect(matchRoutePattern("/v1/b", "/v1/batch")).toBeNull();

    expect(protocolFromFixturePath("fixtures/mixpanel/python/5.0.0/recorded/track-01.json")).toBe(
      "mixpanel",
    );
    expect(
      protocolFromFixturePath("apps/ingest/test/fixtures/recorded-web/a.json"),
    ).toBeUndefined();
  });

  it("registers builtin protocols and runtimes into HarnessRegistry", () => {
    const registry = new HarnessRegistry();
    registerBuiltinRuntimes(registry);
    registerBuiltinProtocols(registry);

    expect(registry.listRuntimes().length).toBe(BUILTIN_RUNTIMES.length);
    expect(registry.listProtocols().length).toBe(BUILTIN_PROTOCOLS.length);

    for (const manifest of registry.listProtocols()) {
      for (const sender of manifest.senders) {
        expect(
          registry.getRuntime(sender.runtime),
          `${manifest.protocol}/${sender.id} runtime ${sender.runtime}`,
        ).toBeDefined();
      }
    }
  });

  it("keeps harness/core free of hardcoded protocol, vendor, or sender-specific field names (§3 rule 4)", () => {
    const coreDir = path.resolve(import.meta.dirname, "../core");
    const forbidden =
      /\b(segment|posthog|mixpanel|revenuecat|rn-recorded|web-multi)\b|\$(current_url|referrer|raw_user_agent|initial_current_url)/i;
    for (const file of fs.readdirSync(coreDir)) {
      if (!file.endsWith(".ts")) continue;
      const content = fs.readFileSync(path.join(coreDir, file), "utf8");
      const codeOnly = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(
        codeOnly,
        `harness/core/${file} must not hardcode protocol, vendor, or SDK field names`,
      ).not.toMatch(forbidden);
    }
  });

  it("loads native Format 2 files with omitted protocol and partial expect merged over sender defaults (B3)", async () => {
    const manifestWithSenderDefault: ProtocolHarness = {
      ...segmentManifest,
      senders: segmentManifest.senders.map((s) =>
        s.id === "web" ? { ...s, expect: { time_basis: ["client", "corrected", "received"] } } : s,
      ),
    };
    const file: Format2FixtureFile = {
      format: 2,
      scenario: "opt-out-geo",
      seq: 1,
      origin: "recorded",
      upstream: "stub",
      sender: { id: "web", package: "@segment/analytics-next", version: "1.84.4" },
      received_at: "2026-12-05T01:02:03.456Z",
      client_ip: "192.0.2.10",
      request: {
        method: "POST",
        path: "/v1/b",
        query: "",
        headers: { "content-type": "application/json" },
        body_base64: bytesToBase64(utf8ToBytes('{"batch":[]}')),
        body_text: '{"batch":[]}',
      },
      response: { status: 200, body: { success: true } },
      expect: { geo: false },
    };

    const loaded = await loadFixtureFile(
      "fixtures/segment/web/1.84.4/recorded/opt-out-geo-01.json",
      file,
      manifestWithSenderDefault,
    );
    expect(loaded).toHaveLength(1);
    const f = loaded[0] as LoadedFixture;
    expect(f.protocol).toBe("segment");
    expect(f.wire).toBe("original");
    expect(f.legacy).toBe(false);
    expect(f.expect).toEqual({
      rejected: [],
      discarded: {},
      time_basis: ["client", "corrected", "received"],
      geo: false,
    });
  });

  it("marks legacy text-body without raw_body_base64 as wire=reencoded and supports request_overrides (N6)", async () => {
    const phSidecar = matchLegacySidecar(
      "fixtures/posthog/python/7.91.4/capture-1.json",
      posthogManifest.legacySidecars ?? [],
    );
    expect(phSidecar).toBeDefined();
    const [textLoaded] = await loadFixtureFile(
      "fixtures/posthog/python/7.91.4/capture-1.json",
      {
        scenario: "capture",
        method: "POST",
        path: "/batch/",
        query: "",
        headers: { "content-type": "application/json" },
        body: '{"batch":[]}',
      },
      posthogManifest,
      phSidecar,
    );
    expect(textLoaded?.wire).toBe("reencoded");

    const webSidecar = {
      ...(matchLegacySidecar(
        "apps/ingest/test/fixtures/recorded-web/segment-desktop.json",
        segmentManifest.legacySidecars ?? [],
      ) as NonNullable<ReturnType<typeof matchLegacySidecar>>),
      request_overrides: {
        "segment-desktop.json#02": { expect: { geo: false } },
      },
    };
    const multi = await loadFixtureFile(
      "apps/ingest/test/fixtures/recorded-web/segment-desktop.json",
      {
        recorded: {
          sdk: "@segment/analytics-next",
          version: "1.84.4",
          mode: "segment",
          profile: "desktop",
        },
        requests: [
          {
            scenario: "s1",
            method: "POST",
            path: "/v1/t",
            query: "",
            headers: {},
            raw_body_base64: bytesToBase64(utf8ToBytes('{"type":"track"}')),
            decoded: { type: "track" },
          },
          {
            scenario: "s2",
            method: "POST",
            path: "/v1/t",
            query: "",
            headers: {},
            raw_body_base64: bytesToBase64(utf8ToBytes('{"type":"track"}')),
            decoded: { type: "track" },
          },
        ],
      },
      segmentManifest,
      webSidecar,
    );
    expect(multi[0]?.expect.geo).toBeUndefined();
    expect(multi[1]?.expect.geo).toBe(false);
  });

  it("catches duplicate event_ids under declared discards (N2)", () => {
    const sender = segmentManifest.senders[0];
    if (!sender) throw new Error("expected at least one sender");
    const fixture: LoadedFixture = {
      format: 2,
      id: "test/dup-with-discard",
      protocol: "segment",
      scenario: "dup",
      seq: 1,
      origin: "constructed",
      upstream: "stub",
      wire: "original",
      legacy: false,
      sender: { id: sender.id, version: sender.version },
      received_at: "2026-12-05T00:00:00.000Z",
      client_ip: "192.0.2.10",
      request: {
        method: "POST",
        path: "/v1/batch",
        query: "",
        headers: {},
        body_base64: "",
        body_text: null,
      },
      response: { status: 200, body: { success: true } },
      expect: { rejected: [], discarded: { reason_x: 1 }, time_basis: ["client"] },
    };
    const row = (id: string) => ({
      project_id: "p1",
      event_id: id,
      received_at: "2026-12-05T00:00:00.000000Z",
      occurred_at: "2026-12-05T00:00:00.000000Z",
      time_basis: "client",
      event_kind: "track",
      event_name: "e",
      distinct_id: "u1",
      distinct_id_kind: "user",
      platform: "server",
      properties: {},
      context: {},
      source_protocol: "segment",
      sdk_name: "analytics-python",
      normalization_version: 2,
    });
    const pass = {
      status: 200,
      headers: {},
      body: { success: true },
      events: [row("a"), row("a")],
      identityEdges: [],
      rejected: {},
      discarded: { reason_x: 1 },
      logsText: "",
    };
    const failures = checkLayer1Invariants({
      fixture,
      manifest: segmentManifest,
      sender,
      routeKind: "ingest",
      decoded: { text: "{}", json: {} },
      wireEvents: [{ id: "a" }, { id: "b" }, { id: "c" }],
      credentialValues: [],
      passA: pass,
      passB: pass,
      strictPass: pass,
    });
    expect(failures.some((f) => f.groupKey === "event_ids:duplicate")).toBe(true);
    expect(failures.some((f) => f.groupKey === "event_ids:missing")).toBe(true);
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
        decode: async () => ({ text: "{}", json: {} }),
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
    const fixture: LoadedFixture = {
      format: 2,
      id: "fixtures/proto_x/py/1.0.0/recorded/track-01",
      protocol: "proto_x",
      scenario: "track",
      seq: 1,
      origin: "recorded",
      upstream: "stub",
      wire: "original",
      legacy: false,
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
