// spec: 6.2.webhooks
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProtocolInventory } from "../cli/inventory.ts";
import { collectPreflight, summarizeExportFixtures } from "../cli/preflight.ts";
import { startWebhookRecorder } from "../cli/record-webhook.ts";
import {
  inspectStateDir,
  renderStateDirTemplates,
  resolveHarnessStateDir,
} from "../cli/state-dir.ts";
import { hasProtocolAdapter, parseVerifyArgs, runVerify } from "../cli/verify.ts";
import {
  bytesToBase64,
  type CallsFile,
  type Format2FixtureFile,
  loadFixtureFile,
  validateApprovalsConfig,
  validateProjectsConfig,
} from "../core/index.ts";
import credentials from "../credentials.json" with { type: "json" };
import { revenuecatManifest, segmentManifest } from "../protocols/index.ts";
import { renderRevenueCatWebhook } from "../protocols/revenuecat/render.ts";
import { BUILTIN_SERVICES } from "../services/index.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = ["6.2.webhooks#contract-tests-proposed"] as const;

describe("H10 agent tooling: state dir, preflight, inventory, verify", () => {
  it("resolves state directory precedence: HAPSU_HARNESS_STATE_DIR > XDG_STATE_HOME > default", () => {
    expect(resolveHarnessStateDir({ HAPSU_HARNESS_STATE_DIR: "/tmp/custom-dir" })).toBe(
      path.resolve("/tmp/custom-dir"),
    );
    expect(resolveHarnessStateDir({ XDG_STATE_HOME: "/tmp/xdg-state" })).toBe(
      path.resolve("/tmp/xdg-state", "hapsu-harness"),
    );
    expect(resolveHarnessStateDir({})).toBe(
      path.join(os.homedir(), ".local", "state", "hapsu-harness"),
    );
  });

  it("rejects unedited placeholder templates in projects.json and approvals.json (N6)", () => {
    const templates = renderStateDirTemplates();
    const projRes = validateProjectsConfig(JSON.parse(templates.projectsJson));
    expect(projRes.ok).toBe(false);
    expect(projRes.errors.some((e) => e.includes("placeholder"))).toBe(true);

    const appRes = validateApprovalsConfig(JSON.parse(templates.approvalsJson));
    expect(appRes.ok).toBe(false);
  });

  it("refuses credentials.env wider than 0600, ignores HAPSU_HARNESS_STATE_DIR as credential, and enforces env precedence", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-state-test-"));
    try {
      const validProjects = {
        version: 1,
        projects: [
          {
            service: "posthog",
            role: "scratch",
            host: "https://us.i.posthog.com",
            project_id: "123",
          },
        ],
      };
      fs.writeFileSync(path.join(tmp, "projects.json"), JSON.stringify(validProjects), "utf8");
      const credPath = path.join(tmp, "credentials.env");
      fs.writeFileSync(credPath, "HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY=phc_test\n", "utf8");
      fs.chmodSync(credPath, 0o644);

      const wide = inspectStateDir({ HAPSU_HARNESS_STATE_DIR: tmp });
      expect(wide.state.projects?.projects.length).toBe(1);
      expect(wide.state.credentialsModeError).toContain("wider than 0600");
      expect(wide.state.credentialNames).toEqual([]);

      fs.chmodSync(credPath, 0o600);
      const tight = inspectStateDir({
        HAPSU_HARNESS_STATE_DIR: tmp,
        HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY: "env_wins",
      });
      expect(tight.state.credentialsModeError).toBeUndefined();
      expect(tight.state.credentialNames).toEqual(["HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY"]);
      expect(tight.credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY).toBe("env_wins");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("collectPreflight uses RUNNABLE (never PASS), agrees with verify on L2, and derives grid size dynamically (B4, N2)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-preflight-test-"));
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: path.join(tmp, "missing") });
      expect(report.stateDir.exists).toBe(false);
      expect(report.stateDir.stateVerdict).toBe("BLOCKED_ENV");
      expect(report.grid).toHaveLength(BUILTIN_SERVICES.length * 6);
      const expectedSeedServices = BUILTIN_SERVICES.filter(
        (s) => !("state" in s.import && "reason" in s.import),
      ).map((s) => s.service);
      expect(report.seedAges.map((s) => s.service)).toEqual(expectedSeedServices);
      expect(report.seedAges.every((s) => s.reason === "missing_ledger")).toBe(true);
      // Unrun readiness cells must never report "PASS".
      expect(report.grid.every((c) => (c.readiness as string) !== "PASS")).toBe(true);

      const rcL1 = report.grid.find(
        (c) => c.service === "revenuecat" && c.axis === "ingest" && c.level === 1,
      );
      const mpL1 = report.grid.find(
        (c) => c.service === "mixpanel" && c.axis === "ingest" && c.level === 1,
      );
      const rcL2 = report.grid.find(
        (c) => c.service === "revenuecat" && c.axis === "ingest" && c.level === 2,
      );
      const segL2 = report.grid.find(
        (c) => c.service === "segment" && c.axis === "ingest" && c.level === 2,
      );
      const phImportL1 = report.grid.find(
        (c) => c.service === "posthog" && c.axis === "import" && c.level === 1,
      );
      expect(rcL1?.readiness).toBe("RUNNABLE");
      expect(rcL1?.reason).toContain("Recorded replay runnable");
      expect(mpL1?.readiness).toBe("RUNNABLE");
      expect(mpL1?.reason).toContain("Recorded replay runnable");
      expect(phImportL1?.readiness).toBe("RUNNABLE");
      expect(phImportL1?.reason).toMatch(
        /^Export fixtures replay locally \(\d+ fixture\(s\): .*\b[1-9]\d* recorded\b/,
      );
      expect(hasProtocolAdapter(segmentManifest, "segment")).toBe(true);
      expect(hasProtocolAdapter(undefined, "mixpanel")).toBe(true);
      expect(hasProtocolAdapter(undefined, "unadapted_example")).toBe(false);
      expect(rcL2?.readiness).toBe("BLOCKED_NEEDS_HUMAN");
      expect(segL2?.state).toBe("ready");
      expect(
        segL2?.readiness ===
          (report.tools.uv?.available || report.tools.playwright?.available
            ? "RUNNABLE"
            : "BLOCKED_ENV"),
      ).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("summarizeExportFixtures requires valid replayable JSONL + seed.json pairs and rejects orphans or malformed metadata", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-export-preflight-"));
    try {
      const validMeta = {
        origin: "recorded",
        service: "posthog",
        generatorVersion: "v1",
        seed: "hapsu-seed-v1",
        day: "2026-12-05",
        now: "2026-12-05T16:00:04.916Z",
        projectId: "proj_posthog",
      };

      // 1. Missing export directory -> blocked
      expect(summarizeExportFixtures("posthog", tmp).hasFixtures).toBe(false);

      // 2. Empty version directory -> blocked
      const v1Dir = path.join(tmp, "fixtures", "posthog", "export", "v1");
      fs.mkdirSync(v1Dir, { recursive: true });
      expect(summarizeExportFixtures("posthog", tmp).hasFixtures).toBe(false);

      // 3. Orphan .seed.json without sibling .jsonl -> blocked
      fs.writeFileSync(path.join(v1Dir, "2026-12-05.seed.json"), JSON.stringify(validMeta), "utf8");
      const orphanSeed = summarizeExportFixtures("posthog", tmp);
      expect(orphanSeed.hasFixtures).toBe(false);
      expect(orphanSeed.reason).toContain("missing sibling .jsonl");

      // 4. Malformed JSON .seed.json with sibling .jsonl -> blocked
      fs.writeFileSync(path.join(v1Dir, "2026-12-05.jsonl"), "{}\n", "utf8");
      fs.writeFileSync(path.join(v1Dir, "2026-12-05.seed.json"), "{broken", "utf8");
      const badJson = summarizeExportFixtures("posthog", tmp);
      expect(badJson.hasFixtures).toBe(false);
      expect(badJson.reason).toContain("not valid JSON");

      // 5. Wrong-service, invalid-timestamp, or missing-field .seed.json -> blocked
      for (const badMeta of [
        { ...validMeta, service: "other" },
        { ...validMeta, now: "not-a-timestamp" },
        { ...validMeta, projectId: "" },
      ]) {
        fs.writeFileSync(path.join(v1Dir, "2026-12-05.seed.json"), JSON.stringify(badMeta), "utf8");
        const bad = summarizeExportFixtures("posthog", tmp);
        expect(bad.hasFixtures).toBe(false);
        expect(bad.reason).toContain("invalid or incomplete metadata");
      }

      // 6. Valid pair -> runnable, unless an orphan .jsonl is also present
      fs.writeFileSync(path.join(v1Dir, "2026-12-05.seed.json"), JSON.stringify(validMeta), "utf8");
      const ok = summarizeExportFixtures("posthog", tmp);
      expect(ok.hasFixtures).toBe(true);
      expect(ok.reason).toBe("Export fixtures replay locally (1 fixture(s): 1 recorded)");

      fs.writeFileSync(path.join(v1Dir, "2026-12-06.jsonl"), "{}\n", "utf8");
      const orphanJsonl = summarizeExportFixtures("posthog", tmp);
      expect(orphanJsonl.hasFixtures).toBe(false);
      expect(orphanJsonl.reason).toContain("missing sibling .seed.json");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parseVerifyArgs handles --level=N, --level N, rejects bare/unknown flags, and exits 2 on blocked cells (B1)", async () => {
    expect(parseVerifyArgs(["revenuecat", "ingest", "--level=2"])).toEqual({
      ok: true,
      service: "revenuecat",
      axis: "ingest",
      level: 2,
    });
    expect(parseVerifyArgs(["posthog", "import", "--level", "3"])).toEqual({
      ok: true,
      service: "posthog",
      axis: "import",
      level: 3,
    });
    expect(parseVerifyArgs(["revenuecat", "ingest", "--level"]).ok).toBe(false);
    expect(parseVerifyArgs(["revenuecat", "ingest", "--bogus"]).ok).toBe(false);
    expect(parseVerifyArgs(["revenuecat", "ingest", "--level=9"]).ok).toBe(false);

    // Blocked / unavailable cells exit 2 with BOTH `--level=2` and `--level 2`.
    // Its own empty state directory, so `mixpanel import` can never reach a live project (#355).
    const emptyState = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-verify-state-"));
    const prevStateDir = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = emptyState;
    try {
      expect(await runVerify(["revenuecat", "ingest", "--level=2"])).toBe(2);
      expect(await runVerify(["mixpanel", "import", "--level=2"])).toBe(2);
      expect(await runVerify(["segment", "import", "--level=1"])).toBe(2);
      expect(await runVerify(["revenuecat", "ingest", "--level"])).toBe(1);
    } finally {
      if (prevStateDir === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevStateDir;
      fs.rmSync(emptyState, { recursive: true, force: true });
    }

    // Top-level CLI `--help` / `-h` exits 0; unknown command exits 1.
    const cliEntry = path.resolve(import.meta.dirname, "../cli/index.ts");
    const helpRes = spawnSync(
      process.execPath,
      ["--experimental-strip-types", cliEntry, "--help"],
      {
        encoding: "utf8",
      },
    );
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("Usage: pnpm harness");
    const badRes = spawnSync(
      process.execPath,
      ["--experimental-strip-types", cliEntry, "not-a-command"],
      { encoding: "utf8" },
    );
    expect(badRes.status).toBe(1);
  });

  it("buildProtocolInventory walks ALL elements of batched arrays (B3) and inspects RevenueCat", async () => {
    const segInv = await buildProtocolInventory(segmentManifest);
    const segPy = segInv.senders.find((s) => s.senderId === "python");
    expect(segPy?.wireKeyPaths.some((p) => p.path === "batch[].properties.revenue")).toBe(true);
    expect(segPy?.wireKeyPaths.some((p) => p.path === "batch[].traits.plan")).toBe(true);

    const rcInv = await buildProtocolInventory(revenuecatManifest);
    expect(rcInv.senders[0]?.ingestFixtures).toBe(13);
    expect(rcInv.senders[0]?.rowCount).toBe(11);
    expect(
      rcInv.senders[0]?.columnFillRates.find((c) => c.column === "country_code")?.fillRatePct,
    ).toBe(81.8);
  });
});

describe("H12 RevenueCat webhook recorder & constructed fixture parity (B5, N4)", () => {
  it("throws when renderRevenueCatWebhook receives != 1 call", async () => {
    const rcEntry = credentials.webhooks.revenuecat[0];
    if (!rcEntry) throw new Error("missing revenuecat webhook entry");
    expect(rcEntry).toBeDefined();
    await expect(
      renderRevenueCatWebhook([], {
        key: rcEntry.token,
        now: new Date("2026-12-04T02:00:00.000Z"),
        eventIds: [],
      }),
    ).rejects.toThrow(/exactly 1 event/);
  });

  it("renders a bare INVOICE_ISSUANCE call with documented RC_BILLING defaults (no APP_STORE/price)", async () => {
    const rcEntry = credentials.webhooks.revenuecat[0];
    if (!rcEntry) throw new Error("missing revenuecat webhook entry");
    const rendered = await renderRevenueCatWebhook(
      [{ kind: "track", name: "INVOICE_ISSUANCE", user: "invoice_bare_user" }],
      {
        key: rcEntry.token,
        signingSecret: rcEntry.signing_secret,
        now: new Date("2026-12-04T02:10:00.000Z"),
        eventIds: ["rc-invoice-bare-1"],
      },
    );
    const parsed = JSON.parse(new TextDecoder().decode(rendered.body ?? new Uint8Array())) as {
      api_version: string;
      event: Record<string, unknown>;
    };
    expect(parsed.api_version).toBe("1.0");
    expect(parsed.event).toMatchObject({
      type: "INVOICE_ISSUANCE",
      store: "RC_BILLING",
      period_type: null,
      expiration_at_ms: null,
      entitlement_id: null,
      entitlement_ids: null,
      presented_offering_id: null,
      transaction_id: null,
      original_transaction_id: null,
      takehome_percentage: null,
      tax_percentage: null,
      commission_percentage: null,
      metadata: null,
      renewal_number: null,
      app_user_id: "invoice_bare_user",
      original_app_user_id: "invoice_bare_user",
    });
    expect(parsed.event).not.toHaveProperty("price");
    expect(parsed.event.price_in_purchased_currency).toBe(9);
  });

  it("matches every committed constructed RevenueCat fixture against renderRevenueCatWebhook(calls.json)", async () => {
    const dir = path.resolve(
      import.meta.dirname,
      "../../fixtures/revenuecat/webhook/1.0/constructed",
    );
    const rcEntry = credentials.webhooks.revenuecat[0];
    if (!rcEntry) throw new Error("missing revenuecat webhook entry");
    const fixtureFiles = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.endsWith(".rows.json") && !f.endsWith(".calls.json"))
      .sort();
    expect(fixtureFiles).toHaveLength(10);

    for (const file of fixtureFiles) {
      const f2 = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Format2FixtureFile;
      const callsPath = path.join(dir, `${f2.scenario}.calls.json`);
      expect(fs.existsSync(callsPath), `missing ${callsPath}`).toBe(true);
      const callsFile = JSON.parse(fs.readFileSync(callsPath, "utf8")) as CallsFile;
      const parsedBody = JSON.parse(f2.request.body_text ?? "{}") as { event: { id: string } };

      const rendered = await renderRevenueCatWebhook(callsFile.calls, {
        key: rcEntry.token,
        signingSecret: rcEntry.signing_secret,
        now: new Date(f2.received_at),
        eventIds: [parsedBody.event.id],
      });
      expect(bytesToBase64(rendered.body ?? new Uint8Array())).toBe(f2.request.body_base64);
      expect(rendered.headers["x-revenuecat-webhook-signature"]).toBe(
        f2.request.headers["x-revenuecat-webhook-signature"],
      );
    }
  });

  it("6.2.webhooks#contract-tests-proposed leaves only constructed scenarios uncovered", () => {
    expect(
      (revenuecatManifest.uncovered ?? []).map((entry) => [entry.target, entry.recordingWaiverId]),
    ).toEqual([["webhook:constructed-scenarios", "revenuecat-webhook-deliveries"]]);
  });

  // Body digests come from each recorder session's provenance.json: the committed bytes are the
  // delivered bytes. RevenueCat's real signing secret is not committed, so the signatures
  // themselves are verified in the run report, not here.
  it.each([
    {
      file: "initial-purchase-01.json",
      type: "INITIAL_PURCHASE",
      signed: false,
      sha256: "c275aba0f5538aead99cb93b35b2d66d1637e2e711d63aacf11973a93074fd4c",
    },
    {
      file: "initial-purchase-signed-01.json",
      type: "INITIAL_PURCHASE",
      signed: true,
      sha256: "480bdbf9892b635b79b33f439bf06532b1b0fe046cf7d3121c6a5f322d99f6af",
    },
    {
      file: "test-event-01.json",
      type: "TEST",
      signed: true,
      sha256: "fbaa7d5b7a8714f958608caae899dbd483e32b90e924883df93e7a748eae49bd",
    },
  ])(
    "6.2.webhooks#contract-tests-proposed commits the live delivery $file byte for byte",
    ({ file, type, signed, sha256 }) => {
      const rel = `fixtures/revenuecat/webhook/1.0/recorded/${file}`;
      const raw = JSON.parse(
        fs.readFileSync(path.resolve(import.meta.dirname, "../..", rel), "utf8"),
      ) as Format2FixtureFile;
      const loaded = loadFixtureFile(rel, raw, revenuecatManifest);
      expect(loaded.origin).toBe("recorded");
      expect(loaded.wire).toBe("original");
      const bytes = Buffer.from(raw.request.body_base64, "base64");
      expect(bytes.toString("utf8")).toBe(raw.request.body_text);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
      const { event } = JSON.parse(raw.request.body_text ?? "{}") as {
        event: Record<string, unknown>;
      };
      expect(event.type).toBe(type);
      expect(event.environment).toBe("SANDBOX");
      const signature = raw.request.headers["x-revenuecat-webhook-signature"];
      if (signed) expect(signature).toMatch(/^t=\d{10},v1=[0-9a-f]{64}$/);
      else expect(signature).toBeUndefined();
    },
  );

  it("records real HTTP webhook deliveries to Format 2 files and refuses non-fake keys (B5)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rc-recorder-"));
    const rcEntry = credentials.webhooks.revenuecat[0];
    const vendorSender = revenuecatManifest.senders[0];
    if (!rcEntry || !vendorSender) throw new Error("missing revenuecat config");
    const recorder = await startWebhookRecorder({
      manifest: revenuecatManifest,
      sender: vendorSender,
      outDir: tmp,
      scenario: "sandbox-purchase",
    });

    try {
      // 1. Real/unlisted token is refused fail-closed (403, nothing written).
      const badRes = await fetch(`${recorder.url}/webhooks/revenuecat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer REAL_PRODUCTION_TOKEN_DO_NOT_RECORD",
        },
        body: JSON.stringify({ api_version: "1.0", event: { id: "bad", type: "TEST" } }),
      });
      expect(badRes.status).toBe(403);
      expect(recorder.recordedFiles).toHaveLength(0);

      // 2. Signed delivery with fake token is answered 200 { ok: true } and written as Format 2.
      const rendered = await renderRevenueCatWebhook(
        [{ kind: "track", name: "INITIAL_PURCHASE", user: "sandbox_u1" }],
        {
          key: rcEntry.token,
          signingSecret: rcEntry.signing_secret,
          now: new Date(),
          eventIds: ["rc-rec-001"],
        },
      );
      const okRes = await fetch(`${recorder.url}${rendered.path}`, {
        method: rendered.method,
        headers: rendered.headers,
        body: Buffer.from(rendered.body ?? new Uint8Array()),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });
      expect(recorder.recordedFiles).toHaveLength(1);

      const savedPath = recorder.recordedFiles[0];
      if (!savedPath) throw new Error("missing recorded file");
      const savedRaw = JSON.parse(fs.readFileSync(savedPath, "utf8"));
      const loaded = loadFixtureFile(
        "fixtures/revenuecat/webhook/1.0/recorded/sandbox-purchase-01.json",
        savedRaw,
        revenuecatManifest,
      );
      expect(loaded.format).toBe(2);
      expect(loaded.origin).toBe("recorded");
      expect(loaded.wire).toBe("original");
      expect(loaded.request.headers["x-revenuecat-webhook-signature"]).toBe(
        rendered.headers["x-revenuecat-webhook-signature"],
      );
    } finally {
      await recorder.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
