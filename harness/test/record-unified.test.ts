import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRecordDispatchPlan, parseRecordArgs, resolveRecordSender } from "../cli/record.ts";
import { createRecorderProxy, takePlannedFaultStep } from "../cli/recorder-proxy.ts";
import type { Format2FixtureFile } from "../core/index.ts";
import {
  BUILTIN_PROTOCOLS,
  mixpanelManifest,
  posthogManifest,
  revenuecatManifest,
  segmentManifest,
} from "../protocols/index.ts";

describe("H4 unified manifest-driven recorder proxy (§5)", () => {
  it("enforces fail-closed keys, applies planned faults to ingest only, records unknown routes, and writes Format 2 fixtures", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-h4-proxy-"));
    const proxy = await createRecorderProxy({
      manifests: [segmentManifest, posthogManifest, mixpanelManifest],
      outDir,
      upstream: "stub",
      scenario: "h4-check",
      initialPlan: [{ status: 429, headers: { "retry-after": "3" }, times: 1, routes: "ingest" }],
    });
    try {
      // 1. Non-fake key fails closed with 403 and writes NOTHING.
      const refused = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ writeKey: "REAL_LEAKED_SECRET_KEY", batch: [] }),
      });
      expect(refused.status).toBe(403);
      expect(proxy.getRefusedKeyCount()).toBe(1);
      expect(proxy.recordedFiles).toHaveLength(0);

      // 2. Aux route does NOT consume ingest-only planned fault.
      const fakeSegKey = segmentManifest.wire.fakeKeys.python ?? "";
      const aux = await fetch(`${proxy.url}/v1/projects/${fakeSegKey}/settings`, {
        method: "GET",
      });
      expect(aux.status).toBe(200);
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("stub");

      // 3. First ingest request consumes planned 429 + Retry-After: 3.
      const planned = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          writeKey: fakeSegKey,
          batch: [{ type: "track", event: "Signup", messageId: "m1" }],
        }),
      });
      expect(planned.status).toBe(429);
      expect(planned.headers.get("retry-after")).toBe("3");
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("plan");

      // 4. Second ingest request hits stub upstream and writes Format 2 JSON.
      const ok = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          writeKey: fakeSegKey,
          batch: [{ type: "track", event: "Signup", messageId: "m1" }],
        }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true });
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("stub");

      // 5. Unknown request is still recorded (never silently dropped) with sender="unknown"
      //    and query/body redacted because no fake key was verified (B2, N24).
      const unk = await fetch(`${proxy.url}/unmapped/telemetry/ping?api_key=UNLISTED_SECRET_999`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "should-not-hit-disk" }),
      });
      expect(unk.status).toBe(404);
      expect(proxy.exchanges.at(-1)?.routeKind).toBe("unknown");
      // Planned 429 fault is NOT written to recordedFiles by default (B2): 3 files (aux, ok ingest, unknown).
      expect(proxy.recordedFiles).toHaveLength(3);

      const okFixturePath = proxy.recordedFiles[1];
      if (!okFixturePath) throw new Error("expected recorded ingest fixture");
      const saved = JSON.parse(fs.readFileSync(okFixturePath, "utf8")) as Format2FixtureFile;
      expect(saved.format).toBe(2);
      expect(saved.origin).toBe("recorded");
      expect(saved.upstream).toBe("stub");
      expect(saved.request.path).toBe("/v1/batch");

      const unkFixturePath = proxy.recordedFiles[2];
      if (!unkFixturePath) throw new Error("expected unknown fixture");
      const savedUnk = JSON.parse(fs.readFileSync(unkFixturePath, "utf8")) as Format2FixtureFile;
      expect(savedUnk.sender.id).toBe("unknown");
      expect(savedUnk.request.query).toBe("");
      expect(savedUnk.request.body_text).toBeNull();
      expect(savedUnk.request.body_base64).toBe("");

      // 6. Malformed gzip body returns clean HTTP 400 without hanging/crashing (B2).
      const badGzip = await fetch(`${proxy.url}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
        body: "not-a-gzip-stream",
      });
      expect(badGzip.status).toBe(400);
    } finally {
      await proxy.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("forwards requests preserving Retry-After/CORS headers and returns 502 when upstream is unreachable (B2)", async () => {
    const received: string[] = [];
    const upstream = http.createServer((req, res) => {
      received.push(`${req.method ?? ""} ${req.url ?? ""}`);
      res.writeHead(200, {
        "content-type": "application/json",
        "retry-after": "7",
        "access-control-allow-origin": "*",
      });
      res.end(JSON.stringify({ status: 1, forwarded: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upAddr = upstream.address();
    if (!upAddr || typeof upAddr === "string") throw new Error("upstream port failed");

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-h4-fwd-"));
    const proxy = await createRecorderProxy({
      manifests: [posthogManifest],
      outDir,
      upstream: { forwardUrl: `http://127.0.0.1:${upAddr.port}` },
    });
    try {
      const fakeKey = posthogManifest.wire.fakeKeys.python ?? "";
      const res = await fetch(`${proxy.url}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: fakeKey,
          batch: [
            { event: "view", distinct_id: "u1", uuid: "019ac9e2-0000-7000-8000-000000000001" },
          ],
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("retry-after")).toBe("7");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toEqual({ status: 1, forwarded: true });
      expect(received).toEqual(["POST /batch/"]);
      expect(proxy.exchanges[0]?.answeredBy).toBe("forward");
      expect(proxy.recordedFiles).toHaveLength(1);

      // Shut down upstream -> proxy must respond cleanly with 502 instead of hanging/crashing.
      await new Promise<void>((r) => upstream.close(() => r()));
      const downRes = await fetch(`${proxy.url}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: fakeKey,
          batch: [
            { event: "view2", distinct_id: "u1", uuid: "019ac9e2-0000-7000-8000-000000000002" },
          ],
        }),
      });
      expect(downRes.status).toBe(502);
    } finally {
      await proxy.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("supports intercept, custom upstream, responseHeaders, dynamic manifests, unlimited/protocol/path fault filters, drop, and unknown-route Basic/Bearer refusal", async () => {
    const exchangesSeen: string[] = [];
    let shouldFailUpstream = false;
    const proxy = await createRecorderProxy({
      manifests: [segmentManifest],
      upstream: {
        handle: async (req) => {
          if (shouldFailUpstream) throw new Error("boom");
          return {
            status: 201,
            headers: { "content-type": "application/json", "x-custom": "1" },
            body: { handled: req.path },
            answeredBy: "worker",
            meta: { tag: "custom-meta" },
          };
        },
      },
      responseHeaders: (req) => ({
        "access-control-allow-origin": req.headers.origin ?? "http://fallback.invalid",
      }),
      intercept: (req, res) => {
        if ((req.url ?? "").startsWith("/_ctrl/ping")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ pong: true }));
          return true;
        }
        return false;
      },
      onExchange: (ex) => {
        exchangesSeen.push(`${ex.answeredBy}:${ex.status}:${ex.path}`);
      },
    });

    try {
      // 1. Intercept bypasses SDK proxy completely.
      const ping = await fetch(`${proxy.url}/_ctrl/ping`);
      expect(ping.status).toBe(200);
      expect(await ping.json()).toEqual({ pong: true });
      expect(exchangesSeen).toHaveLength(0);

      // 2. Generic Bearer token on unknown route fails closed (403) with base CORS headers.
      const badBearer = await fetch(`${proxy.url}/unmapped/secret`, {
        method: "POST",
        headers: {
          authorization: "Bearer REAL_UNLISTED_TOKEN_XYZ",
          origin: "http://app.local",
        },
      });
      expect(badBearer.status).toBe(403);
      expect(badBearer.headers.get("access-control-allow-origin")).toBe("http://app.local");
      expect(proxy.getRefusedKeyCount()).toBe(1);

      // 3. Dynamic setManifests + protocol & pathPattern fault filtering with times: -1.
      proxy.setManifests([segmentManifest, posthogManifest]);
      proxy.setPlan([
        {
          status: 503,
          headers: { "retry-after": "4" },
          protocol: "posthog",
          pathPattern: /^\/batch\/?$/,
          routes: "ingest",
          times: -1,
        },
      ]);

      const fakeSegKey = segmentManifest.wire.fakeKeys.python ?? "";
      const fakePhKey = posthogManifest.wire.fakeKeys.python ?? "";

      // Segment ingest bypasses posthog-only fault and hits custom upstream.
      const segOk = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://web.local" },
        body: JSON.stringify({
          writeKey: fakeSegKey,
          batch: [{ type: "track", event: "A", messageId: "m1" }],
        }),
      });
      expect(segOk.status).toBe(201);
      expect(segOk.headers.get("access-control-allow-origin")).toBe("http://web.local");
      expect(await segOk.json()).toEqual({ handled: "/v1/batch" });

      // PostHog /batch/ hits unlimited (-1) fault twice in a row until cleared.
      for (let i = 0; i < 2; i++) {
        const phFail = await fetch(`${proxy.url}/batch/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            api_key: fakePhKey,
            batch: [
              { event: "e", distinct_id: "u1", uuid: "019ac9e2-0000-7000-8000-000000000010" },
            ],
          }),
        });
        expect(phFail.status).toBe(503);
        expect(phFail.headers.get("retry-after")).toBe("4");
      }
      expect(proxy.getPlan()).toHaveLength(1);

      // Clearing plan restores custom upstream; custom upstream error yields clean 502.
      proxy.setPlan([]);
      shouldFailUpstream = true;
      const errRes = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          writeKey: fakeSegKey,
          batch: [{ type: "track", event: "B", messageId: "m2" }],
        }),
      });
      expect(errRes.status).toBe(502);
      shouldFailUpstream = false;

      // Planned drop closes the socket and records answeredBy="drop".
      proxy.pushPlan({ action: "drop", times: 1, routes: "ingest" });
      await expect(
        fetch(`${proxy.url}/v1/batch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            writeKey: fakeSegKey,
            batch: [{ type: "track", event: "C", messageId: "m3" }],
          }),
        }),
      ).rejects.toThrow();

      expect(exchangesSeen).toEqual([
        "worker:201:/v1/batch",
        "plan:503:/batch/",
        "plan:503:/batch/",
        "upstream-error:502:/v1/batch",
        "drop:0:/v1/batch",
      ]);
    } finally {
      await proxy.close();
    }
  });

  it("allows listed Basic auth fake keys across BUILTIN_PROTOCOLS (B1), notifies onError on decode failure (B2), and enforces routes=known (N1)", async () => {
    const errorsSeen: unknown[] = [];
    const proxy = await createRecorderProxy({
      manifests: BUILTIN_PROTOCOLS,
      upstream: "stub",
      responseHeaders: () => ({ "access-control-allow-origin": "http://origin.local" }),
      onError: (err) => {
        errorsSeen.push(err);
      },
    });
    try {
      const segKey = segmentManifest.wire.fakeKeys.python ?? "";
      const segBasic = `Basic ${Buffer.from(`${segKey}:`).toString("base64")}`;
      const segRes = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: segBasic,
        },
        body: JSON.stringify({
          writeKey: segKey,
          batch: [{ type: "track", event: "BasicAuthCheck", messageId: "m-basic-1" }],
        }),
      });
      expect(segRes.status).toBe(200);

      const mpKey = mixpanelManifest.wire.fakeKeys.python ?? "";
      const mpBasic = `Basic ${Buffer.from(`${mpKey}:`).toString("base64")}`;
      const mpFlagsRes = await fetch(`${proxy.url}/flags/?mp_lib=swift`, {
        method: "GET",
        headers: { authorization: mpBasic },
      });
      expect(mpFlagsRes.status).toBe(200);

      // Unlisted Basic key on a classified route still fails closed with 403.
      const badBasic = `Basic ${Buffer.from("REAL_SECRET_KEY:").toString("base64")}`;
      const refusedRes = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: badBasic,
        },
        body: JSON.stringify({ batch: [] }),
      });
      expect(refusedRes.status).toBe(403);

      // Corrupt gzip calls onError, includes base CORS headers, and returns non-empty detail (B2).
      const badGzip = await fetch(`${proxy.url}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
        body: "not-valid-gzip",
      });
      expect(badGzip.status).toBe(400);
      expect(badGzip.headers.get("access-control-allow-origin")).toBe("http://origin.local");
      const badBody = (await badGzip.json()) as { error: string; detail: string };
      expect(badBody.error).toBe("decode_failed");
      expect(badBody.detail.length).toBeGreaterThan(0);
      expect(errorsSeen.length).toBe(1);

      // Unit checks for takePlannedFaultStep (N1, N5, N6):
      const plan = [
        { times: 1, routes: "all" as const }, // no status & not drop -> ignored (N5)
        { status: 503, times: 1, routes: "known" as const },
      ];
      expect(takePlannedFaultStep(plan, "unknown", null, "/unknown")).toBeNull();
      expect(takePlannedFaultStep(plan, "aux", "segment", "/v1/projects/x/settings")?.status).toBe(
        503,
      );
      expect(takePlannedFaultStep(plan, "ingest", "segment", "/v1/batch")).toBeNull();
    } finally {
      await proxy.close();
    }
  });

  it("folds all four recorders onto the shared createRecorderProxy (§5)", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const webhookSrc = fs.readFileSync(
      path.join(repoRoot, "harness/cli/record-webhook.ts"),
      "utf8",
    );
    const pySrc = fs.readFileSync(path.join(repoRoot, "apps/ingest/contract/run.ts"), "utf8");
    const webSrc = fs.readFileSync(path.join(repoRoot, "harness/recorders/web/record.mjs"), "utf8");
    const rnSrc = fs.readFileSync(
      path.join(repoRoot, "harness/recorders/rn/recorder/recorder.ts"),
      "utf8",
    );

    for (const [label, src] of [
      ["record-webhook.ts", webhookSrc],
      ["contract/run.ts", pySrc],
      ["web-recorder/record.mjs", webSrc],
      ["rn-recorder/recorder.ts", rnSrc],
    ] as const) {
      expect(src, `${label} must use createRecorderProxy`).toContain("createRecorderProxy");
    }
    expect(pySrc).not.toContain("createHttpsServer");
    expect(rnSrc).not.toContain("createServer(");
  });
});

describe("H4 unified `pnpm harness record` CLI dispatcher (§5)", () => {
  it("parses arguments strictly and dispatches across all four runtimes from manifests", () => {
    // 1. python-uv
    const pyParsed = parseRecordArgs([
      "mixpanel",
      "python",
      "--mode",
      "faults",
      "--upstream=stub",
      "--tls",
    ]);
    expect(pyParsed.ok).toBe(true);
    if (!pyParsed.ok) return;
    const pySender = resolveRecordSender(mixpanelManifest, pyParsed.sender);
    if (!pySender) throw new Error("expected pySender");
    expect(pySender.runtime).toBe("python-uv");
    const pyPlan = buildRecordDispatchPlan(mixpanelManifest, pySender, pyParsed, "/repo");
    expect(pyPlan.kind).toBe("spawn");
    if (pyPlan.kind === "spawn") {
      expect(pyPlan.args).toContain("/repo/apps/ingest/contract/run.ts");
      expect(pyPlan.args).toContain("--tls");
      expect(pyPlan.args).toContain("stub");
    }

    // 2. web-playwright
    const webParsed = parseRecordArgs([
      "posthog",
      "web",
      "--mode=payloads",
      "--profiles",
      "desktop",
    ]);
    expect(webParsed.ok).toBe(true);
    if (!webParsed.ok) return;
    const webSender = resolveRecordSender(posthogManifest, webParsed.sender);
    if (!webSender) throw new Error("expected webSender");
    expect(webSender.runtime).toBe("web-playwright");
    const webPlan = buildRecordDispatchPlan(posthogManifest, webSender, webParsed, "/repo");
    expect(webPlan.kind).toBe("spawn");
    if (webPlan.kind === "spawn") {
      expect(webPlan.args).toContain("/repo/harness/recorders/web/record.mjs");
      expect(webPlan.args).toContain("desktop");
    }
    // Explicit `--upstream worker` on web-playwright fails closed instead of silently using stub.
    const webWorkerParsed = parseRecordArgs(["posthog", "web", "--upstream", "worker"]);
    expect(webWorkerParsed.ok).toBe(true);
    if (webWorkerParsed.ok) {
      const webBlocked = buildRecordDispatchPlan(
        posthogManifest,
        webSender,
        webWorkerParsed,
        "/repo",
      );
      expect(webBlocked.kind).toBe("blocked");
      if (webBlocked.kind === "blocked") {
        expect(webBlocked.verdict).toBe("BLOCKED_ENV");
        expect(webBlocked.message).toContain("--upstream stub");
      }
    }
    const webStubParsed = parseRecordArgs(["posthog", "web", "--upstream=stub"]);
    expect(webStubParsed.ok).toBe(true);
    if (webStubParsed.ok) {
      expect(buildRecordDispatchPlan(posthogManifest, webSender, webStubParsed, "/repo").kind).toBe(
        "spawn",
      );
    }

    // 3. rn-expo (default BLOCKED_NEEDS_HUMAN; --interactive spawns recorder)
    const rnParsed = parseRecordArgs(["mixpanel", "rn-ios", "--upstream", "stub"]);
    expect(rnParsed.ok).toBe(true);
    if (!rnParsed.ok) return;
    const rnSender = resolveRecordSender(mixpanelManifest, rnParsed.sender);
    if (!rnSender) throw new Error("expected rnSender");
    expect(rnSender.runtime).toBe("rn-expo");
    const rnBlocked = buildRecordDispatchPlan(mixpanelManifest, rnSender, rnParsed, "/repo");
    expect(rnBlocked.kind).toBe("blocked");
    if (rnBlocked.kind === "blocked") {
      expect(rnBlocked.verdict).toBe("BLOCKED_NEEDS_HUMAN");
    }
    const rnInteractive = buildRecordDispatchPlan(
      mixpanelManifest,
      rnSender,
      { ...rnParsed, interactive: true },
      "/repo",
    );
    expect(rnInteractive.kind).toBe("spawn");

    // 4. vendor-webhook
    const whParsed = parseRecordArgs(["revenuecat", "--port", "0"]);
    expect(whParsed.ok).toBe(true);
    if (!whParsed.ok) return;
    const whSender = resolveRecordSender(revenuecatManifest, whParsed.sender);
    if (!whSender) throw new Error("expected whSender");
    expect(whSender.kind).toBe("vendor");
    const whPlan = buildRecordDispatchPlan(revenuecatManifest, whSender, whParsed, "/repo");
    expect(whPlan.kind).toBe("webhook-server");

    // Invalid flags rejected
    expect(parseRecordArgs(["posthog", "--mode", "bogus"]).ok).toBe(false);
    expect(parseRecordArgs(["posthog", "--unknown-flag"]).ok).toBe(false);
    expect(parseRecordArgs([]).ok).toBe(false);
  });
});
