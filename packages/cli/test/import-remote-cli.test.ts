import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  batchTag,
  exportStartStepName,
  exportStatusStepName,
  exportWaitStepName,
  fetchProfilesStepName,
  finalizeStepName,
  IMPORT_STEP_NAMES,
  leaseWaitStepName,
  loadStepName,
  mixpanelStageStepName,
  planStepName,
  profileMarkerStepName,
  rateLimitWaitStepName,
  refreshLockStepName,
  stageProfilesStepName,
  stageStepName,
  watermarkStepName,
} from "../../../apps/jobs/src/import-commands.ts";
import { loadConfig, saveConfig, upsertAccountInConfig } from "../src/cf/config-store.ts";
import {
  CancelledError,
  type SpinnerHandle,
  type WaitForConditionOptions,
  type WizardUi,
} from "../src/cf/ui.ts";
import { runWaitController } from "../src/cf/wait-controller.ts";
import {
  type ImportCommandDeps,
  importCommand,
  SECRET_PROPAGATION_WAIT_MS,
} from "../src/commands/import.ts";
import {
  parsePostHogProjectInput,
  validatePostHogKey,
  validatePostHogKeyInput,
} from "../src/import/posthog-probe.ts";
import {
  extractSavedProfileFromWorkflow,
  extractWorkflowErrorCode,
  formatWorkflowProgress,
} from "../src/import/workflow.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io } from "../src/io.ts";
import { main } from "../src/main.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare } from "./fake-cloudflare.ts";

const NOW = new Date("2026-06-15T12:00:00Z"); // earliest: 2025-06-15, latestClosed: 2026-06-12
const INSTANCE = "hapsu-prod";
const ACCOUNT_ID = CF_ACCOUNT;
const CF_TOKEN = DEPLOY_TOKEN;
const PH_KEY = "phx_remote_import_key_secret_0002";

function setupRemoteInstance(
  cf: FakeCloudflare,
  opts: {
    instance?: string;
    subrequests?: number;
    hasPostHogKey?: boolean;
    ingestVars?: Record<string, string>;
    customIngestDomain?: string;
  } = {},
): void {
  const inst = opts.instance ?? INSTANCE;
  const subrequests = opts.subrequests ?? 50_000;
  cf.workers.set(`${inst}-ingest`, {
    secrets: {},
    config: {
      name: `${inst}-ingest`,
      vars: {
        HAPSU_INSTANCE: inst,
        INGEST_WRITE_KEYS: '{"wk":"default"}',
        ...(opts.ingestVars ?? {}),
      },
    },
    workersDev: !opts.customIngestDomain,
  });
  cf.workers.set(`${inst}-mcp`, {
    secrets: { MCP_AUTH_TOKENS: "tok" },
    config: { name: `${inst}-mcp`, vars: { HAPSU_INSTANCE: inst } },
    workersDev: true,
  });
  cf.workers.set(`${inst}-jobs`, {
    secrets: {
      HAPSU_CATALOG_TOKEN: "cat",
      ...(opts.hasPostHogKey ? { POSTHOG_API_KEY: PH_KEY } : {}),
    },
    config: {
      name: `${inst}-jobs`,
      vars: { HAPSU_INSTANCE: inst },
      ...(subrequests > 0 ? { limits: { subrequests } } : {}),
    },
    workersDev: false,
  });
  cf.workflows.set(`${inst}-jobs-ttl`, `${inst}-jobs`);
  cf.workflows.set(`${inst}-jobs-gdpr`, `${inst}-jobs`);
  cf.workflows.set(`${inst}-jobs-import`, `${inst}-jobs`);
  if (opts.customIngestDomain) {
    cf.domains.push({
      id: "dom-ingest-1",
      zone_id: "z-1",
      zone_name: "example.com",
      hostname: opts.customIngestDomain,
      service: `${inst}-ingest`,
      environment: "production",
    });
  }
}

function makeIo(
  fetchImpl: typeof fetch,
  overrides: {
    env?: Io["env"];
    interactive?: boolean;
    now?: () => Date;
  } = {},
): { io: Io; stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  const io: Io = {
    env: overrides.env ?? {
      CLOUDFLARE_API_TOKEN: CF_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
    },
    interactive: overrides.interactive ?? false,
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    readStdin: async () => "",
    prompt: async () => "",
    fetch: fetchImpl,
    now: overrides.now ?? (() => NOW),
    sleep: async () => {},
  };
  return { io, stdout: () => out, stderr: () => err };
}

function combinedFetch(
  cf: FakeCloudflare,
  posthogHandler?: (url: string, init?: RequestInit) => Response | Promise<Response> | null,
): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://api.cloudflare.com/")) {
      return cf.fetch(input, init);
    }
    if (posthogHandler) {
      const res = await posthogHandler(url, init);
      if (res) return res;
    }
    return new Response(`unexpected fetch ${init?.method ?? "GET"} ${url}`, { status: 404 });
  };
}

function okPostHogHandler(): (url: string) => Response | null {
  return (url) => {
    if (url.includes("/file_download_batch_exports/?limit=1")) {
      return Response.json({ results: [] });
    }
    if (url.includes("/query/")) {
      return Response.json({ results: [[1]] });
    }
    return null;
  };
}

function createScriptedUi(script: {
  selects?: string[];
  texts?: string[];
  confirms?: boolean[];
  passwords?: string[];
  onWait?: (
    opts: WaitForConditionOptions,
  ) => Promise<Awaited<ReturnType<WizardUi["waitForCondition"]>>>;
}): {
  ui: WizardUi;
  notes: { title?: string; body: string }[];
  links: string[];
  infos: string[];
  warns: string[];
  errors: string[];
} {
  const notes: { title?: string; body: string }[] = [];
  const links: string[] = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const selects = [...(script.selects ?? [])];
  const texts = [...(script.texts ?? [])];
  const confirms = [...(script.confirms ?? [])];
  const passwords = [...(script.passwords ?? [])];

  const fakeSpinner = (): SpinnerHandle => ({
    stop: () => {},
    error: () => {},
    cancel: () => {},
    message: () => {},
  });

  const ui: WizardUi = {
    intro: () => {},
    outro: () => {},
    cancel: () => {},
    note: (body, title) => {
      notes.push({ ...(title ? { title } : {}), body });
    },
    link: (url) => {
      links.push(url);
    },
    info: (m) => {
      infos.push(m);
    },
    success: () => {},
    step: () => {},
    warn: (m) => {
      warns.push(m);
    },
    error: (m) => {
      errors.push(m);
    },
    spinner: fakeSpinner,
    select: async <T extends string>(opts: { options: readonly { value: T }[] }) => {
      const next = selects.shift();
      return (next ?? opts.options[0]?.value) as T;
    },
    text: async (opts) => texts.shift() ?? opts.defaultValue ?? "",
    confirm: async (opts) => confirms.shift() ?? opts.initialValue ?? true,
    password: async () => passwords.shift() ?? "",
    waitForCondition: async (opts) => {
      if (script.onWait) return script.onWait(opts);
      const res = await opts.probe(new AbortController().signal);
      if (res.ok) return { kind: "resolved", ...(res.detail ? { detail: res.detail } : {}) };
      return { kind: "detached" };
    },
  };
  return { ui, notes, links, infos, warns, errors };
}

describe("import instance picker (F10)", () => {
  it("puts the saved default instance first and preselects it; without one, or with HAPSU_NO_STORED_AUTH=1, Enter on Choose re-asks", async () => {
    const pickerRuns: { initial?: string; values: string[] }[][] = [];
    for (const [withDefault, noStoredAuth] of [
      [true, false],
      [false, false],
      [true, true],
    ]) {
      const cf = new FakeCloudflare();
      setupRemoteInstance(cf, { instance: "hapsu-alpha" });
      setupRemoteInstance(cf, { instance: "hapsu-prod" });
      const dir = mkdtempSync(join(tmpdir(), "hapsu-import-picker-"));
      if (withDefault) {
        const loaded = loadConfig({}, { overrideDir: dir });
        const now = new Date();
        saveConfig(
          loaded,
          upsertAccountInConfig(loaded.config, ACCOUNT_ID, { defaultInstance: "hapsu-prod", now }),
          { now },
        );
      }
      const { io } = makeIo(combinedFetch(cf, okPostHogHandler()), {
        env: {
          CLOUDFLARE_API_TOKEN: CF_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
          POSTHOG_API_KEY: PH_KEY,
          HAPSU_CONFIG_DIR: dir,
          ...(noStoredAuth ? { HAPSU_NO_STORED_AUTH: "1" } : {}),
        },
      });
      const seen: { initial?: string; values: string[] }[] = [];
      const { ui } = createScriptedUi({});
      // Enter on the highlighted row, twice at most, then stop the run.
      ui.select = async <T extends string>(opts: {
        options: readonly { value: T }[];
        initialValue?: T;
      }) => {
        seen.push({
          ...(opts.initialValue ? { initial: opts.initialValue } : {}),
          values: opts.options.map((o) => o.value),
        });
        if (seen.length > 2) throw new CancelledError();
        return (opts.initialValue ?? opts.options[0]?.value) as T;
      };
      await importCommand(["posthog", "--posthog-project", "12345"], io, { ui }).catch(() => 0);
      pickerRuns.push(seen.filter((x) => x.values.includes("hapsu-alpha")));
    }
    const [withDefault, without, noStoredAuth] = pickerRuns;
    expect(withDefault?.[0]).toEqual({
      initial: "hapsu-prod",
      values: ["hapsu-prod", "hapsu-alpha"],
    });
    expect(without?.length).toBeGreaterThanOrEqual(2);
    expect(without?.[0]).toEqual({ values: ["", "hapsu-alpha", "hapsu-prod"] });
    expect(without?.[1]).toEqual({ values: ["", "hapsu-alpha", "hapsu-prod"] });
    // A populated config is ignored when stored auth is disabled.
    expect(noStoredAuth?.[0]).toEqual({ values: ["", "hapsu-alpha", "hapsu-prod"] });
  });
});

describe("PostHog URL parsing & key scope/region probes", () => {
  it("parses bare project IDs and full PostHog Cloud / self-hosted project URLs", () => {
    expect(parsePostHogProjectInput("12345")).toEqual({ projectId: "12345" });
    expect(
      parsePostHogProjectInput("https://eu.posthog.com/project/98765/settings/user-api-keys"),
    ).toEqual({
      host: "https://eu.posthog.com",
      projectId: "98765",
    });
    expect(parsePostHogProjectInput("https://analytics.acme.io/projects/42/insights")).toEqual({
      host: "https://analytics.acme.io",
      projectId: "42",
    });
    expect(() => parsePostHogProjectInput("https://us.posthog.com/settings")).toThrow(
      /could not find a PostHog project ID/,
    );
  });

  it("rejects phc_ project tokens with clear Personal API Key guidance", () => {
    expect(validatePostHogKeyInput("phc_project_public_key_12345")).toMatch(
      /Personal API Key \(phx_\.\.\.\)/,
    );
    expect(validatePostHogKeyInput("phx_valid_personal_key_12345")).toBeUndefined();
  });

  it("probes batch_export:read and query:read (never /api/projects/{id}/) and auto-detects US<->EU region on 401", async () => {
    const calledUrls: string[] = [];
    const okRes = await validatePostHogKey({
      host: "https://us.posthog.com",
      projectId: "99",
      apiKey: PH_KEY,
      fetch: async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes("/file_download_batch_exports/?limit=1")) return Response.json({});
        if (url.includes("/query/")) return Response.json({ results: [[1]] });
        return new Response("unexpected", { status: 500 });
      },
    });
    expect(okRes).toEqual({ ok: true });
    expect(calledUrls.some((u) => /\/api\/projects\/99\/?$/.test(u))).toBe(false);

    // 401 on US Cloud -> automatically probes EU Cloud and suggests https://eu.posthog.com!
    const regionRes = await validatePostHogKey({
      host: "https://us.posthog.com",
      projectId: "99",
      apiKey: PH_KEY,
      fetch: async (input) => {
        const url = String(input);
        if (url.startsWith("https://us.posthog.com/")) {
          return Response.json({ detail: "Invalid token" }, { status: 401 });
        }
        if (url.startsWith("https://eu.posthog.com/")) {
          return Response.json({ results: [] }, { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });
    expect(regionRes.ok).toBe(false);
    if (!regionRes.ok) {
      expect(regionRes.reason).toBe("wrong_region");
      expect(regionRes.suggestedHost).toBe("https://eu.posthog.com");
    }

    // 403 reports exact missing scopes!
    const scopeRes = await validatePostHogKey({
      host: "https://us.posthog.com",
      projectId: "99",
      apiKey: PH_KEY,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/file_download_batch_exports/")) {
          return Response.json({ detail: "Forbidden" }, { status: 403 });
        }
        if (url.includes("/query/")) {
          return Response.json({ detail: "Forbidden" }, { status: 403 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });
    expect(scopeRes.ok).toBe(false);
    if (!scopeRes.ok) {
      expect(scopeRes.reason).toBe("missing_scope");
      expect(scopeRes.missingScopes).toEqual(["batch_export:read", "query:read"]);
    }

    // 404 reports project_not_found; private host rejected upfront as host_unreachable.
    const notFound = await validatePostHogKey({
      host: "https://us.posthog.com",
      projectId: "99999",
      apiKey: PH_KEY,
      fetch: async () => new Response("Not found", { status: 404 }),
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.reason).toBe("project_not_found");

    const privateHost = await validatePostHogKey({
      host: "https://127.0.0.1:8000",
      projectId: "1",
      apiKey: PH_KEY,
      fetch: async () => new Response("should not fetch", { status: 500 }),
    });
    expect(privateHost.ok).toBe(false);
    if (!privateHost.ok) expect(privateHost.reason).toBe("host_unreachable");
  });
});

describe("Workflow progress, error-code & saved-profile helpers", () => {
  it("formats every real apps/jobs ImportWorkflow step name (including REST -<count> suffixes and truncated batch_count)", () => {
    expect(formatWorkflowProgress({ status: "queued" })).toContain("Queued");
    expect(formatWorkflowProgress({ status: "rollingBack" })).toContain("Rolling back");

    const tag1 = batchTag(1);
    const tag2 = batchTag(2);
    // Simulate Cloudflare ~1 KiB output preview truncation: scalar `batch_count` survives even when `batches` array is omitted.
    const prepStep = {
      name: `${IMPORT_STEP_NAMES.prepareRun}-1`,
      success: true,
      output: { report: { batch_count: 73 } },
    };

    expect(formatWorkflowProgress({ status: "running", steps: [prepStep] })).toBe(
      "Prepared 73 batches",
    );
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: `${exportStartStepName(tag1, 0)}-1`, success: null }],
      }),
    ).toBe("Batch 1/73 · starting PostHog export");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: exportStartStepName(tag1, 1), success: null }],
      }),
    ).toBe("Batch 1/73 · restarting PostHog export (attempt 2)");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: `${exportStatusStepName(tag1, 0, 3)}-1`, success: null }],
      }),
    ).toBe("Batch 1/73 · waiting for PostHog export (poll 3)");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: exportWaitStepName(tag1, 0, 3), success: null }],
      }),
    ).toBe("Batch 1/73 · waiting for PostHog export (poll 3)");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [
          prepStep,
          {
            name: `${stageStepName(tag2, 0)}-1`,
            success: true,
            output: { report: { total_input_rows: 42_000 } },
          },
        ],
      }),
    ).toBe("Batch 2/73 · staged (42k rows)");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: planStepName(tag2, 1), success: null }],
      }),
    ).toBe("Batch 2/73 · planning Iceberg load (lease retry 1)");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: leaseWaitStepName(tag2, 2), success: null }],
      }),
    ).toBe("Batch 2/73 · waiting for shared Iceberg lease (retry 2)");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: refreshLockStepName(tag2, "d1"), success: null }],
      }),
    ).toBe("Batch 2/73 · renewing run lock");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: `${loadStepName(tag1, "2026-06-10")}-1`, success: null }],
      }),
    ).toBe("Batch 1/73 · loading 2026-06-10");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: finalizeStepName(tag1), success: null }],
      }),
    ).toBe("Batch 1/73 · finalizing batch");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [prepStep, { name: watermarkStepName(tag1), success: null }],
      }),
    ).toBe("Batch 1/73 · advancing watermark");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [{ name: `${IMPORT_STEP_NAMES.verify}-1`, success: null }],
      }),
    ).toBe("Verifying counts against PostHog & Basin SQL...");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [{ name: IMPORT_STEP_NAMES.stopContainer, success: null }],
      }),
    ).toBe("Stopping import container...");

    // Real Cloudflare Workflows REST JSON-string truncated preview fixture (captured live from X5):
    const liveTruncatedPrepare =
      '{"job":"prepare-run","exitCode":0,"durationMs":3397,"report":{"ok":true,"job":"prepare-run","status":"ready","batch_count":73,"from_day":"2025-12-05","to_day":"2026-12-02","batches":[{"index":1,"batch_run_id":"r-b001[truncated output]';
    const liveStageJsonString = JSON.stringify({
      job: "stage",
      exitCode: 0,
      report: {
        ok: true,
        status: "staged",
        total_input_rows: 148_184,
        accepted_events: 107_666,
      },
    });
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [
          { name: "prepare-run-1", success: true, output: liveTruncatedPrepare },
          { name: "stage b001-1", success: true, output: liveStageJsonString },
        ],
      }),
    ).toBe("Batch 1/73 · staged (148k rows)");
    // Truncated mid-digit or float preview must NOT produce a fabricated row count!
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [
          { name: "prepare-run-1", success: true, output: liveTruncatedPrepare },
          {
            name: "stage b001-1",
            success: true,
            output: '{"job":"stage","report":{"total_input_rows":148[truncated output]',
          },
        ],
      }),
    ).toBe("Batch 1/73 · downloading & normalizing");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [
          { name: "prepare-run-1", success: true, output: liveTruncatedPrepare },
          {
            name: "stage b001-1",
            success: true,
            output: '{"job":"stage","report":{"total_input_rows":1.5}}',
          },
        ],
      }),
    ).toBe("Batch 1/73 · downloading & normalizing");
    expect(
      formatWorkflowProgress({
        status: "running",
        steps: [
          { name: "prepare-run-1", success: true, output: liveTruncatedPrepare },
          { name: "export-wait b010 p4-1", success: null },
        ],
      }),
    ).toBe("Batch 10/73 · waiting for PostHog export (poll 4)");

    // Real apps/jobs/src/run-job.ts error format: `<step>: exit <n>: [<code>] <reason>`
    expect(
      extractWorkflowErrorCode({
        message: "export-start b001: exit 1: [posthog_auth] HTTP 401 unauthorized",
      }),
    ).toBe("posthog_auth");
    expect(
      extractWorkflowErrorCode("verify: exit 2: [verify_baseline_missing] missing 2026-06-10"),
    ).toBe("verify_baseline_missing");

    const saved = extractSavedProfileFromWorkflow({
      status: "complete",
      params: {
        action: "import",
        posthogHost: "https://eu.posthog.com",
        posthogProjectId: "77",
        projectId: "mobile-app",
        batchDays: 3,
        exportLookbackDays: 2,
      },
    });
    expect(saved).toEqual({
      posthogHost: "https://eu.posthog.com",
      posthogProjectId: "77",
      projectId: "mobile-app",
      batchDays: 3,
      exportLookbackDays: 2,
      source: "workflow",
    });
  });
});

describe("hapsu import posthog remote-only CLI", () => {
  it("rejects conflicting combinations cleanly", async () => {
    // Conflicting modes, --wait + --detach, future --now, open-partition --to, step-budget cap
    const badCombos: string[][] = [
      ["--attach", "--cancel"],
      ["--verify", "--cleanup-secret"],
      ["--wait", "--detach"],
      ["--now", "2026-06-16T00:00:00Z"],
      ["--from", "2026-06-10", "--to", "2026-06-14"],
    ];
    for (const combo of badCombos) {
      const { io } = makeIo(async () => new Response("unused", { status: 500 }));
      const code = await main(["import", "posthog", ...combo], io);
      expect(code, `combo ${combo.join(" ")}`).toBe(EXIT_USAGE);
    }
  });

  it("auto-discovers a single instance, reads PRIVACY_* from ingest, validates & stores POSTHOG_API_KEY, detaches by default in non-TTY, and leaks zero secrets", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, {
      ingestVars: {
        PRIVACY_COLLECT_IP: "true",
        PRIVACY_COLLECT_USER_AGENT: "false",
        PRIVACY_STRIP_URL_QUERY: "true",
      },
    });
    const { io, stdout, stderr } = makeIo(combinedFetch(cf, okPostHogHandler()), {
      env: {
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        POSTHOG_API_KEY: PH_KEY,
      },
    });

    const code = await importCommand(
      ["posthog", "--posthog-project", "12345", "--project", "mobile-app", "--yes", "--json"],
      io,
    );
    expect(code, stderr()).toBe(EXIT_OK);

    // Zero secret or account ID leakage in stdout/stderr
    expect(stdout()).not.toContain(CF_TOKEN);
    expect(stdout()).not.toContain(PH_KEY);
    expect(stdout()).not.toContain(ACCOUNT_ID);
    expect(stderr()).not.toContain(CF_TOKEN);
    expect(stderr()).not.toContain(PH_KEY);
    expect(stderr()).not.toContain(ACCOUNT_ID);

    const out = JSON.parse(stdout());
    expect(out.ok).toBe(true);
    expect(out.status).toBe("detached");
    expect(out.instance).toBe(INSTANCE);
    expect(out.attach_command).toContain(`--name ${INSTANCE} --attach`);

    // Secret stored on <instance>-jobs, never in Workflow params!
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBe(PH_KEY);
    const created = cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? [];
    expect(created).toHaveLength(1);
    const params = created[0]?.params as Record<string, unknown>;
    expect(JSON.stringify(params)).not.toContain(PH_KEY);
    expect(params).toMatchObject({
      action: "import",
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "12345",
      projectId: "mobile-app",
      privacy: { collectIp: true, collectUserAgent: false, stripUrlQuery: true },
      batchDays: 5,
      exportLookbackDays: 1,
    });
    expect("keepChunks" in params).toBe(false);
    expect("dryRun" in params).toBe(false);
  });

  describe("waits once after storing POSTHOG_API_KEY, before the Workflow starts (#316)", () => {
    const WAIT = `sleep ${SECRET_PROPAGATION_WAIT_MS}`;
    const JOBS = `${INSTANCE}-jobs`;
    /** Secret writes, sleeps and Workflow starts, in the order they happened. */
    const tracked = (cf: FakeCloudflare) => {
      const events: string[] = [];
      const base = combinedFetch(cf, okPostHogHandler());
      const fetchImpl: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (method === "PUT" && url.endsWith(`/workers/scripts/${JOBS}/secrets`)) {
          events.push("put secret");
        }
        if (method === "POST" && url.endsWith(`/workflows/${JOBS}-import/instances`)) {
          events.push("create instance");
        }
        return base(input, init);
      };
      const order = () =>
        events.filter((e) => e === "put secret" || e === WAIT || e === "create instance");
      return { events, fetchImpl, order };
    };
    const withKey = {
      CLOUDFLARE_API_TOKEN: CF_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      POSTHOG_API_KEY: PH_KEY,
    };

    it.each([[["--detach"]], [["--detach", "--json"]]])(
      "stores, waits 30 s, then starts a detached run, %j",
      async (flags) => {
        const cf = new FakeCloudflare();
        setupRemoteInstance(cf, { hasPostHogKey: false });
        const t = tracked(cf);
        const r = makeIo(t.fetchImpl, { env: withKey });
        r.io.sleep = async (ms) => {
          t.events.push(`sleep ${ms}`);
        };
        const code = await importCommand(
          [
            "posthog",
            "--name",
            INSTANCE,
            "--posthog-project",
            "123",
            "--project",
            "app",
            "--yes",
            ...flags,
          ],
          r.io,
        );
        expect(code, r.stderr()).toBe(EXIT_OK);
        expect(SECRET_PROPAGATION_WAIT_MS).toBe(30_000);
        expect(t.order()).toEqual(["put secret", WAIT, "create instance"]);
        expect(r.stderr()).toContain(
          `[import] Waiting 30s for POSTHOG_API_KEY to reach ${JOBS}...\n`,
        );
        expect(r.stdout() + r.stderr()).not.toContain(PH_KEY);
      },
    );

    it("does not wait when the stored secret is reused", async () => {
      const cf = new FakeCloudflare();
      setupRemoteInstance(cf, { hasPostHogKey: true });
      const t = tracked(cf);
      const r = makeIo(t.fetchImpl);
      r.io.sleep = async (ms) => {
        t.events.push(`sleep ${ms}`);
      };
      const code = await importCommand(
        [
          "posthog",
          "--name",
          INSTANCE,
          "--posthog-project",
          "123",
          "--project",
          "app",
          "--yes",
          "--detach",
        ],
        r.io,
      );
      expect(code, r.stderr()).toBe(EXIT_OK);
      expect(t.order()).toEqual(["create instance"]);
      expect(r.stderr()).not.toContain("Waiting 30s");
    });

    it("shows the wait as a progress line in the guided flow", async () => {
      const cf = new FakeCloudflare();
      setupRemoteInstance(cf, { hasPostHogKey: false });
      const t = tracked(cf);
      const { ui } = createScriptedUi({
        texts: ["12345", "default"],
        confirms: [false, true], // 1: open browser = false; 2: confirm plan = true
        passwords: [PH_KEY],
        onWait: async () => ({ kind: "detached" }),
      });
      const spun: string[] = [];
      const spinner = ui.spinner;
      ui.spinner = (label) => {
        spun.push(label);
        return spinner(label);
      };
      const r = makeIo(t.fetchImpl, { interactive: true });
      r.io.sleep = async (ms) => {
        t.events.push(`sleep ${ms}`);
      };
      const code = await importCommand(["posthog", "--name", INSTANCE], r.io, {
        ui,
        openBrowser: async () => false,
        workflowPollIntervalMs: 1,
      });
      expect(code, r.stderr()).toBe(EXIT_OK);
      expect(t.order()).toEqual(["put secret", WAIT, "create instance"]);
      expect(spun).toContain(`Waiting 30s for POSTHOG_API_KEY to reach ${JOBS}...`);
    });
  });

  it("handles 0 and >1 instances cleanly in non-TTY and TTY", async () => {
    const emptyCf = new FakeCloudflare();
    const r0 = makeIo(combinedFetch(emptyCf));
    expect(await main(["import", "posthog", "--posthog-project", "1", "--yes"], r0.io)).toBe(
      EXIT_USAGE,
    );
    expect(r0.stderr()).toContain("no Hapsu instances found");

    const multiCf = new FakeCloudflare();
    setupRemoteInstance(multiCf, { instance: "hapsu-a", hasPostHogKey: true });
    setupRemoteInstance(multiCf, { instance: "hapsu-b", hasPostHogKey: true });
    const rMulti = makeIo(combinedFetch(multiCf));
    const cMulti = await importCommand(
      ["posthog", "--posthog-project", "1", "--yes", "--json"],
      rMulti.io,
    );
    expect(cMulti).toBe(EXIT_USAGE);
    const parsed = JSON.parse(rMulti.stdout());
    expect(parsed.instances).toEqual(["hapsu-a", "hapsu-b"]);
    expect(parsed.remediation.code).toBe("ambiguous_instance");
  });

  it("fails closed in non-TTY when <instance>-ingest PRIVACY_* settings cannot be read and no privacy flags were passed", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    const baseFetch = combinedFetch(cf);
    const { io, stdout } = makeIo(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/workers/scripts/${INSTANCE}-ingest/settings`)) {
        return Response.json(
          { success: false, errors: [{ code: 10000, message: "Forbidden" }] },
          { status: 403 },
        );
      }
      return baseFetch(input, init);
    });
    const code = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "99", "--yes", "--json"],
      io,
    );
    expect(code).toBe(EXIT_FAILED);
    const out = JSON.parse(stdout());
    expect(out.ok).toBe(false);
    expect(out.detail).toContain("PRIVACY_*");
    // Must not trigger Workflow!
    expect(cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? []).toHaveLength(0);
  });

  it("supports zero-flag weekly incremental run with ONLY CLOUDFLARE_API_TOKEN by recovering saved profile from prior Workflow params", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "prior-run-1-w00001111",
        status: "complete",
        created_on: "2026-06-08T00:00:00Z",
        params: {
          action: "import",
          runId: "prior-run-1",
          posthogHost: "https://eu.posthog.com",
          posthogProjectId: "777",
          projectId: "ios-prod",
          batchDays: 4,
          exportLookbackDays: 2,
        },
        output: {
          action: "import",
          status: "loaded",
          watermark: { last_completed_day: "2026-06-05" },
        },
        steps: [],
      },
    ]);

    // Only CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID — NO POSTHOG_API_KEY, NO HAPSU_DATA_TOKEN, NO --posthog-project!
    const { io, stderr } = makeIo(combinedFetch(cf));
    const code = await importCommand(["posthog", "--name", INSTANCE, "--yes", "--json"], io);
    expect(code, stderr()).toBe(EXIT_OK);
    const created = cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? [];
    expect(created).toHaveLength(2);
    expect(created[1]?.params).toMatchObject({
      action: "import",
      posthogHost: "https://eu.posthog.com",
      posthogProjectId: "777",
      projectId: "ios-prod",
      batchDays: 4,
      exportLookbackDays: 2,
    });
  });

  it("dry-run and interactive confirm decline perform ZERO secret PUTs and ZERO Workflow triggers", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: false });
    const { io, stdout, stderr } = makeIo(combinedFetch(cf));
    const dryCode = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "123", "--dry-run", "--json"],
      io,
    );
    expect(dryCode, stderr()).toBe(EXIT_OK);
    expect(JSON.parse(stdout()).status).toBe("dry_run");
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBeUndefined();
    expect(cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? []).toHaveLength(0);

    // Interactive decline AFTER validating a newly pasted key -> still ZERO secret PUTs!
    const { ui } = createScriptedUi({
      confirms: [false, false], // 1: open browser = false; 2: confirm plan = false
      passwords: [PH_KEY],
    });
    const rDecline = makeIo(combinedFetch(cf, okPostHogHandler()), { interactive: true });
    const declineCode = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "123", "--project", "default"],
      rDecline.io,
      { ui, openBrowser: async () => false },
    );
    expect(declineCode).toBe(EXIT_FAILED);
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBeUndefined();
    expect(cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? []).toHaveLength(0);
  });

  it("blocks outdated pre-remote hapsu-jobs with jobs_worker_outdated BEFORE calling putWorkerSecret", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { subrequests: 0, hasPostHogKey: false });
    const { io, stdout } = makeIo(combinedFetch(cf, okPostHogHandler()), {
      env: {
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        POSTHOG_API_KEY: PH_KEY,
      },
    });
    const code = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "123", "--yes", "--json"],
      io,
    );
    expect(code).toBe(EXIT_FAILED);
    const out = JSON.parse(stdout());
    expect(out.remediation.code).toBe("jobs_worker_outdated");
    expect(out.remediation.fix).toContain(`npx @hapsu/cli upgrade --name ${INSTANCE} --only jobs`);
    // Secret must NOT have been written!
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBeUndefined();
    expect(cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? []).toHaveLength(0);
  });

  it("enforces secret-busy guard across TTL/GDPR/import Workflows and maps 403 to cf_token_missing_workers_edit", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: false });
    cf.workflowInstances.set(`${INSTANCE}-jobs-gdpr`, [
      { id: "gdpr-active-1", status: "rollingBack", created_on: "2026-06-15T11:00:00Z" },
    ]);
    const rBusy = makeIo(combinedFetch(cf, okPostHogHandler()), {
      env: {
        CLOUDFLARE_API_TOKEN: CF_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        POSTHOG_API_KEY: PH_KEY,
      },
    });
    const cBusy = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "123", "--yes", "--json"],
      rBusy.io,
    );
    expect(cBusy).toBe(EXIT_FAILED);
    expect(JSON.parse(rBusy.stdout()).remediation.code).toBe("jobs_workflow_busy_for_secret");
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBeUndefined();

    // Clear GDPR, simulate HTTP 403 on PUT /secrets
    cf.workflowInstances.set(`${INSTANCE}-jobs-gdpr`, []);
    const base403Fetch = combinedFetch(cf, okPostHogHandler());
    const r403 = makeIo(
      async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "PUT" && url.endsWith(`/workers/scripts/${INSTANCE}-jobs/secrets`)) {
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "Forbidden" }] },
            { status: 403 },
          );
        }
        return base403Fetch(input, init);
      },
      {
        env: {
          CLOUDFLARE_API_TOKEN: CF_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
          POSTHOG_API_KEY: PH_KEY,
        },
      },
    );
    const c403 = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "123", "--yes", "--json"],
      r403.io,
    );
    expect(c403).toBe(EXIT_FAILED);
    const out403 = JSON.parse(r403.stdout());
    expect(out403.remediation.code).toBe("cf_token_missing_workers_edit");
    expect(out403.remediation.fix).toContain(
      `npx wrangler secret put POSTHOG_API_KEY --name ${INSTANCE}-jobs`,
    );
  });

  it("blocks when an ImportWorkflow is already running in non-TTY and emits import_already_running", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      { id: "active-run-1", status: "running", created_on: "2026-06-15T11:30:00Z" },
    ]);
    const { io, stdout } = makeIo(combinedFetch(cf));
    const code = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "123", "--yes", "--json"],
      io,
    );
    expect(code).toBe(EXIT_FAILED);
    const out = JSON.parse(stdout());
    expect(out.remediation.code).toBe("import_already_running");
    expect(out.active_instance_id).toBe("active-run-1");
  });

  it("supports --wait and --attach (optional ID) with Phase E cutover outro, RevenueCat webhook hint, and quiet-PostHog empty banner", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, {
      hasPostHogKey: true,
      customIngestDomain: "events.example.com",
    });
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "done-rc-run-1",
        status: "complete",
        created_on: "2026-06-15T11:50:00Z",
        params: {
          action: "import",
          posthogHost: "https://eu.posthog.com",
          posthogProjectId: "55",
          projectId: "shop-app",
        },
        output: {
          action: "import",
          status: "loaded",
          runId: "r-rc-1",
          fromDay: "2026-06-01",
          toDay: "2026-06-12",
          daysLoaded: 12,
          rowsLoaded: 1500,
          totalInputRows: 1600,
          hasRevenueCatEvents: true,
          watermark: { last_completed_day: "2026-06-12" },
        },
        steps: [],
      },
    ]);

    // `--attach` without an ID attaches to the latest instance and prints Phase E with RevenueCat + Custom Domain!
    const rAttach = makeIo(combinedFetch(cf));
    const cAttach = await importCommand(["posthog", "--name", INSTANCE, "--attach"], rAttach.io, {
      workflowPollIntervalMs: 1,
    });
    expect(cAttach, rAttach.stderr()).toBe(EXIT_OK);
    expect(rAttach.stdout()).toContain("https://events.example.com");
    expect(rAttach.stdout()).toContain(
      `npx @hapsu/cli webhook add revenuecat --name ${INSTANCE} --project shop-app`,
    );
    expect(rAttach.stdout()).toContain("--cleanup-secret");
    expect(rAttach.stdout()).toContain("https://eu.posthog.com/settings/user-api-keys");

    // Quiet PostHog (`status: "empty"`) prints the retire-PostHog note + next steps.
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "empty-run-1",
        status: "complete",
        created_on: "2026-06-15T11:55:00Z",
        params: {
          action: "import",
          posthogHost: "https://us.posthog.com",
          posthogProjectId: "55",
          projectId: "shop-app",
        },
        output: {
          action: "import",
          status: "empty",
          runId: "r-empty-1",
          totalInputRows: 0,
          hasRevenueCatEvents: false,
        },
        steps: [],
      },
    ]);
    const rEmpty = makeIo(combinedFetch(cf));
    const cEmpty = await importCommand(
      ["posthog", "--name", INSTANCE, "--attach", "empty-run-1"],
      rEmpty.io,
      { workflowPollIntervalMs: 1 },
    );
    expect(cEmpty).toBe(EXIT_OK);
    expect(rEmpty.stdout()).toContain("PostHog returned 0 events in this window");
    expect(rEmpty.stdout()).not.toContain("webhook add revenuecat");
  });

  it("supports interactive TTY detach via d/Ctrl+C and real SIGINT handler with exit 0", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      { id: "running-1", status: "running", created_on: "2026-06-15T11:50:00Z", steps: [] },
    ]);

    const { ui, notes } = createScriptedUi({
      onWait: async () => ({ kind: "detached" }),
    });
    const rDetach = makeIo(combinedFetch(cf), { interactive: true });
    const cDetach = await importCommand(["posthog", "--name", INSTANCE, "--attach"], rDetach.io, {
      ui,
      workflowPollIntervalMs: 1,
    });
    expect(cDetach).toBe(EXIT_OK);
    expect(notes.some((n) => n.body.includes("--attach running-1"))).toBe(true);

    // Real SIGINT handler path
    let signalCallback: (() => void) | undefined;
    let exitedCode: number | undefined;
    const { ui: sigUi } = createScriptedUi({
      onWait: async () => {
        signalCallback?.();
        return { kind: "detached" };
      },
    });
    const rSig = makeIo(combinedFetch(cf), { interactive: true });
    const deps: ImportCommandDeps = {
      ui: sigUi,
      workflowPollIntervalMs: 1,
      installSignalHandlers: (cb) => {
        signalCallback = cb;
        return () => {
          signalCallback = undefined;
        };
      },
      exitOnSignal: (c) => {
        exitedCode = c;
      },
    };
    const cSig = await importCommand(["posthog", "--name", INSTANCE, "--attach"], rSig.io, deps);
    expect(cSig).toBe(EXIT_OK);
    expect(exitedCode).toBe(EXIT_OK);
    expect(rSig.stderr()).toContain("--attach running-1");
  });

  it("handles --verify pass, verify_failed (exit 1 with real mismatches_sample table), and [verify_baseline_missing] remediation", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    // Real container verify summary shape from `apps/jobs/container/src/stage/cli.ts:1349-1374`
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "ver-pass-1",
        status: "complete",
        created_on: "2026-06-15T11:50:00Z",
        params: { action: "verify" },
        output: {
          action: "verify",
          status: "verified",
          ok: true,
          runId: "r-v1",
          verify: {
            ok: true,
            job: "verify",
            status: "verified",
            run_id: "r-v1",
            report_key: "reports/r-v1-verify.json",
            from_day: "2026-06-01",
            to_day: "2026-06-12",
            checked_pairs: 12,
            total_source_events: 506,
            total_explained_loss: 5,
            total_exported_distinct: 500,
            total_hapsu_events: 500,
            total_export_omissions: 1,
            export_omission_ratio: 0.002,
            mismatch_count: 0,
            mismatches_sample: [],
            surplus_count: 2,
            truncated_slices: [],
          },
        },
        steps: [],
      },
    ]);
    const rPass = makeIo(combinedFetch(cf));
    const cPass = await importCommand(
      ["posthog", "--name", INSTANCE, "--attach", "ver-pass-1"],
      rPass.io,
      { workflowPollIntervalMs: 1 },
    );
    expect(cPass).toBe(EXIT_OK);
    expect(rPass.stdout()).toContain("Verify (posthog-hogql) [2026-06-01..2026-06-12]: PASS");
    expect(rPass.stdout()).toContain("exported=500");
    expect(rPass.stdout()).toContain(`r2://${INSTANCE}/import/reports/r-v1-verify.json`);

    // verify_failed exits 1 with mismatch table rendered from real `mismatches_sample`!
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "ver-fail-1",
        status: "complete",
        created_on: "2026-06-15T11:51:00Z",
        params: { action: "verify" },
        output: {
          action: "verify",
          status: "verify_failed",
          ok: false,
          runId: "r-v2",
          verify: {
            ok: false,
            job: "verify",
            status: "verify_failed",
            run_id: "r-v2",
            report_key: "reports/r-v2-verify.json",
            from_day: "2026-06-10",
            to_day: "2026-06-10",
            checked_pairs: 1,
            total_source_events: 100,
            total_explained_loss: 0,
            total_exported_distinct: 100,
            total_hapsu_events: 90,
            total_export_omissions: 0,
            export_omission_ratio: 0,
            mismatch_count: 1,
            mismatches_sample: [
              {
                day: "2026-06-10",
                eventName: "Purchase",
                sourceCount: 100,
                explainedLoss: 0,
                expectedImported: 100,
                hapsuCount: 90,
                reason: "missing_in_hapsu",
              },
            ],
            surplus_count: 0,
            truncated_slices: [],
          },
        },
        steps: [],
      },
    ]);
    const rFail = makeIo(combinedFetch(cf));
    const cFail = await importCommand(
      ["posthog", "--name", INSTANCE, "--attach", "ver-fail-1"],
      rFail.io,
      { workflowPollIntervalMs: 1 },
    );
    expect(cFail).toBe(EXIT_FAILED);
    expect(rFail.stdout()).toContain("Verify (posthog-hogql) [2026-06-10..2026-06-10]: FAIL");
    expect(rFail.stdout()).toContain("exported=100");
    expect(rFail.stdout()).toContain("Purchase");
    expect(rFail.stdout()).toContain("missing_in_hapsu");

    // Errored verify Workflow with real run-job.ts error format maps to structured remediation!
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "ver-miss-1",
        status: "errored",
        created_on: "2026-06-15T11:52:00Z",
        error: { message: "verify: exit 2: [verify_baseline_missing] missing 2026-06-10" },
        steps: [],
      },
    ]);
    const rMiss = makeIo(combinedFetch(cf));
    const cMiss = await importCommand(
      ["posthog", "--name", INSTANCE, "--attach", "ver-miss-1", "--json"],
      rMiss.io,
      { workflowPollIntervalMs: 1 },
    );
    expect(cMiss).toBe(EXIT_FAILED);
    const outMiss = JSON.parse(rMiss.stdout());
    expect(outMiss.remediation.code).toBe("verify_baseline_missing");
    expect(outMiss.error_code).toBe("verify_baseline_missing");
  });

  it("handles --cancel (with rollback: true) and --cleanup-secret (exists, busy, already absent)", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      { id: "run-cancel-1", status: "running", created_on: "2026-06-15T11:50:00Z" },
    ]);

    // `--cleanup-secret` blocked while import is running!
    const rBusyClean = makeIo(combinedFetch(cf));
    const cBusyClean = await importCommand(
      ["posthog", "--name", INSTANCE, "--cleanup-secret", "--json"],
      rBusyClean.io,
    );
    expect(cBusyClean).toBe(EXIT_FAILED);
    expect(JSON.parse(rBusyClean.stdout()).remediation.code).toBe("jobs_workflow_busy_for_secret");
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBe(PH_KEY);

    // `--cancel` terminates active run with rollback: true!
    const rCancel = makeIo(combinedFetch(cf));
    const cCancel = await importCommand(
      ["posthog", "--name", INSTANCE, "--cancel", "--yes", "--json"],
      rCancel.io,
    );
    expect(cCancel, rCancel.stderr()).toBe(EXIT_OK);
    const inst = cf.workflowInstances.get(`${INSTANCE}-jobs-import`)?.[0];
    expect(inst?.status).toBe("terminated");
    expect(inst?.rollbackRequested).toBe(true);

    // Now `--cleanup-secret` deletes POSTHOG_API_KEY and prints PostHog revocation reminder!
    const rClean = makeIo(combinedFetch(cf));
    const cClean = await importCommand(
      ["posthog", "--name", INSTANCE, "--cleanup-secret"],
      rClean.io,
    );
    expect(cClean, rClean.stderr()).toBe(EXIT_OK);
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBeUndefined();
    expect(rClean.stdout()).toContain("Deleted POSTHOG_API_KEY");
    expect(rClean.stdout()).toContain("revoke it in PostHog");

    // Re-running `--cleanup-secret` reports already_absent cleanly!
    const rClean2 = makeIo(combinedFetch(cf));
    const cClean2 = await importCommand(
      ["posthog", "--name", INSTANCE, "--cleanup-secret", "--json"],
      rClean2.io,
    );
    expect(cClean2).toBe(EXIT_OK);
    expect(JSON.parse(rClean2.stdout()).status).toBe("already_absent");
  });

  it("interactive guided flow supports EU region auto-switch on 401 and completes end-to-end", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: false });

    const { ui } = createScriptedUi({
      selects: ["us"], // user mistakenly picks US Cloud
      texts: ["12345", "default"],
      confirms: [
        false, // don't launch browser
        true, // switch to https://eu.posthog.com on 401 auto-detection!
        true, // confirm plan box!
      ],
      passwords: [PH_KEY],
      onWait: async () => ({ kind: "detached" }),
    });

    const phHandler = (url: string) => {
      if (url.startsWith("https://us.posthog.com/")) {
        return Response.json({ detail: "Invalid token" }, { status: 401 });
      }
      if (url.startsWith("https://eu.posthog.com/")) {
        if (url.includes("/file_download_batch_exports/?limit=1")) return Response.json({});
        if (url.includes("/query/")) return Response.json({ results: [[1]] });
      }
      return null;
    };

    const { io, stderr } = makeIo(combinedFetch(cf, phHandler), { interactive: true });
    const code = await importCommand(["posthog", "--name", INSTANCE], io, {
      ui,
      openBrowser: async () => false,
      workflowPollIntervalMs: 1,
    });
    expect(code, stderr()).toBe(EXIT_OK);
    expect(cf.workers.get(`${INSTANCE}-jobs`)?.secrets.POSTHOG_API_KEY).toBe(PH_KEY);
    const created = cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? [];
    expect(created).toHaveLength(1);
    expect(created[0]?.params?.posthogHost).toBe("https://eu.posthog.com");
  });

  it("delivers live batch progress to runWaitController onStatus in TTY mode (P1-1 + P1-2)", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    let pollCount = 0;
    const baseFetch = combinedFetch(cf);
    const dynamicFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/workflows/${INSTANCE}-jobs-import/instances/live-prog-1`)) {
        pollCount++;
        const done = pollCount >= 2;
        return Response.json({
          success: true,
          result: {
            id: "live-prog-1",
            status: done ? "complete" : "running",
            params: {
              action: "import",
              posthogHost: "https://us.posthog.com",
              projectId: "default",
            },
            steps: [
              {
                name: IMPORT_STEP_NAMES.prepareRun,
                success: true,
                output: { report: { batch_count: 3 } },
              },
              { name: loadStepName(batchTag(2), "2026-06-10"), success: done ? true : null },
            ],
            ...(done
              ? {
                  output: {
                    action: "import",
                    status: "up_to_date",
                    watermark: { last_completed_day: "2026-06-12" },
                  },
                }
              : {}),
          },
        });
      }
      return baseFetch(input, init);
    };

    const statusUpdates: string[] = [];
    const { ui } = createScriptedUi({
      onWait: (opts) =>
        runWaitController({
          intervalMs: 1,
          timeoutMs: 5_000,
          probe: opts.probe,
          onStatus: (msg) => {
            if (msg) statusUpdates.push(msg);
          },
        }),
    });
    const { io, stdout, stderr } = makeIo(dynamicFetch, { interactive: true });
    const code = await importCommand(
      ["posthog", "--name", INSTANCE, "--attach", "live-prog-1"],
      io,
      { ui, workflowPollIntervalMs: 1 },
    );
    expect(code, stderr()).toBe(EXIT_OK);
    expect(statusUpdates).toContain("Batch 2/3 · loading 2026-06-10");
    expect(stdout()).toContain("PostHog import: up_to_date");
  });

  it("inherits saved project/host on partial --posthog-project and refuses silent default fallback on mismatch (P1-5)", async () => {
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, { hasPostHogKey: true });
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      {
        id: "prior-eu-1",
        status: "complete",
        created_on: "2026-06-08T00:00:00Z",
        params: {
          action: "import",
          runId: "prior-eu",
          posthogHost: "https://eu.posthog.com",
          posthogProjectId: "777",
          projectId: "ios-prod",
          batchDays: 3,
          exportLookbackDays: 2,
        },
        steps: [],
      },
    ]);

    // Matching `--posthog-project 777` without `--project` / `--posthog-host` inherits saved EU host & `ios-prod`!
    const rMatch = makeIo(combinedFetch(cf));
    const cMatch = await importCommand(
      ["posthog", "--name", INSTANCE, "--posthog-project", "777", "--yes", "--json"],
      rMatch.io,
    );
    expect(cMatch, rMatch.stderr()).toBe(EXIT_OK);
    const created = cf.workflowInstances.get(`${INSTANCE}-jobs-import`) ?? [];
    expect(created[1]?.params).toMatchObject({
      posthogHost: "https://eu.posthog.com",
      posthogProjectId: "777",
      projectId: "ios-prod",
      batchDays: 3,
      exportLookbackDays: 2,
    });

    // Different `--posthog-project 999` without `--project` refuses silent `"default"` fallback!
    // Mark the newly triggered run complete so the active-run guard doesn't fire first.
    if (created[1]) created[1].status = "complete";
    const rDiff = makeIo(combinedFetch(cf));
    const cDiff = await main(
      ["import", "posthog", "--name", INSTANCE, "--posthog-project", "999", "--yes"],
      rDiff.io,
    );
    expect(cDiff).toBe(EXIT_USAGE);
    expect(rDiff.stderr()).toContain("ios-prod");
  });

  it("covers P2 hardening: booleanVar privacy, --verify skips ingest read, --cancel latest/404, --dry-run skew, phc_ env key, prototype key, progress dedup", async () => {
    // 1. Trimmed/case-insensitive booleanVar + `--project constructor` does not hit Object.prototype!
    const cf = new FakeCloudflare();
    setupRemoteInstance(cf, {
      hasPostHogKey: true,
      ingestVars: {
        PRIVACY_COLLECT_IP: " TRUE ",
        PRIVACY_COLLECT_USER_AGENT: " False ",
        PRIVACY_STRIP_URL_QUERY: "false",
      },
    });
    const rBool = makeIo(combinedFetch(cf));
    const cBool = await importCommand(
      [
        "posthog",
        "--name",
        INSTANCE,
        "--posthog-project",
        "1",
        "--project",
        "constructor",
        "--yes",
        "--json",
      ],
      rBool.io,
    );
    expect(cBool, rBool.stderr()).toBe(EXIT_OK);
    expect(cf.workflowInstances.get(`${INSTANCE}-jobs-import`)?.[0]?.params?.privacy).toEqual({
      collectIp: true,
      collectUserAgent: false,
      stripUrlQuery: false,
    });

    // 2. Invalid PRIVACY_* value fails with UsageError (NOT cf_token_missing_workers_edit)!
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, []);
    const ingestWorker = cf.workers.get(`${INSTANCE}-ingest`);
    if (ingestWorker) ingestWorker.config.vars = { PRIVACY_COLLECT_IP: "maybe" };
    const rBadPriv = makeIo(combinedFetch(cf));
    expect(
      await main(
        ["import", "posthog", "--name", INSTANCE, "--posthog-project", "1", "--yes"],
        rBadPriv.io,
      ),
    ).toBe(EXIT_USAGE);
    expect(rBadPriv.stderr()).toContain("PRIVACY_COLLECT_IP");

    // 3. `--verify` does NOT fail even when `<instance>-ingest` settings return 403!
    const baseFetch = combinedFetch(cf);
    const rVer = makeIo(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/workers/scripts/${INSTANCE}-ingest/settings`)) {
        return new Response("forbidden", { status: 403 });
      }
      return baseFetch(input, init);
    });
    const cVer = await importCommand(
      [
        "posthog",
        "--name",
        INSTANCE,
        "--posthog-project",
        "1",
        "--project",
        "app",
        "--verify",
        "--yes",
        "--json",
      ],
      rVer.io,
    );
    expect(cVer, rVer.stderr()).toBe(EXIT_OK);

    // 4. `--cancel latest` cancels active run; `--cancel missing-id` returns UsageError (not raw 404 crash).
    cf.workflowInstances.set(`${INSTANCE}-jobs-import`, [
      { id: "act-latest-1", status: "running", created_on: "2026-06-15T12:00:00Z" },
    ]);
    const rCancelLatest = makeIo(combinedFetch(cf));
    expect(
      await importCommand(
        ["posthog", "--name", INSTANCE, "--cancel", "latest", "--yes", "--json"],
        rCancelLatest.io,
      ),
    ).toBe(EXIT_OK);
    expect(cf.workflowInstances.get(`${INSTANCE}-jobs-import`)?.[0]?.status).toBe("terminated");

    const rCancel404 = makeIo(combinedFetch(cf));
    expect(
      await main(
        ["import", "posthog", "--name", INSTANCE, "--cancel", "does-not-exist", "--yes"],
        rCancel404.io,
      ),
    ).toBe(EXIT_USAGE);
    expect(rCancel404.stderr()).toContain("was not found");

    // 5. `--dry-run` catches outdated hapsu-jobs (`jobs_worker_outdated`)!
    const oldCf = new FakeCloudflare();
    setupRemoteInstance(oldCf, { subrequests: 0, hasPostHogKey: true });
    const rOldDry = makeIo(combinedFetch(oldCf));
    expect(
      await importCommand(
        ["posthog", "--name", INSTANCE, "--posthog-project", "1", "--dry-run", "--json"],
        rOldDry.io,
      ),
    ).toBe(EXIT_FAILED);
    expect(JSON.parse(rOldDry.stdout()).remediation.code).toBe("jobs_worker_outdated");

    // 6. Env `POSTHOG_API_KEY=phc_...` rejected BEFORE any PostHog fetch!
    const phcCf = new FakeCloudflare();
    setupRemoteInstance(phcCf, { hasPostHogKey: false });
    let phFetched = false;
    const rPhc = makeIo(
      combinedFetch(phcCf, () => {
        phFetched = true;
        return new Response("should not fetch", { status: 500 });
      }),
      {
        env: {
          CLOUDFLARE_API_TOKEN: CF_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
          POSTHOG_API_KEY: "phc_wrong_project_key_12345",
        },
      },
    );
    expect(
      await importCommand(
        ["posthog", "--name", INSTANCE, "--posthog-project", "1", "--yes", "--json"],
        rPhc.io,
      ),
    ).toBe(EXIT_FAILED);
    expect(phFetched).toBe(false);
    expect(JSON.parse(rPhc.stdout()).detail).toContain("Personal API Key");

    // 7. Non-TTY `--attach` deduplicates repeated identical progress lines!
    let polls = 0;
    const dedupBase = combinedFetch(phcCf);
    const rDedup = makeIo(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/workflows/${INSTANCE}-jobs-import/instances/dedup-1`)) {
        polls++;
        return Response.json({
          success: true,
          result: {
            id: "dedup-1",
            status: polls >= 4 ? "complete" : "running",
            steps: [
              {
                name: IMPORT_STEP_NAMES.prepareRun,
                success: true,
                output: { report: { batch_count: 2 } },
              },
            ],
            ...(polls >= 4 ? { output: { action: "import", status: "up_to_date" } } : {}),
          },
        });
      }
      return dedupBase(input, init);
    });
    expect(
      await importCommand(["posthog", "--name", INSTANCE, "--attach", "dedup-1"], rDedup.io, {
        workflowPollIntervalMs: 1,
      }),
    ).toBe(EXIT_OK);
    const progressMatches = rDedup.stderr().match(/Prepared 2 batches/g) ?? [];
    expect(progressMatches).toHaveLength(1);
  });
});

describe("Mixpanel progress uses the step names hapsu-jobs emits", () => {
  const prepare = (batchCount: number) => ({
    name: `${IMPORT_STEP_NAMES.prepareRun}-1`,
    success: true,
    output: { report: { batch_count: batchCount } },
  });
  const progress = (batchCount: number, name: string) =>
    formatWorkflowProgress({
      id: "mixpanel-20260615-abc",
      status: "running",
      steps: [prepare(batchCount), { name, success: null }],
    });

  it("names event batches, rate-limit waits and the profile phase", () => {
    const events = batchTag(1);
    // The profile phase runs as one more batch after the last event batch.
    const profiles = batchTag(3);
    expect(progress(2, mixpanelStageStepName(events))).toBe(
      "Batch 1/2 · downloading & normalizing",
    );
    expect(progress(2, mixpanelStageStepName(events, 2))).toBe(
      "Batch 1/2 · downloading & normalizing",
    );
    expect(progress(2, rateLimitWaitStepName(events, 3))).toBe(
      "Batch 1/2 · waiting for the Mixpanel rate limit (wait 3)",
    );
    expect(progress(2, fetchProfilesStepName(profiles, 0, 0))).toBe(
      "Profiles · downloading (page 0)",
    );
    expect(progress(2, `${fetchProfilesStepName(profiles, 1, 7, 2)}-1`)).toBe(
      "Profiles · downloading (page 7)",
    );
    expect(progress(2, rateLimitWaitStepName(profiles, 1))).toBe(
      "Profiles · waiting for the Mixpanel rate limit (wait 1)",
    );
    expect(progress(2, stageProfilesStepName(profiles))).toBe("Profiles · normalizing");
    expect(progress(2, planStepName(profiles))).toBe("Profiles · planning Iceberg load");
    expect(progress(2, loadStepName(profiles, "2026-06-12"))).toBe("Profiles · loading 2026-06-12");
    expect(progress(2, profileMarkerStepName(profiles))).toBe(
      "Profiles · saving the snapshot marker",
    );
    expect(progress(0, IMPORT_STEP_NAMES.prepareRun)).toBe(
      "Prepared · no new event days, user profiles only",
    );
    expect(progress(0, fetchProfilesStepName(batchTag(1), 2, 0))).toBe(
      "Profiles · downloading (page 0)",
    );
  });
});

describe("PostHog probe blockers carry the HTTP status (#295)", () => {
  const VENDOR = "vendor-echo project 12345 distinct_id=synthetic_visitor";
  it.each([401, 403, 404, 500])("HTTP %i, in both modes", async (status) => {
    for (const json of [true, false]) {
      const cf = new FakeCloudflare();
      setupRemoteInstance(cf);
      const { io, stdout, stderr } = makeIo(
        combinedFetch(cf, () => Response.json({ detail: VENDOR }, { status })),
        {
          env: {
            CLOUDFLARE_API_TOKEN: CF_TOKEN,
            CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
            POSTHOG_API_KEY: PH_KEY,
          },
        },
      );
      const code = await importCommand(
        [
          "posthog",
          "--name",
          INSTANCE,
          "--posthog-project",
          "12345",
          "--yes",
          ...(json ? ["--json"] : []),
        ],
        io,
      );
      expect(code).toBe(EXIT_FAILED);
      expect(stderr()).toContain(`[import] failed at step probe: source, HTTP ${status}\n`);
      if (json) {
        expect(JSON.parse(stdout())).toMatchObject({
          step: "probe",
          cause: "source",
          http_status: status,
        });
      }
      expect(stdout() + stderr()).not.toContain("vendor-echo");
      expect(stdout() + stderr()).not.toContain("synthetic_visitor");
      expect(stdout() + stderr()).not.toContain(PH_KEY);
    }
  });
});
