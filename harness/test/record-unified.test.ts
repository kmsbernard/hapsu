import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRecordDispatchPlan, parseRecordArgs, resolveRecordSender } from "../cli/record.ts";
import { createRecorderProxy } from "../cli/recorder-proxy.ts";
import type { Format2FixtureFile } from "../core/index.ts";
import {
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
      expect(webPlan.args).toContain("/repo/poc/5/web-recorder/record.mjs");
      expect(webPlan.args).toContain("desktop");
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
