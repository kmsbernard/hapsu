import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CloudflareApi, isWorkflowNonTerminal } from "../src/cf/api.ts";
import { type BlockerCode, buildPreflightBlocker, toRemediationJson } from "../src/cf/blockers.ts";
import {
  checkImportTokenDetailed,
  isAllowedBrowserUrl,
  normalizeAllowedBrowserUrl,
} from "../src/cf/context.ts";
import { instanceNames } from "../src/cf/naming.ts";
import {
  importTokenTemplateUrl,
  offerBrowserOpen,
  PERMISSION_GROUP_IDS,
  pasteAndVerify,
  resolveDeployTokenAndAccount,
} from "../src/cf/tokens-guide.ts";
import { CANCEL_ANSWER, createClackUi, createPromptUi } from "../src/cf/ui.ts";
import {
  classifyRawKeyChunk,
  MAX_WAIT_TIMEOUT_MS,
  runWaitController,
  type WaitKeyAction,
} from "../src/cf/wait-controller.ts";
import { type Io, Redactor } from "../src/io.ts";
import { main } from "../src/main.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";

const NAME = "hapsu-dxabc123";
const N = instanceNames(NAME);

function makeTestIo() {
  let out = "";
  let err = "";
  const answers: string[] = [];
  const io: Io = {
    env: {},
    interactive: true,
    fetch: async () => new Response("unexpected", { status: 500 }),
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    readStdin: async () => "",
    prompt: async () => answers.shift() ?? "",
    sleep: async () => {},
    now: () => new Date("2026-06-20T12:00:00Z"),
  };
  return { io, answers, stdout: () => out, stderr: () => err };
}

describe("Step 4: wait-controller & ui extensions", () => {
  it("classifies d/D as detach only when allowDetach is enabled and ignores pasted bursts", () => {
    expect(classifyRawKeyChunk("d")).toBe("ignore");
    expect(classifyRawKeyChunk("D")).toBe("ignore");
    expect(classifyRawKeyChunk("d", { allowDetach: true })).toBe("detach");
    expect(classifyRawKeyChunk("D", { allowDetach: true })).toBe("detach");
    expect(classifyRawKeyChunk("detach", { allowDetach: true })).toBe("ignore");
    expect(classifyRawKeyChunk("\x1b[A", { allowDetach: true })).toBe("ignore");
    expect(classifyRawKeyChunk("\x03", { allowDetach: true })).toBe("cancel");
  });

  it("runWaitController supports detach, cancelAsDetach, live onStatus, NaN/32-bit timeout clamping, and rate-limit restore", async () => {
    const delays: number[] = [];
    const statuses: string[] = [];
    let sendKey: ((action: WaitKeyAction) => void) | undefined;

    const promise = runWaitController({
      intervalMs: 1_000,
      timeoutMs: 10_000_000_000, // exceeds 2^31 - 1
      cancelAsDetach: true,
      setTimer: (fn, ms) => {
        delays.push(ms);
        return setTimeout(fn, 60_000);
      },
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      probe: async () => ({ ok: false, detail: "Batch 2/10 · stage" }),
      onStatus: (msg) => statuses.push(msg),
      subscribeKey: (cb) => {
        sendKey = cb;
        return () => {};
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(delays[0]).toBe(MAX_WAIT_TIMEOUT_MS);
    expect(statuses).toContain("Batch 2/10 · stage");

    sendKey?.("cancel");
    expect(await promise).toEqual({ kind: "detached" });

    // NaN timeoutMs falls back safely to 900_000 ms (never 1 ms!)
    const nanDelays: number[] = [];
    let sendKeyNan: ((action: WaitKeyAction) => void) | undefined;
    const pNan = runWaitController({
      timeoutMs: Number.NaN,
      setTimer: (fn, ms) => {
        nanDelays.push(ms);
        return setTimeout(fn, 60_000);
      },
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      probe: async () => ({ ok: false }),
      subscribeKey: (cb) => {
        sendKeyNan = cb;
        return () => {};
      },
    });
    expect(nanDelays[0]).toBe(900_000);
    sendKeyNan?.("detach");
    expect(await pNan).toEqual({ kind: "detached" });
  });

  it("createClackUi restores original spinner label after a transient HTTP 429 on init wait screens", async () => {
    const input = new PassThrough();
    const { io, stderr } = makeTestIo();
    const ui = createClackUi(io, { input });

    let tick = 0;
    const outcome = await ui.waitForCondition({
      message: "Waiting for R2 enablement...",
      intervalMs: 50,
      timeoutMs: 5_000,
      probe: async () => {
        tick++;
        if (tick === 1) return { ok: false, rateLimited: true, retryAfterMs: 50 };
        if (tick === 2) return { ok: false }; // normal non-rate-limited probe with no detail
        return { ok: true };
      },
    });
    expect(outcome.kind).toBe("resolved");
    const errOut = stderr();
    const rlIdx = errOut.indexOf("Rate limited by Cloudflare");
    const restoreIdx = errOut.lastIndexOf("Waiting for R2 enablement");
    expect(rlIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeGreaterThan(rlIdx);
  });

  it("createClackUi & createPromptUi support spinner.message(), default/custom hintLine, live onStatus, d-key guard, and clean detach", async () => {
    // 1. createClackUi with PassThrough input: live status + `d` key detach + default detach hint
    const input = new PassThrough();
    const { io, stderr } = makeTestIo();
    const ui = createClackUi(io, { input });

    const spin = ui.spinner("Starting...");
    spin.message?.("Batch 1/5");
    spin.message?.("Batch 1/5"); // duplicate skipped
    spin.stop("Done");
    expect(stderr()).toContain("Batch 1/5");

    const statuses: string[] = [];
    let probes = 0;
    let interrupted = false;
    const outcome = await ui.waitForCondition({
      message: "Importing...",
      allowDetach: true,
      cancelAsDetach: true,
      onInterrupt: () => {
        interrupted = true;
      },
      detachedMessage: "Detached cleanly",
      intervalMs: 100,
      timeoutMs: 10_000,
      onStatus: (m) => {
        statuses.push(m);
        if (statuses.length === 1) input.write("d\n");
      },
      probe: async () => {
        probes++;
        return { ok: false, detail: `Batch ${probes}/5 · loading` };
      },
    });
    expect(outcome).toEqual({ kind: "detached" });
    expect(interrupted).toBe(false);
    expect(statuses[0]).toBe("Batch 1/5 · loading");
    expect(stderr()).toContain("d / Ctrl+C: detach");
    expect(stderr()).toContain("Detached cleanly");

    // 2. Without allowDetach, `d` is ignored and `m` still opens menu
    const input2 = new PassThrough();
    const t2 = makeTestIo();
    const ui2 = createClackUi(t2.io, { input: input2 });
    let p2Count = 0;
    const outNoDetach = await ui2.waitForCondition({
      message: "Checking...",
      intervalMs: 100,
      timeoutMs: 5_000,
      probe: async () => {
        p2Count++;
        if (p2Count === 1) {
          setTimeout(() => {
            input2.write("d\n");
            input2.write("m\n");
          }, 5);
        }
        return { ok: false };
      },
    });
    expect(outNoDetach).toEqual({ kind: "menu" });

    // 3. createPromptUi: `d` detaches with allowDetach, and Ctrl+C with cancelAsDetach returns detached
    const p = makeTestIo();
    p.answers.push("d", CANCEL_ANSWER);
    const promptUi = createPromptUi(p.io);
    const outD = await promptUi.waitForCondition({
      message: "Tailing...",
      allowDetach: true,
      probe: async () => ({ ok: false, detail: "Batch 1/2" }),
    });
    expect(outD).toEqual({ kind: "detached" });

    const outCtrlC = await promptUi.waitForCondition({
      message: "Tailing...",
      allowDetach: true,
      cancelAsDetach: true,
      probe: async () => ({ ok: false, detail: "Batch 1/2" }),
    });
    expect(outCtrlC).toEqual({ kind: "detached" });
    expect(p.stderr()).toContain("Batch 1/2");
  });
});

describe("Step 4: browser allowlist, import-scoped token probes & tokens-guide", () => {
  it("normalizeAllowedBrowserUrl & isAllowedBrowserUrl enforce strict origin allowlist and reject control chars/bypasses", () => {
    expect(normalizeAllowedBrowserUrl("https://dash.cloudflare.com/?to=/:account/api-tokens")).toBe(
      "https://dash.cloudflare.com/?to=/:account/api-tokens",
    );
    expect(isAllowedBrowserUrl("https://us.posthog.com/settings/user-api-keys")).toBe(true);
    expect(isAllowedBrowserUrl("https://eu.posthog.com/settings/user-api-keys")).toBe(true);
    expect(isAllowedBrowserUrl("https://app.posthog.com/project/123")).toBe(true);

    // Self-hosted PostHog ONLY allowed when its exact origin is in allowedOrigins AND exact path matches
    expect(
      isAllowedBrowserUrl("https://posthog.acme.dev/settings/user-api-keys", {
        allowedOrigins: ["https://posthog.acme.dev"],
      }),
    ).toBe(true);
    // Without allowedOrigins, arbitrary public hosts ending in /settings/user-api-keys are REJECTED
    expect(isAllowedBrowserUrl("https://posthog.acme.dev/settings/user-api-keys")).toBe(false);
    // Nested prefix path rejected even with matching allowedOrigin
    expect(
      isAllowedBrowserUrl("https://posthog.acme.dev/anything/settings/user-api-keys", {
        allowedOrigins: ["https://posthog.acme.dev"],
      }),
    ).toBe(false);

    for (const bad of [
      "http://us.posthog.com/settings/user-api-keys",
      "https://localhost/settings/user-api-keys",
      "https://127.0.0.1/settings/user-api-keys",
      "https://192.168.1.5/settings/user-api-keys",
      "https://posthog.local/settings/user-api-keys",
      "https://user:pass@us.posthog.com/settings/user-api-keys",
      "https://evil.example/anything/settings/user-api-keys",
      "https://us.posthog.com.evil.example/settings/user-api-keys",
      "https://evil.example\\@us.posthog.com/settings/user-api-keys",
      "https://dash.cloudflare.com/\n--args",
      "https://evil.example.com/phish",
      "javascript:alert(1)",
    ]) {
      expect(
        isAllowedBrowserUrl(bad, { allowedOrigins: ["https://posthog.acme.dev"] }),
        `expected reject for ${bad}`,
      ).toBe(false);
    }
  });

  it("importTokenTemplateUrl requests ONLY Workers Scripts Edit and checkImportTokenDetailed probes only scripts + workflows", async () => {
    const url = importTokenTemplateUrl();
    expect(url).toContain(PERMISSION_GROUP_IDS.workersScriptsWrite);
    expect(url).not.toContain(PERMISSION_GROUP_IDS.workersR2StorageWrite);
    expect(url).not.toContain(PERMISSION_GROUP_IDS.pipelinesWrite);
    expect(url).not.toContain(PERMISSION_GROUP_IDS.workersContainersWrite);

    const paths: string[] = [];
    const okRes = await checkImportTokenDetailed(
      "tok_workers_only_12345678",
      CF_ACCOUNT,
      async (input) => {
        const u = new URL(String(input));
        paths.push(u.pathname);
        if (u.pathname.endsWith("/tokens/verify")) {
          return Response.json({ success: true, result: { status: "active" } });
        }
        return Response.json({ success: true, result: [] });
      },
    );
    expect(okRes.status).toBe("active");
    expect(okRes.workersScriptsOk).toBe(true);
    expect(okRes.checks.every((c) => c.ok)).toBe(true);
    expect(paths.some((p) => p.includes("/r2/"))).toBe(false);
    expect(paths.some((p) => p.includes("/pipelines/"))).toBe(false);
    expect(paths.some((p) => p.includes("/containers/"))).toBe(false);

    // 403 maps to cf_token_missing_workers_edit
    const denied = await checkImportTokenDetailed(
      "tok_workers_denied_12345",
      CF_ACCOUNT,
      async (input) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("/tokens/verify")) {
          return Response.json({ success: true, result: { status: "active" } });
        }
        return Response.json(
          { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
          { status: 403 },
        );
      },
    );
    expect(denied.checks.some((c) => !c.ok && c.blocker === "cf_token_missing_workers_edit")).toBe(
      true,
    );
  });

  it("resolveDeployTokenAndAccount with purpose: 'import' shows import template/copy and accepts a Workers-Scripts-only token", async () => {
    const opened: { url: string; allowedOrigins?: readonly string[] }[] = [];
    const { io, answers, stderr } = makeTestIo();
    answers.push("n", "tok_import_workers_only_99999");
    const ui = createPromptUi(io);
    const redactor = new Redactor();

    const result = await resolveDeployTokenAndAccount({
      purpose: "import",
      env: {},
      io,
      ui,
      redactor,
      openBrowser: async (u, opts) => {
        opened.push({
          url: u,
          ...(opts?.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
        });
        return true;
      },
      fetch: async (input) => {
        const u = new URL(String(input));
        if (u.pathname === "/client/v4/accounts") {
          return Response.json({ success: true, result: [{ id: CF_ACCOUNT, name: "Acme" }] });
        }
        if (u.pathname.endsWith("/tokens/verify")) {
          return Response.json({ success: true, result: { status: "active" } });
        }
        if (u.pathname.includes("/workers/scripts") || u.pathname.includes("/workflows")) {
          return Response.json({ success: true, result: [] });
        }
        return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
      },
      retry: { sleep: async () => {} },
    });

    expect(result.deploy).toBe("tok_import_workers_only_99999");
    expect(result.accountId).toBe(CF_ACCOUNT);
    expect(result.pastedDeploy).toBe(true);
    expect(stderr()).toContain("Create Cloudflare token for import");
    expect(stderr()).toContain(importTokenTemplateUrl());

    // Exported offerBrowserOpen forwards allowedOrigins & pasteAndVerify uses custom validator
    const helperIo = makeTestIo();
    helperIo.answers.push("y", "short", "phx_custom_valid_key_123456");
    const helperUi = createPromptUi(helperIo.io);
    await offerBrowserOpen(
      helperUi,
      async (u, opts) => {
        opened.push({
          url: u,
          ...(opts?.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
        });
        return true;
      },
      "https://posthog.acme.dev/settings/user-api-keys",
      "PostHog key",
      "Create a Personal API Key.",
      {
        reminder: null,
        openedMessage: "Opened PostHog.",
        allowedOrigins: ["https://posthog.acme.dev"],
      },
    );
    expect(opened).toEqual([
      {
        url: "https://posthog.acme.dev/settings/user-api-keys",
        allowedOrigins: ["https://posthog.acme.dev"],
      },
    ]);
    expect(helperIo.stderr()).not.toContain("Cloudflare shows the token value once");

    const pasted = await pasteAndVerify({
      ui: helperUi,
      io: helperIo.io,
      redactor,
      secretLabel: "posthog",
      validate: (v) => (v.startsWith("phx_") ? undefined : "Must start with phx_"),
      promptMessage: "Paste PostHog key",
      retryMessage: "Retry?",
      failTitle: "Failed",
      verify: async (key) => ({ ok: true, value: key.length }),
    });
    expect(pasted.token).toBe("phx_custom_valid_key_123456");
  });
});

describe("Step 4: blockers, workflow statuses, API endpoints, upgrade guard & status import row", () => {
  it.each([
    ["queued", true],
    ["running", true],
    ["paused", true],
    ["waiting", true],
    ["waitingForPause", true],
    ["rollingBack", true],
    ["unknown", true],
    ["futureActiveState", true],
    ["complete", false],
    ["errored", false],
    ["terminated", false],
    ["", false],
    [undefined, false],
  ] as const)("isWorkflowNonTerminal(%j) -> %s", (status, expected) => {
    expect(isWorkflowNonTerminal(status)).toBe(expected);
  });

  it("builds all 7 new import blockers with instanceName substitution, fixOverride, and zero raw account IDs", () => {
    const codes: BlockerCode[] = [
      "import_already_running",
      "jobs_workflow_busy_for_secret",
      "cf_token_missing_workers_edit",
      "posthog_auth_failed",
      "posthog_host_unreachable",
      "jobs_worker_outdated",
      "verify_baseline_missing",
    ];
    for (const code of codes) {
      const b = buildPreflightBlocker(code, {
        accountId: CF_ACCOUNT,
        accountName: "Acme",
        instanceName: NAME,
      });
      expect(b.explanation).not.toContain("<instance>");
      expect(b.steps.join(" ")).not.toContain("<instance>");
      const rem = toRemediationJson(b, NAME);
      expect(rem.code).toBe(code);
      expect(rem.title.length).toBeGreaterThan(0);
      expect(rem.fix.length).toBeGreaterThan(0);
      expect(rem.fix).not.toContain("<instance>");
      expect(JSON.stringify(rem)).not.toContain(CF_ACCOUNT);
    }

    const withOverride = buildPreflightBlocker("verify_baseline_missing", {
      instanceName: NAME,
      fixOverride: `Run: npx @hapsu/cli import posthog --name ${NAME} --from 2026-06-09 --to 2026-06-09`,
    });
    expect(toRemediationJson(withOverride, NAME).fix).toContain(
      "--from 2026-06-09 --to 2026-06-09",
    );
  });

  it("CloudflareApi verifies exact REST contracts for workerSettings, deleteWorkerSecret, listWorkflowInstances, and terminateWorkflowInstance", async () => {
    const requests: { method: string; url: string; body?: unknown }[] = [];
    const fake = new FakeCloudflare();
    fake.workers.set(N.worker.jobs, {
      config: { limits: { subrequests: 50_000 }, vars: { HAPSU_NAMESPACE: "hapsu" } },
      secrets: { HAPSU_CATALOG_TOKEN: "tok", POSTHOG_API_KEY: "phx_tmp" },
      workersDev: false,
    });
    fake.workflows.set(N.importWorkflow, N.worker.jobs);
    fake.workflowInstances.set(N.importWorkflow, [
      { id: "old-run", status: "complete", created_on: "2026-06-18T00:00:00Z" },
      { id: "new-run", status: "running", created_on: "2026-06-20T10:00:00Z" },
      { id: "rb-run", status: "rollingBack", created_on: "2026-06-20T11:00:00Z" },
    ]);

    const spyFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      let parsedBody: unknown;
      if (typeof init?.body === "string") {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      requests.push({
        method: init?.method ?? "GET",
        url,
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      });
      return fake.fetch(input, init);
    };

    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, spyFetch, { sleep: async () => {} });

    const settings = await api.workerSettings(N.worker.jobs);
    expect(settings.limits?.subrequests).toBe(50_000);
    expect(settings.bindings.some((b) => b.name === "POSTHOG_API_KEY")).toBe(true);

    const list = await api.listWorkflowInstances(N.importWorkflow);
    expect(list.map((i) => i.id)).toEqual(["rb-run", "new-run", "old-run"]);

    const runningOnly = await api.listWorkflowInstances(N.importWorkflow, { status: "running" });
    expect(runningOnly.map((i) => i.id)).toEqual(["new-run"]);
    expect(requests.some((r) => r.url.includes("status=running"))).toBe(true);

    await api.terminateWorkflowInstance(N.importWorkflow, "new-run");
    expect(
      requests.find((r) => r.method === "PATCH" && r.url.includes("/new-run/status"))?.body,
    ).toEqual({ status: "terminate", rollback: true });

    await api.terminateWorkflowInstance(N.importWorkflow, "rb-run", { rollback: false });
    expect(
      requests.find((r) => r.method === "PATCH" && r.url.includes("/rb-run/status"))?.body,
    ).toEqual({ status: "terminate" });

    await api.deleteWorkerSecret(N.worker.jobs, "POSTHOG_API_KEY");
    expect(
      requests.some(
        (r) =>
          r.method === "DELETE" &&
          r.url.includes("/secrets/POSTHOG_API_KEY") &&
          r.url.includes("url_encoded=true"),
      ),
    ).toBe(true);
    expect(fake.workers.get(N.worker.jobs)?.secrets.POSTHOG_API_KEY).toBeUndefined();
    // Second delete is idempotent (404 treated as done)
    await api.deleteWorkerSecret(N.worker.jobs, "POSTHOG_API_KEY");
  });

  it("hapsu upgrade refuses on running/rollingBack (incl. --dry-run and full upgrade), wraps 403, ignores 404, and status shows verify/watermark/unknown/key", async () => {
    const fake = new FakeCloudflare();
    const runCf = async (argv: string[], fetchOverride?: typeof fetch) => {
      let stdout = "";
      let stderr = "";
      const code = await main(argv, {
        env: {
          CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
          HAPSU_DATA_TOKEN: DATA_TOKEN,
          HAPSU_SQL_TOKEN: SQL_TOKEN,
          // Never read or write the developer's own ~/.config/hapsu.
          HAPSU_NO_STORED_AUTH: "1",
          HAPSU_CONFIG_DIR: "/nonexistent/hapsu-test-config",
        },
        interactive: false,
        fetch: fetchOverride ?? fake.fetch,
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
        readStdin: async () => "",
        prompt: async () => "",
        sleep: async () => {},
        now: () => new Date("2026-06-20T12:00:00Z"),
        cf: {
          wrangler: () => fake.wrangler(),
          dockerAvailable: async () => true,
          s3Endpoint: "https://s3.fake.test",
        },
      });
      return { code, stdout, stderr };
    };

    expect((await runCf(["init", "--name", NAME])).code).toBe(0);

    // Status with no runs yet and no POSTHOG_API_KEY
    const stEmpty = await runCf(["status", "--name", NAME, "--json"]);
    expect(stEmpty.code, stEmpty.stderr).toBe(0);
    const emptyJson = JSON.parse(stEmpty.stdout);
    expect(emptyJson.import).toEqual({
      workflow: N.importWorkflow,
      readable: true,
      latest_run: null,
      watermark_day: null,
      posthog_api_key_stored: false,
    });
    expect(emptyJson.resources.some((r: { kind: string }) => r.kind === "import")).toBe(false);

    // Seed a rollingBack ImportWorkflow instance -> blocks full upgrade, --only jobs, AND --dry-run!
    fake.workflowInstances.set(N.importWorkflow, [
      { id: "imp-rb-1", status: "rollingBack", created_on: "2026-06-20T11:00:00Z" },
    ]);
    for (const argv of [
      ["upgrade", "--name", NAME, "--verify-timeout", "0"],
      ["upgrade", "--name", NAME, "--only", "jobs", "--verify-timeout", "0"],
      ["upgrade", "--name", NAME, "--only", "jobs", "--dry-run"],
    ]) {
      const blocked = await runCf(argv);
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain("imp-rb-1");
      expect(blocked.stderr).toContain("rollingBack");
    }

    // --only ingest and --only mcp still succeed while import is rollingBack
    expect(
      (await runCf(["upgrade", "--name", NAME, "--only", "ingest", "--verify-timeout", "0"])).code,
    ).toBe(0);
    expect(
      (await runCf(["upgrade", "--name", NAME, "--only", "mcp", "--verify-timeout", "0"])).code,
    ).toBe(0);

    // 403 on listWorkflowInstances fails closed with explanatory prefix
    const forbidden = await runCf(
      ["upgrade", "--name", NAME, "--only", "jobs", "--dry-run"],
      async (input, init) => {
        if (String(input).includes(`/workflows/${N.importWorkflow}/instances`)) {
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "denied" }] },
            { status: 403 },
          );
        }
        return fake.fetch(input, init);
      },
    );
    expect(forbidden.code).toBe(1);
    expect(forbidden.stderr).toContain("could not check for an active PostHog import");

    // Status when listWorkflowInstances fails -> readable: false, "unknown"
    const stUnreadable = await runCf(["status", "--name", NAME, "--json"], async (input, init) => {
      if (String(input).includes(`/workflows/${N.importWorkflow}/instances`)) {
        return Response.json(
          { success: false, errors: [{ code: 10000, message: "denied" }] },
          { status: 403 },
        );
      }
      return fake.fetch(input, init);
    });
    expect(stUnreadable.code).toBe(0);
    expect(JSON.parse(stUnreadable.stdout).import.readable).toBe(false);

    // Completed import followed by a newer --verify run -> upgrade allowed, status preserves watermark!
    fake.workflowInstances.set(N.importWorkflow, [
      {
        id: "imp-done-1",
        status: "complete",
        created_on: "2026-06-20T10:00:00Z",
        output: {
          action: "import",
          status: "loaded",
          watermark: { last_completed_day: "2026-06-17" },
        },
      },
      {
        id: "ver-done-2",
        status: "complete",
        created_on: "2026-06-20T11:30:00Z",
        output: { action: "verify", status: "verified", ok: true },
      },
    ]);
    const allowed = await runCf([
      "upgrade",
      "--name",
      NAME,
      "--only",
      "jobs",
      "--verify-timeout",
      "0",
    ]);
    expect(allowed.code, allowed.stderr).toBe(0);

    const jobsWorker = fake.workers.get(N.worker.jobs);
    if (jobsWorker) jobsWorker.secrets.POSTHOG_API_KEY = "phx_still_stored";

    const stText = await runCf(["status", "--name", NAME]);
    expect(stText.code, stText.stderr).toBe(0);
    expect(stText.stdout).toContain("verify complete (watermark 2026-06-17)");
    expect(stText.stdout).toContain("Import key");
    expect(stText.stdout).toContain("--cleanup-secret");

    const stJson = await runCf(["status", "--name", NAME, "--json"]);
    expect(JSON.parse(stJson.stdout).import).toEqual({
      workflow: N.importWorkflow,
      readable: true,
      latest_run: {
        id: "ver-done-2",
        status: "complete",
        action: "verify",
        created_on: "2026-06-20T11:30:00Z",
      },
      watermark_day: "2026-06-17",
      posthog_api_key_stored: true,
    });

    // Active running import -> status shows live Batch X/Y progress + Import run --attach hint!
    fake.workflowInstances.set(N.importWorkflow, [
      {
        id: "imp-active-3",
        status: "running",
        created_on: "2026-06-20T12:00:00Z",
        params: { action: "import" },
        steps: [
          {
            name: "prepare-run-1",
            success: true,
            output:
              '{"job":"prepare-run","report":{"batch_count":73,"batches":[{"index":1[truncated output]',
          },
          { name: "load b010 2026-01-18-1", success: null },
        ],
      },
    ]);
    const stRunningText = await runCf(["status", "--name", NAME]);
    expect(stRunningText.code, stRunningText.stderr).toBe(0);
    expect(stRunningText.stdout).toContain("running · Batch 10/73 · loading 2026-01-18");
    expect(stRunningText.stdout).toContain("Import run");
    expect(stRunningText.stdout).toContain(`--name ${NAME} --attach`);

    const stRunningJson = await runCf(["status", "--name", NAME, "--json"]);
    expect(JSON.parse(stRunningJson.stdout).import.latest_run).toMatchObject({
      id: "imp-active-3",
      status: "running",
      action: "import",
      progress: "Batch 10/73 · loading 2026-01-18",
    });

    // If getWorkflowInstance fails (HTTP 500) on an active run, `hapsu status` falls back cleanly!
    const stRunningErr = await runCf(["status", "--name", NAME], async (input, init) => {
      if (String(input).includes(`/workflows/${N.importWorkflow}/instances/imp-active-3`)) {
        return Response.json(
          { success: false, errors: [{ code: 5000, message: "transient error" }] },
          { status: 500 },
        );
      }
      return fake.fetch(input, init);
    });
    expect(stRunningErr.code, stRunningErr.stderr).toBe(0);
    expect(stRunningErr.stdout).toContain("running (imp-active-3)");
    expect(stRunningErr.stdout).not.toContain("Running on Cloudflare");

    // A Mixpanel run and secret are named as such, also when only the params tell the source.
    const jobsSecrets = fake.workers.get(N.worker.jobs)?.secrets ?? {};
    jobsSecrets.MIXPANEL_SERVICE_ACCOUNT = "user:fake-secret-0a1b2c3d";
    for (const run of [
      { id: "mixpanel-a-w1", params: { action: "import", source: "mixpanel" } },
      { id: "custom-w1", params: { action: "import", source: "mixpanel" } },
    ]) {
      fake.workflowInstances.set(N.importWorkflow, [
        { ...run, status: "running", created_on: "2026-06-20T12:00:00Z" },
      ]);
      const text = await runCf(["status", "--name", NAME]);
      expect(text.stdout).toContain(`npx @hapsu/cli import mixpanel --name ${NAME} --attach`);
      expect(text.stdout).toContain("temporary MIXPANEL_SERVICE_ACCOUNT is stored on");
      expect(text.stdout).toContain(`import mixpanel --name ${NAME} --cleanup-secret`);
      expect(text.stdout).not.toContain("fake-secret-0a1b2c3d");
      const json = await runCf(["status", "--name", NAME, "--json"]);
      expect(JSON.parse(json.stdout).import).toMatchObject({
        latest_run: { source: "mixpanel" },
        mixpanel_service_account_stored: true,
      });
      const blocked = await runCf(["upgrade", "--name", NAME, "--only", "jobs", "--dry-run"]);
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain(`Mixpanel import Workflow "${run.id}" is running`);
      expect(blocked.stderr).toContain(`import mixpanel --name ${NAME} --cancel`);
    }
  });
});
