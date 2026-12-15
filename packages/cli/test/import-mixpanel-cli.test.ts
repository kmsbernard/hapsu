// spec: 6.9.mixpanel
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateImportParams } from "../../../apps/jobs/src/import-commands.ts";
import type { WizardUi } from "../src/cf/ui.ts";
import {
  type ImportCommandDeps,
  importCommand,
  mixpanelStageTimeoutHint,
  SECRET_PROPAGATION_WAIT_MS,
} from "../src/commands/import.ts";
import { MIXPANEL_PROBE_PROGRESS, mixpanelTimezoneLine } from "../src/commands/import-mixpanel.ts";
import { checkLiveRowsBefore } from "../src/import/live-rows.ts";
import { mixpanelEnvironmentSecrets } from "../src/import/mixpanel-secret.ts";
import { type EngineConfig, EXIT_FAILED, EXIT_OK, type Io } from "../src/io.ts";
import { main } from "../src/main.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare } from "./fake-cloudflare.ts";

/** What the fake `/engage` answers: a profile count, or an HTTP status. */
const profileCount = {
  result: { total: 1_200, pageSize: 1_000 } as { total: number; pageSize: number } | number,
  calls: 0,
};
/** `main()` builds its own terminal UI, so a test that goes through it swaps the constructor. */
const terminal = vi.hoisted(() => ({ ui: null as unknown }));
vi.mock("../src/cf/ui.ts", async (original) => {
  const real = await original<typeof import("../src/cf/ui.ts")>();
  return {
    ...real,
    createClackUi: (...args: Parameters<typeof real.createClackUi>) =>
      (terminal.ui as WizardUi | null) ?? real.createClackUi(...args),
  };
});

const NOW = new Date("2026-06-15T12:00:00Z"); // latest closed day: 2026-06-12
const INSTANCE = "hapsu-prod";
const JOBS = `${INSTANCE}-jobs`;
const WORKFLOW = `${JOBS}-import`;
const USERNAME = "importer.abc.mp-service-account";
const SECRET = "fake-secret-0a1b2c3d";
const PAIR = `${USERNAME}:${SECRET}`;
const BASE64 = Buffer.from(PAIR).toString("base64");
const SQL_TOKEN = "sql-token-must-not-print-1";
const CREDENTIALS = {
  MIXPANEL_SERVICE_ACCOUNT_USERNAME: USERNAME,
  MIXPANEL_SERVICE_ACCOUNT_SECRET: SECRET,
};
const ALL_SOURCES = "posthog,mixpanel,mixpanel-profiles";

beforeEach(() => {
  terminal.ui = null;
  profileCount.result = { total: 1_200, pageSize: 1_000 };
  profileCount.calls = 0;
});

/** The real `MixpanelClient.countProfiles()` request: one POST for page 0. */
function engage(init: RequestInit | undefined): Response {
  profileCount.calls++;
  expect(init?.method).toBe("POST");
  const answer = profileCount.result;
  if (typeof answer === "number") return new Response("{}", { status: answer });
  return Response.json({
    page: 0,
    page_size: answer.pageSize,
    session_id: "session-1",
    total: answer.total,
    results: [],
  });
}

/** Recent events whose `time` is `lagMinutes` before the receive time. */
function recentEvents(lagMinutes = 0, count = 3): string {
  const received = Date.parse("2026-06-14T10:00:00Z");
  return Array.from({ length: count }, () =>
    JSON.stringify({
      event: "Opened",
      properties: { time: received - lagMinutes * 60_000, $mp_api_timestamp_ms: received },
    }),
  ).join("\n");
}

interface Setup {
  readonly sources?: string | null;
  readonly stored?: boolean;
  readonly runs?: { id: string; status: string; params?: Record<string, unknown> }[];
  readonly env?: Record<string, string>;
  readonly mixpanel?: () => Response;
  readonly ui?: WizardUi;
  readonly deps?: ImportCommandDeps;
  readonly createEngine?: Io["createEngine"];
  /** Answers a Cloudflare request in place of the fake, or looks at it first (undefined). */
  readonly intercept?: (method: string, path: string, cf: FakeCloudflare) => Response | undefined;
}

function createHarness(setup: Setup = {}) {
  const cf = new FakeCloudflare();
  const sources = setup.sources === undefined ? ALL_SOURCES : setup.sources;
  cf.workers.set(`${INSTANCE}-ingest`, {
    secrets: {},
    config: { name: `${INSTANCE}-ingest`, vars: { HAPSU_INSTANCE: INSTANCE } },
    workersDev: true,
  });
  cf.workers.set(JOBS, {
    secrets: setup.stored ? { MIXPANEL_SERVICE_ACCOUNT: PAIR } : {},
    config: {
      name: JOBS,
      vars: {
        HAPSU_INSTANCE: INSTANCE,
        ...(sources === null ? {} : { HAPSU_IMPORT_SOURCES: sources }),
      },
      limits: { subrequests: 50_000 },
    },
    workersDev: false,
  });
  for (const kind of ["ttl", "gdpr", "import"]) cf.workflows.set(`${JOBS}-${kind}`, JOBS);
  cf.workflowInstances.set(
    WORKFLOW,
    (setup.runs ?? []).map((run) => ({ created_on: "2026-06-14T00:00:00Z", ...run })),
  );

  let stdout = "";
  let stderr = "";
  let requests = 0;
  const mixpanelUrls: string[] = [];
  /** Secret writes, sleeps and Workflow starts, in the order they happened. */
  const events: string[] = [];
  const io: Io = {
    env: {
      CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      HAPSU_NO_STORED_AUTH: "1",
      HAPSU_CONFIG_DIR: "/nonexistent/hapsu-test-config",
      ...setup.env,
    },
    interactive: setup.ui !== undefined,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    readStdin: async () => "",
    prompt: async () => "",
    now: () => NOW,
    sleep: async (ms) => {
      events.push(`sleep ${ms}`);
    },
    ...(setup.createEngine ? { createEngine: setup.createEngine } : {}),
    fetch: async (input, init) => {
      requests++;
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://api.cloudflare.com/")) {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        const path = new URL(url).pathname;
        if (method === "PUT" && path.endsWith("/secrets")) events.push("put secret");
        if (method === "POST" && path.endsWith("/instances")) events.push("create instance");
        return setup.intercept?.(method, path, cf) ?? cf.fetch(input, init);
      }
      if (new URL(url).host.endsWith("mixpanel.com")) {
        mixpanelUrls.push(url);
        if (new URL(url).pathname === "/api/query/engage") return engage(init);
        return setup.mixpanel?.() ?? new Response(recentEvents());
      }
      return new Response(`unexpected fetch ${url}`, { status: 404 });
    },
  };
  return {
    cf,
    io,
    mixpanelUrls,
    events,
    requestCount: () => requests,
    run: async (...args: string[]) => {
      stdout = "";
      stderr = "";
      const code = await importCommand(["mixpanel", "--name", INSTANCE, ...args], io, {
        workflowPollIntervalMs: 1,
        ...(setup.ui ? { ui: setup.ui, openBrowser: async () => false } : {}),
        ...setup.deps,
      });
      return { code, stdout, stderr, output: stdout + stderr };
    },
    runs: () => cf.workflowInstances.get(WORKFLOW) ?? [],
    storedSecret: () => cf.workers.get(JOBS)?.secrets.MIXPANEL_SERVICE_ACCOUNT,
  };
}

/** Answers prompts by a part of their message; an unexpected prompt fails the test. */
function scriptedUi(answers: readonly (readonly [string, string | boolean | Error])[]) {
  const left = [...answers];
  const shown: string[] = [];
  const asked: string[] = [];
  const answer = (message: string) => {
    asked.push(message);
    const next = left.shift();
    if (!next || !message.includes(next[0])) {
      throw new Error(`unexpected prompt "${message}", expected "${next?.[0] ?? "none"}"`);
    }
    if (next[1] instanceof Error) throw next[1];
    return next[1];
  };
  const show = (text: string) => {
    shown.push(text);
  };
  const spun: string[] = [];
  const ui: WizardUi = {
    intro: show,
    outro: show,
    cancel: show,
    note: (body, title) => show(`${title ?? ""}\n${body}`),
    link: show,
    info: show,
    success: show,
    step: show,
    warn: show,
    error: show,
    spinner: (label) => {
      spun.push(label);
      return { stop: () => {}, error: () => {}, cancel: () => {}, message: () => {} };
    },
    select: async <T extends string>(o: { message: string }) => answer(o.message) as T,
    text: async (o) => answer(o.message) as string,
    confirm: async (o) => answer(o.message) as boolean,
    password: async (o) => answer(o.message) as string,
    waitForCondition: async () => ({ kind: "detached" }),
  };
  return { ui, asked, left, spun, text: () => shown.join("\n") };
}

function expectNoSecrets(text: string): void {
  for (const form of [PAIR, SECRET, BASE64, SQL_TOKEN]) expect(text).not.toContain(form);
}

describe("hapsu import mixpanel", () => {
  it("--dry-run checks the credential, reports the plan, writes no secret and starts no Workflow", async () => {
    const h = createHarness({ env: CREDENTIALS });
    const text = await h.run("--mixpanel-project", "123", "--dry-run");
    expect(text.code, text.stderr).toBe(EXIT_OK);
    expect(text.stdout).toContain("Source:       Mixpanel project 123 (US)");
    expect(text.stdout).toContain("Timezone:     UTC (matches 3 recent events)");
    // One progress line while the probe downloads the recent export (#269).
    expect(text.stderr).toContain(`${MIXPANEL_PROBE_PROGRESS}\n`);
    expect(text.stdout).toContain("they usually contain names and email addresses");
    expect(text.stdout).toContain("for all 1,200 profiles");
    expect(text.stdout).toContain("Live rows:    not checked (HAPSU_SQL_TOKEN is not set)");
    expect(text.stdout).toContain("before 2026-05-13, pass --to <cutover day>");
    expect(text.stdout).toContain(
      `npx @hapsu/cli import mixpanel --name ${INSTANCE} --mixpanel-project 123 --project default --yes`,
    );

    const json = await h.run("--mixpanel-project", "123", "--dry-run", "--json");
    expect(JSON.parse(json.stdout)).toMatchObject({
      status: "dry_run",
      source: { mixpanel_region: "us", mixpanel_project_id: "123", mixpanel_timezone: "UTC" },
      profiles: true,
      mixpanel_service_account_stored: false,
      timezone_check: { status: "ok", events: 3 },
      profile_count: 1_200,
      live_rows_before: { day: "2026-05-13", status: "not_checked" },
    });
    expect(h.storedSecret()).toBeUndefined();
    expect(h.runs()).toHaveLength(0);
    expectNoSecrets(text.output + json.output);
  });

  it("--dry-run without credentials contacts Mixpanel for nothing and says what was not checked", async () => {
    const h = createHarness();
    const { code, stdout } = await h.run("--mixpanel-project", "123", "--dry-run");
    expect(code).toBe(EXIT_OK);
    expect(h.mixpanelUrls).toHaveLength(0);
    expect(profileCount.calls).toBe(0);
    expect(stdout).toContain(
      "Timezone:     UTC (not checked: set MIXPANEL_SERVICE_ACCOUNT_USERNAME",
    );
    expect(stdout).toContain("not yet stored on hapsu-prod-jobs (required on real run)");
  });

  it("stores the pair once and starts a run whose params hold no secret", async () => {
    // London is UTC+1 in June.
    const h = createHarness({ env: CREDENTIALS, mixpanel: () => new Response(recentEvents(-60)) });
    const started = await h.run(
      ...["--mixpanel-project", "123", "--mixpanel-region", "eu"],
      ...["--mixpanel-timezone", "Europe/London", "--project", "app", "--detach", "--json"],
    );
    expect(started.code, started.stderr).toBe(EXIT_OK);
    expect(h.mixpanelUrls[0]).toContain("https://data-eu.mixpanel.com/");
    expect(h.storedSecret()).toBe(PAIR);
    const [run] = h.runs();
    expect(run?.id).toMatch(/^mixpanel-20260615T120000Z-/);
    expect(run?.params).toEqual({
      action: "import",
      runId: expect.stringMatching(/^mixpanel-/),
      source: "mixpanel",
      mixpanelRegion: "eu",
      mixpanelProjectId: "123",
      mixpanelTimezone: "Europe/London",
      projectId: "app",
      privacy: { collectIp: false, collectUserAgent: true, stripUrlQuery: false },
      batchDays: expect.any(Number),
    });
    expect(JSON.parse(started.stdout)).toMatchObject({
      status: "detached",
      attach_command: `npx @hapsu/cli import mixpanel --name ${INSTANCE} --attach ${run?.id}`,
    });
    // Nobody saw a plan, so the notes about user data are on stderr.
    expect(started.stderr).toContain("they usually contain names and email addresses");
    expectNoSecrets(JSON.stringify(run) + started.output);
  });

  describe("waits once after storing the secret, before the Workflow starts (#279)", () => {
    const WAIT = `sleep ${SECRET_PROPAGATION_WAIT_MS}`;
    const order = (events: readonly string[]) =>
      events.filter((e) => e === "put secret" || e === WAIT || e === "create instance");

    it.each([[["--detach"]], [["--detach", "--json"]]])(
      "stores, waits 30 s, then starts a detached run, %j",
      async (flags) => {
        const h = createHarness({ env: CREDENTIALS });
        const { code, stderr } = await h.run("--mixpanel-project", "123", ...flags);
        expect(code, stderr).toBe(EXIT_OK);
        expect(SECRET_PROPAGATION_WAIT_MS).toBe(30_000);
        expect(order(h.events)).toEqual(["put secret", WAIT, "create instance"]);
        expect(stderr).toContain(
          `[import] Waiting 30s for MIXPANEL_SERVICE_ACCOUNT to reach ${JOBS}...\n`,
        );
      },
    );

    it("does not wait when the stored secret is reused", async () => {
      const h = createHarness({ stored: true });
      const { code, stderr } = await h.run("--mixpanel-project", "123", "--detach");
      expect(code, stderr).toBe(EXIT_OK);
      expect(order(h.events)).toEqual(["create instance"]);
      expect(stderr).not.toContain("Waiting 30s");
    });

    it("shows the wait as a progress line in the guided flow, attached or detached", async () => {
      for (const flags of [[], ["--detach"]]) {
        const s = scriptedUi([["Start remote Mixpanel history import", true]]);
        const h = createHarness({ ui: s.ui, env: CREDENTIALS });
        const { code, output } = await h.run(
          ...["--mixpanel-project", "123", "--mixpanel-timezone", "UTC", "--project", "app"],
          ...flags,
        );
        expect(code, output + s.text()).toBe(EXIT_OK);
        expect(order(h.events)).toEqual(["put secret", WAIT, "create instance"]);
        expect(s.spun).toContain(`Waiting 30s for MIXPANEL_SERVICE_ACCOUNT to reach ${JOBS}...`);
      }
    });
  });

  it("refuses a wrong timezone, prints the observed offset and stores nothing", async () => {
    const h = createHarness({ env: CREDENTIALS, mixpanel: () => new Response(recentEvents(-540)) });
    for (const extra of [[], ["--dry-run"]]) {
      const { code, stderr } = await h.run("--mixpanel-project", "123", ...extra);
      expect(code).toBe(EXIT_FAILED);
      expect(stderr).toContain("event times are 9h 00m after the time Mixpanel received");
      expect(stderr).toContain("--mixpanel-timezone");
    }
    expect(h.storedSecret()).toBeUndefined();
    expect(h.runs()).toHaveLength(0);
    const right = await h.run(
      ...["--mixpanel-project", "123", "--mixpanel-timezone", "Asia/Seoul", "--detach"],
    );
    expect(right.code, right.stderr).toBe(EXIT_OK);
  });

  describe("version skew", () => {
    const cases: [string | null, string[], boolean][] = [
      [null, [], false],
      [null, ["--no-profiles"], false],
      ["posthog", [], false],
      ["posthog", ["--no-profiles"], false],
      ["posthog,mixpanel", [], false],
      ["posthog,mixpanel", ["--no-profiles"], true],
      [ALL_SOURCES, [], true],
      [ALL_SOURCES, ["--no-profiles"], true],
      // Verifying reads the import's records, whatever the Worker knows about profiles.
      ["posthog,mixpanel", ["--verify"], true],
      ["posthog", ["--verify"], false],
    ];
    it.each(cases)(
      "HAPSU_IMPORT_SOURCES=%s with %j: allowed=%s",
      async (sources, args, allowed) => {
        const h = createHarness({ sources, env: CREDENTIALS });
        const { code, stdout, output } = await h.run(
          ...["--mixpanel-project", "123", "--detach", "--json", ...args],
        );
        expect(code).toBe(allowed ? EXIT_OK : EXIT_FAILED);
        if (allowed) return;
        expect(JSON.parse(stdout).remediation.code).toBe("jobs_worker_outdated");
        expect(h.mixpanelUrls).toHaveLength(0);
        expect(h.storedSecret()).toBeUndefined();
        expect(h.runs()).toHaveLength(0);
        expectNoSecrets(output);
      },
    );

    it("stops before the first prompt in a terminal", async () => {
      const s = scriptedUi([]);
      const h = createHarness({ sources: "posthog,mixpanel", ui: s.ui });
      expect((await h.run()).code).toBe(EXIT_FAILED);
      expect(s.asked).toEqual([]);
      expect(s.text()).toContain("upgrade --name hapsu-prod --only jobs");
    });
  });

  it("--no-profiles imports events only and never counts profiles", async () => {
    const h = createHarness({ env: { ...CREDENTIALS, HAPSU_SQL_TOKEN: SQL_TOKEN } });
    const { code, stderr } = await h.run(
      ...["--mixpanel-project", "123", "--no-profiles", "--detach"],
    );
    expect(code, stderr).toBe(EXIT_OK);
    expect(profileCount.calls).toBe(0);
    expect(h.runs()[0]?.params).toMatchObject({ noProfiles: true });
    expect(stderr).toContain("skipped (--no-profiles)");
    expect(stderr).not.toContain("Live rows");
  });

  describe("Workflow params match what the deployed Worker accepts", () => {
    const origin = ["--mixpanel-project", "123", "--mixpanel-timezone", "UTC", "--project", "app"];
    const run = {
      id: "mixpanel-old-w1",
      status: "complete",
      params: {
        source: "mixpanel",
        mixpanelRegion: "us",
        mixpanelProjectId: "123",
        projectId: "app",
        noProfiles: true,
      },
    };

    it.each([
      ["import", ["--no-profiles"], []],
      ["verify", ["--verify"], []],
      ["verify", ["--verify", "--no-profiles"], []],
      ["verify", ["--verify"], [run]],
    ])("%s with %j on a Worker without profile support", async (action, args, runs) => {
      const h = createHarness({ sources: "posthog,mixpanel", env: CREDENTIALS, runs });
      const { code, stderr } = await h.run(...origin, ...args, "--detach");
      expect(code, stderr).toBe(EXIT_OK);
      const params = h.runs().find((r) => r.id !== run.id)?.params;
      // Such a Worker refuses the param, after the secret is already stored.
      expect(params).not.toHaveProperty("noProfiles");
      expect(validateImportParams(params, NOW)).toMatchObject({ action, source: "mixpanel" });
    });

    it("tells a Worker with profile support to leave them out", async () => {
      const h = createHarness({ env: CREDENTIALS, runs: [run] });
      await h.run(...origin, "--no-profiles", "--detach");
      for (const r of h.runs()) r.status = "complete";
      await h.run(...origin, "--verify", "--detach");
      const started = h.runs().filter((r) => r.id !== run.id);
      expect(started.map((r) => [r.params?.action, r.params?.noProfiles])).toEqual([
        ["import", true],
        ["verify", true],
      ]);
    });

    it("repeats --no-profiles in the next steps, with or without a param for it", async () => {
      for (const sources of ["posthog,mixpanel", ALL_SOURCES]) {
        const h = createHarness({ sources, env: CREDENTIALS });
        const cfFetch = h.io.fetch;
        const io: Io = {
          ...h.io,
          fetch: async (input, init) => {
            const res = await cfFetch(input, init);
            for (const r of h.runs()) Object.assign(r, { status: "complete", output: {} });
            return res;
          },
        };
        let stdout = "";
        const code = await importCommand(
          ["mixpanel", "--name", INSTANCE, ...origin, "--no-profiles", "--wait"],
          {
            ...io,
            stdout: (text) => {
              stdout += text;
            },
          },
          { workflowPollIntervalMs: 1 },
        );
        expect(code).toBe(EXIT_OK);
        expect(stdout).toContain(`import mixpanel --name ${INSTANCE} --no-profiles --yes`);
      }
    });
  });

  it("reuses the settings of the last run, and says so when it would newly import profiles", async () => {
    const params = {
      source: "mixpanel",
      mixpanelRegion: "in",
      mixpanelProjectId: "777",
      mixpanelTimezone: "Asia/Seoul",
      noProfiles: true,
      projectId: "app",
      batchDays: 3,
    };
    const h = createHarness({
      stored: true,
      runs: [{ id: "mixpanel-old-w1", status: "complete", params }],
    });
    const { code, stderr } = await h.run("--detach");
    expect(code, stderr).toBe(EXIT_OK);
    expect(h.mixpanelUrls).toHaveLength(0);
    // The repeat run keeps the first run's timezone, and says the probe could not check it.
    expect(stderr).toContain(
      "Timezone:     Asia/Seoul (not checked: set MIXPANEL_SERVICE_ACCOUNT_USERNAME and MIXPANEL_SERVICE_ACCOUNT_SECRET to check)",
    );
    const { noProfiles: _, ...settings } = params;
    const started = h.runs().find((run) => run.id !== "mixpanel-old-w1")?.params;
    expect(started).toMatchObject(settings);
    expect(started).not.toHaveProperty("noProfiles");
    expect(stderr).toContain("warning: The last import of this project ran with --no-profiles");

    const other = createHarness({
      stored: true,
      runs: [{ id: "mixpanel-old-w1", status: "complete", params }],
    });
    await expect(other.run("--mixpanel-project", "888", "--detach")).rejects.toThrow(
      /missing --project <id>: prior imports on hapsu-prod targeted project "app"/,
    );
  });

  it("counts profile steps in the step budget the way hapsu-jobs does", async () => {
    // 233 one-day batches: 4 + 233 * 23 = 5,363 steps for events, plus 653 for profiles = 6,016
    // (5-page fetch steps, #299). One day fewer fits: 5,340 + 653 = 5,993.
    const h = createHarness({ env: CREDENTIALS });
    const range = ["--from", "2025-10-23", "--to", "2026-06-12", "--batch-days", "1"];
    await expect(h.run("--mixpanel-project", "123", ...range, "--dry-run")).rejects.toThrow(
      "estimates 6016 Workflow steps (cap: 6000)",
    );
    const events = await h.run("--mixpanel-project", "123", ...range, "--no-profiles", "--dry-run");
    expect(events.code, events.output).toBe(EXIT_OK);
    const shorter = ["--from", "2025-10-24", "--to", "2026-06-12", "--batch-days", "1"];
    const fits = await h.run("--mixpanel-project", "123", ...shorter, "--dry-run");
    expect(fits.code, fits.output).toBe(EXIT_OK);
  });

  it("hints at a smaller batch from the timezone check's download, without another request", async () => {
    // 240,000 events over the two dates read: 120,000 a day, more than fits --batch-days 30.
    const received = Date.parse("2026-06-14T10:00:00Z");
    const line = JSON.stringify({
      event: "O",
      properties: { time: received, $mp_api_timestamp_ms: received },
    });
    const busy = Array.from({ length: 240_000 }, () => line).join("\n");
    const h = createHarness({ env: CREDENTIALS, mixpanel: () => new Response(busy) });
    const hinted = await h.run("--mixpanel-project", "123", "--batch-days", "30", "--dry-run");
    expect(hinted.code, hinted.output).toBe(EXIT_OK);
    expect(h.mixpanelUrls.filter((url) => url.includes("/api/2.0/export"))).toHaveLength(1);
    expect(hinted.stderr).toContain(
      "warning: Batch size:   about 120,000 recent export rows a day; --batch-days 29 meets the estimate for the 900-second stage target (half the 30-minute limit) for a full batch; a long range may need --from and --to to stay under the 6,000-step cap",
    );
    const quiet = await h.run("--mixpanel-project", "123", "--dry-run");
    expect(quiet.stderr).not.toContain("Batch size:");
    // A one-day window has one one-day batch whatever --batch-days says.
    const oneDay = await h.run(
      "--mixpanel-project",
      "123",
      ...["--from", "2026-06-12", "--to", "2026-06-12", "--batch-days", "30", "--dry-run"],
    );
    expect(oneDay.code, oneDay.output).toBe(EXIT_OK);
    expect(oneDay.stderr).not.toContain("Batch size:");
    // With --from alone the run's batches are not known here, so the advice is for a full batch.
    const fromOnly = await h.run(
      "--mixpanel-project",
      "123",
      ...["--from", "2026-06-12", "--batch-days", "30", "--dry-run"],
    );
    expect(fromOnly.code, fromOnly.output).toBe(EXIT_OK);
    expect(fromOnly.stderr).toContain("--batch-days 29 meets");
    expect(fromOnly.stderr).toContain("for a full batch; a long range may need --from and --to");
  });

  it("warns above 100,000 profiles and suggests --detach", async () => {
    profileCount.result = { total: 250_000, pageSize: 1_000 };
    const h = createHarness({ env: CREDENTIALS });
    const { stdout, stderr } = await h.run("--mixpanel-project", "123", "--dry-run", "--json");
    const report = JSON.parse(stdout);
    expect(report.profile_fetch_seconds).toBe(250 * 61);
    expect(report.warnings[0]).toContain("This project has 250,000 profiles.");
    expect(report.warnings[0]).toContain("Use --detach");
    expect(stderr).toContain("warning: This project has 250,000 profiles.");

    profileCount.result = { total: 100_000, pageSize: 1_000 };
    const at = await h.run("--mixpanel-project", "123", "--dry-run");
    expect(at.stderr).not.toContain("have not been measured");
  });

  it("a profile count that fails leaves the estimate open, unless the role forbids profiles", async () => {
    profileCount.result = 429;
    const h = createHarness({ env: CREDENTIALS });
    const open = await h.run("--mixpanel-project", "123", "--dry-run");
    expect(open.code).toBe(EXIT_OK);
    expect(open.stdout).toContain(
      "unknown (profiles not counted: Mixpanel profiles page 0: HTTP 429",
    );

    profileCount.result = 403;
    const denied = await h.run("--mixpanel-project", "123", "--detach");
    expect(denied.code).toBe(EXIT_FAILED);
    expect(denied.stderr).toContain("pass --no-profiles to import events only");
    expect(h.storedSecret()).toBeUndefined();
  });

  describe("live rows from before S - 30 days", () => {
    const engine = (rows: unknown[][] | Error) => {
      const seen: { sql: string; config: EngineConfig }[] = [];
      const createEngine: NonNullable<Io["createEngine"]> = (config) => ({
        explain: async () => {
          throw new Error("not used");
        },
        query: async (sql) => {
          seen.push({ sql, config });
          if (rows instanceof Error) throw rows;
          return {
            ok: true,
            value: { columns: [], rows, metrics: {} as never, elapsedMs: 1 },
          };
        },
      });
      return { seen, createEngine };
    };

    it.each(["HAPSU_SQL_TOKEN", "BASIN_SQL_TOKEN"])("asks Basin when %s is set", async (name) => {
      const { seen, createEngine } = engine([[1]]);
      const h = createHarness({ env: { ...CREDENTIALS, [name]: SQL_TOKEN }, createEngine });
      const { code, stderr, output } = await h.run(
        ...["--mixpanel-project", "123", "--project", "app", "--to", "2026-06-10", "--dry-run"],
      );
      expect(code).toBe(EXIT_OK);
      expect(seen[0]?.config.token).toBe(SQL_TOKEN);
      expect(seen[0]?.sql).toContain("project_id = 'app'");
      expect(seen[0]?.sql).toContain("__ingest_ts < TIMESTAMP '2026-05-11 00:00:00'");
      expect(seen[0]?.sql).toContain("LIMIT 1");
      expect(stderr).toContain('already has live rows for project "app" from before 2026-05-11');
      expect(stderr).toContain("Set --to to the day you switched the SDK to Hapsu");
      expectNoSecrets(output);
    });

    it.each(["Hapsu", "my-ns"])("a namespace of %s does not stop the import", async (namespace) => {
      const { seen, createEngine } = engine([]);
      const h = createHarness({
        env: { ...CREDENTIALS, HAPSU_SQL_TOKEN: SQL_TOKEN, HAPSU_NAMESPACE: namespace },
        createEngine,
      });
      const { code, stdout } = await h.run("--mixpanel-project", "123", "--dry-run");
      expect(code).toBe(EXIT_OK);
      expect(stdout).toContain("Live rows:    not checked (namespace must match");
      expect(seen).toHaveLength(0);
    });

    it("survives a client that cannot be built, and puts only real days into the query", async () => {
      const { seen, createEngine } = engine([]);
      const options = {
        accountId: "a",
        bucket: "b",
        projectId: "app",
        fromDay: "2026-01-01",
        beforeDay: "2026-05-01",
      };
      const env = { HAPSU_SQL_TOKEN: SQL_TOKEN };
      const { io } = createHarness({ env, createEngine });
      expect(await checkLiveRowsBefore({ ...options, io })).toEqual({ status: "none" });
      expect(seen).toHaveLength(1);
      for (const bad of ["2026-02-30", "2026-01-01' OR 1=1 --", ""]) {
        for (const field of ["fromDay", "beforeDay"]) {
          expect(await checkLiveRowsBefore({ ...options, io, [field]: bad })).toMatchObject({
            status: "not_checked",
          });
        }
      }
      expect(seen).toHaveLength(1);
      const plain = createHarness({ env }).io;
      expect(await checkLiveRowsBefore({ ...options, io: plain, bucket: "" })).toMatchObject({
        status: "not_checked",
      });
    });

    it("says when there are none, and never blocks the import when the query fails", async () => {
      const none = createHarness({
        env: { ...CREDENTIALS, HAPSU_SQL_TOKEN: SQL_TOKEN },
        createEngine: engine([]).createEngine,
      });
      expect((await none.run("--mixpanel-project", "123", "--dry-run")).stdout).toContain(
        "Live rows:    none from before 2026-05-13",
      );

      const broken = createHarness({
        env: { ...CREDENTIALS, HAPSU_SQL_TOKEN: SQL_TOKEN },
        createEngine: engine(new Error(`denied for ${SQL_TOKEN}`)).createEngine,
      });
      const { code, stderr, output } = await broken.run("--mixpanel-project", "123", "--detach");
      expect(code).toBe(EXIT_OK);
      expect(stderr).toContain("Live rows:    not checked (denied for");
      expect(stderr).toContain("pass --to <cutover day>");
      expectNoSecrets(output);
    });
  });

  it("a stored credential needs no environment; a stale one there does not stop the run", async () => {
    const h = createHarness({
      stored: true,
      env: CREDENTIALS,
      mixpanel: () => new Response("no", { status: 401 }),
    });
    const { code, stderr } = await h.run("--mixpanel-project", "123", "--detach");
    expect(code, stderr).toBe(EXIT_OK);
    expect(stderr).toContain("Timezone:     UTC (not checked: Mixpanel export");
  });

  it("--update-mixpanel-credentials replaces the stored pair", async () => {
    const h = createHarness({
      stored: true,
      env: { ...CREDENTIALS, MIXPANEL_SERVICE_ACCOUNT_SECRET: "another-secret-9z8y" },
    });
    const { code, output } = await h.run(
      ...["--mixpanel-project", "123", "--update-mixpanel-credentials", "--detach"],
    );
    expect(code, output).toBe(EXIT_OK);
    expect(h.storedSecret()).toBe(`${USERNAME}:another-secret-9z8y`);
    expect(output).not.toContain("another-secret-9z8y");
  });

  it("without a terminal, names what is missing from the environment", async () => {
    const none = await createHarness().run("--mixpanel-project", "123", "--detach");
    expect(none.code).toBe(EXIT_FAILED);
    expect(none.stderr).toContain("MIXPANEL_SERVICE_ACCOUNT_USERNAME");
    const half = await createHarness({
      env: { MIXPANEL_SERVICE_ACCOUNT_SECRET: SECRET },
    }).run("--mixpanel-project", "123", "--detach");
    expect(half.code).toBe(EXIT_FAILED);
    expect(half.stderr).toContain("set both MIXPANEL_SERVICE_ACCOUNT_USERNAME and");
    expectNoSecrets(half.output);
  });

  describe("secret redaction", () => {
    const echo = `seen ${PAIR} | ${SECRET} | ${BASE64}`;
    it.each([[[]], [["--json"]]])(
      "hides every form a rejecting Mixpanel echoes, %j",
      async (json) => {
        const h = createHarness({
          env: CREDENTIALS,
          mixpanel: () => new Response(echo, { status: 401 }),
        });
        const { code, output } = await h.run("--mixpanel-project", "123", "--detach", ...json);
        expect(code).toBe(EXIT_FAILED);
        expect(output).toContain("HTTP 401");
        expectNoSecrets(output);
      },
    );

    it.each([[[]], [["--json"]]])("hides every form in a failed run's error, %j", async (json) => {
      const h = createHarness({
        env: CREDENTIALS,
        runs: [{ id: "mixpanel-a-w1", status: "errored" }],
      });
      Object.assign(h.runs()[0] as object, { error: { name: "Error", message: echo } });
      const { code, output } = await h.run("--attach", "--wait", ...json);
      expect(code).toBe(EXIT_FAILED);
      // The error text is not shown at all: it can carry vendor responses (#295).
      expect(output).toContain("with an error of no known code");
      expect(output).not.toContain("seen");
      expectNoSecrets(output);
    });

    it("hides every form in an error that leaves the command", async () => {
      const h = createHarness({ env: CREDENTIALS });
      let output = "";
      const write = (text: string) => {
        output += text;
      };
      for (const bad of [PAIR, SECRET, BASE64]) {
        const code = await main(
          ["import", "mixpanel", "--name", INSTANCE, "--mixpanel-project", bad],
          { ...h.io, stdout: write, stderr: write },
        );
        expect(code).toBe(2);
      }
      expect(output).toContain("invalid --mixpanel-project");
      expectNoSecrets(output);
    });

    const throughMain = async (h: ReturnType<typeof createHarness>, io: Partial<Io>) => {
      let output = "";
      const write = (text: string) => {
        output += text;
      };
      const code = await main(
        ["import", "mixpanel", "--name", INSTANCE, "--mixpanel-project", "123"].concat([
          "--mixpanel-timezone",
          "UTC",
          "--project",
          "app",
        ]),
        { ...h.io, interactive: true, stdout: write, stderr: write, ...io },
      );
      return { code, output };
    };

    it("hides a typed secret in an unexpected error that only main() prints", async () => {
      const s = scriptedUi([
        ["username", USERNAME],
        ["secret (hidden)", SECRET],
      ]);
      terminal.ui = s.ui;
      const h = createHarness({ mixpanel: () => new Response("", { status: 503 }) });
      const { code, output } = await throughMain(h, {
        sleep: async () => {
          throw new Error(echo);
        },
      });
      expect(code).toBe(EXIT_FAILED);
      expect(s.left).toEqual([]);
      expect(output).toContain("seen");
      expectNoSecrets(output);
    });

    it("hides a typed secret that is refused before it is ever sent", async () => {
      const refused = "two words 0a1b2c3d";
      const s = scriptedUi([
        ["username", USERNAME],
        ["secret (hidden)", refused],
        ["again?", new Error(`crashed with ${refused}`)],
      ]);
      terminal.ui = s.ui;
      const h = createHarness();
      const { code, output } = await throughMain(h, {});
      expect(code).toBe(EXIT_FAILED);
      expect(output).toContain("crashed with");
      expect(output + s.text()).not.toContain(refused);
      expect(h.mixpanelUrls).toHaveLength(0);
    });

    it("refuses a username with a colon and still hides the bare secret", async () => {
      const env = { ...CREDENTIALS, MIXPANEL_SERVICE_ACCOUNT_USERNAME: "alice:bob" };
      expect(mixpanelEnvironmentSecrets(env)).toContain(SECRET);
      const h = createHarness({ env });
      const { code, stderr, output } = await h.run("--mixpanel-project", "123", "--detach");
      expect(code).toBe(EXIT_FAILED);
      expect(stderr).toContain("username must not contain spaces or colons");
      expect(h.mixpanelUrls).toHaveLength(0);
      expect(h.storedSecret()).toBeUndefined();
      expectNoSecrets(output);

      let printed = "";
      const write = (text: string) => {
        printed += text;
      };
      const usage = await main(["import", "mixpanel", "--mixpanel-project", SECRET], {
        ...h.io,
        stdout: write,
        stderr: write,
      });
      expect(usage).toBe(2);
      expect(printed).toContain("invalid --mixpanel-project");
      expectNoSecrets(printed);
    });

    it("hides a typed secret from later output", async () => {
      const s = scriptedUi([
        ["username", USERNAME],
        ["secret (hidden)", SECRET],
        ["again?", false],
      ]);
      const h = createHarness({ ui: s.ui, mixpanel: () => new Response(echo, { status: 401 }) });
      const { code, output } = await h.run(
        ...["--mixpanel-project", "123", "--mixpanel-timezone", "UTC", "--project", "app"],
      );
      expect(code).toBe(EXIT_FAILED);
      expect(s.left).toEqual([]);
      expect(s.text()).toContain("HTTP 401");
      expectNoSecrets(output + s.text());
      expect(h.storedSecret()).toBeUndefined();
    });
  });

  it("guides a first import, and lets the operator correct the timezone without another request", async () => {
    const s = scriptedUi([
      ["data stored", "us"],
      ["project ID", "123"],
      ["created before 2023", false],
      ["Hapsu project_id", "app"],
      ["username", USERNAME],
      ["secret (hidden)", SECRET],
      ["different project timezone", true],
      ["Project timezone", "Asia/Seoul"],
      ["Start remote Mixpanel history import", true],
    ]);
    const h = createHarness({ ui: s.ui, mixpanel: () => new Response(recentEvents(-540)) });
    const { code, output } = await h.run("--detach");
    expect(code, output + s.text()).toBe(EXIT_OK);
    expect(s.left).toEqual([]);
    // Two `/export` for credential and timezone (this quiet project has too few events on the two
    // latest dates, so seven follow), one `/engage` for the profile count, no repeat.
    expect(h.mixpanelUrls.map((url) => new URL(url).pathname)).toEqual([
      "/api/2.0/export",
      "/api/2.0/export",
      "/api/query/engage",
    ]);
    expect(h.storedSecret()).toBe(PAIR);
    expect(h.runs()[0]?.params).toMatchObject({ mixpanelTimezone: "Asia/Seoul", projectId: "app" });
    expect(s.text()).toContain("9h 00m after");
    expect(s.text()).toContain("Role: Consumer");
    expect(s.text()).toContain("they usually contain names and email addresses");
    expectNoSecrets(output + s.text());
  });

  describe("prints the timezone in use and its source before contacting Mixpanel (#288)", () => {
    const SEOUL_RUN = {
      id: "mixpanel-old-w1",
      status: "complete",
      params: {
        source: "mixpanel",
        mixpanelRegion: "us",
        mixpanelProjectId: "123",
        mixpanelTimezone: "Asia/Seoul",
        projectId: "app",
      },
    };
    const FROM_FLAG = "Mixpanel project timezone: Asia/Seoul (from --mixpanel-timezone)";
    const FROM_EARLIER =
      "Mixpanel project timezone: Asia/Seoul (from the earlier run of this project)";
    const DEFAULT =
      "Mixpanel project timezone: UTC (the default; pass --mixpanel-timezone if the project uses another timezone)";

    it.each([
      ["flag", "Asia/Seoul", FROM_FLAG],
      ["earlier_run", "Asia/Seoul", FROM_EARLIER],
      ["prompt", "Asia/Seoul", "Mixpanel project timezone: Asia/Seoul (as entered)"],
      ["default", "UTC", DEFAULT],
    ] as const)("names the source %s", (source, timezone, line) => {
      expect(mixpanelTimezoneLine(timezone, source)).toBe(line);
    });

    it.each([
      ["--mixpanel-timezone", [SEOUL_RUN], ["--mixpanel-timezone", "Asia/Seoul"], FROM_FLAG],
      ["the earlier run", [SEOUL_RUN], [], FROM_EARLIER],
      ["the UTC default", [], [], DEFAULT],
    ])("non-interactive and --json, from %s, on stderr", async (_, runs, flags, line) => {
      for (const mode of [[], ["--json"]]) {
        const h = createHarness({ stored: true, runs });
        const { code, stdout, stderr } = await h.run(
          ...["--mixpanel-project", "123", "--project", "app", "--detach", ...flags, ...mode],
        );
        expect(code, stderr).toBe(EXIT_OK);
        expect(stderr).toContain(`[import] ${line}\n`);
        expect(stdout).not.toContain("Mixpanel project timezone");
        if (mode.length > 0) JSON.parse(stdout);
      }
    });

    it("--dry-run --json and --verify print it too", async () => {
      const dry = createHarness();
      const json = await dry.run("--mixpanel-project", "123", "--dry-run", "--json");
      expect(json.code, json.stderr).toBe(EXIT_OK);
      expect(json.stderr).toContain(`[import] ${DEFAULT}\n`);
      const verify = createHarness({ runs: [SEOUL_RUN] });
      const started = await verify.run("--mixpanel-project", "123", "--verify", "--detach");
      expect(started.code, started.stderr).toBe(EXIT_OK);
      expect(started.stderr).toContain(`[import] ${FROM_EARLIER}\n`);
    });

    it("in the guided flow, after declining the saved profile, says only that UTC is the default", async () => {
      const s = scriptedUi([
        ["Continue importing Mixpanel 123 (US)", false],
        ["data stored", "us"],
        ["project ID", "123"],
        ["created before 2023", false],
        ["Hapsu project_id", "app"],
        ["Start remote Mixpanel history import", true],
      ]);
      const h = createHarness({ ui: s.ui, stored: true, runs: [SEOUL_RUN] });
      const { code, output } = await h.run("--detach");
      expect(code, output + s.text()).toBe(EXIT_OK);
      expect(s.left).toEqual([]);
      expect(s.text()).toContain(DEFAULT);
      expect(s.text()).not.toContain("no saved settings");
    });

    it("in the guided flow, from the flag, the earlier run, the default or the prompt", async () => {
      const cases: [
        string,
        readonly (readonly [string, string | boolean])[],
        unknown[],
        string[],
      ][] = [
        [FROM_FLAG, [], [SEOUL_RUN], ["--mixpanel-timezone", "Asia/Seoul"]],
        [FROM_EARLIER, [], [SEOUL_RUN], []],
        [DEFAULT, [["created before 2023", false]], [], []],
        [
          "Mixpanel project timezone: Asia/Seoul (as entered)",
          [
            ["created before 2023", true],
            ["Project timezone", "Asia/Seoul"],
          ],
          [],
          [],
        ],
      ];
      for (const [line, prompts, runs, flags] of cases) {
        const s = scriptedUi([...prompts, ["Start remote Mixpanel history import", true]]);
        const h = createHarness({
          ui: s.ui,
          stored: true,
          runs: runs as (typeof SEOUL_RUN)[],
        });
        const { code, output } = await h.run(
          ...["--mixpanel-project", "123", "--project", "app", "--detach", ...flags],
        );
        expect(code, output + s.text()).toBe(EXIT_OK);
        expect(s.left).toEqual([]);
        expect(s.text()).toContain(line);
      }
    });
  });

  it("stores and starts nothing when the plan is declined", async () => {
    const s = scriptedUi([["Start remote Mixpanel history import", false]]);
    const h = createHarness({ ui: s.ui, env: CREDENTIALS });
    const { code } = await h.run(
      ...["--mixpanel-project", "123", "--mixpanel-timezone", "UTC", "--project", "app"],
    );
    expect(code).toBe(EXIT_FAILED);
    expect(s.left).toEqual([]);
    expect(h.storedSecret()).toBeUndefined();
    expect(h.runs()).toHaveLength(0);
    // The guided setup shows the same progress line as a spinner while the probe downloads.
    expect(s.spun).toContain(MIXPANEL_PROBE_PROGRESS);
  });

  it("--verify needs no Mixpanel credential and says what it does not prove", async () => {
    const h = createHarness({ stored: false });
    const started = await h.run(
      ...["--mixpanel-project", "123", "--mixpanel-timezone", "Asia/Seoul", "--verify", "--detach"],
    );
    expect(started.code, started.stderr).toBe(EXIT_OK);
    expect(h.mixpanelUrls).toHaveLength(0);
    const run = h.runs()[0] as NonNullable<ReturnType<typeof h.runs>[0]>;
    expect(run.params).toMatchObject({ action: "verify", mixpanelTimezone: "Asia/Seoul" });

    run.status = "complete";
    run.output = {
      action: "verify",
      verify: { ok: true, checked_pairs: 4, total_exported_distinct: 90, total_hapsu_events: 90 },
    };
    const text = await h.run("--attach", run.id);
    expect(text.code).toBe(EXIT_OK);
    expect(text.stdout).toContain(
      "Verify (staged-export): PASS (4 day/event pairs, exported=90, Hapsu=90, explained_loss=0)",
    );
    expect(text.stdout).not.toContain("PostHog");
    expect(text.stdout).toContain("does not prove that Mixpanel exported every event");
    // No profile check ran (an older Worker, or no snapshot day in range): no profile lines.
    expect(text.stdout).not.toContain("Profiles:");
    expect(text.stdout).not.toContain("Earlier values of a profile");
    const json = JSON.parse((await h.run("--attach", run.id, "--json")).stdout);
    expect(json).toMatchObject({ status: "verified", notes: expect.any(Array) });
  });

  it("--verify shows the profile check, which alone runs to the latest closed day without --to", async () => {
    const h = createHarness({ stored: false });
    await h.run(...["--mixpanel-project", "123", "--verify", "--detach"]);
    const run = h.runs()[0] as NonNullable<ReturnType<typeof h.runs>[0]>;
    const note =
      "User profiles reflect Mixpanel's state when the import ran. Earlier values of a profile are not available and were not imported.";
    const verify = {
      ok: true,
      from_day: "2026-06-01",
      to_day: "2026-06-10",
      checked_pairs: 4,
      total_exported_distinct: 90,
      total_hapsu_events: 90,
      profiles: {
        ok: true,
        days_checked: 2,
        latest_day: "2026-06-12",
        total_expected: 1_200,
        total_hapsu: 1_201,
        missing_sample: [],
        surplus_count: 1,
        note,
      },
    };
    run.status = "complete";
    run.output = { action: "verify", verify };
    const pass = await h.run("--attach", run.id);
    expect(pass.code, pass.output).toBe(EXIT_OK);
    expect(pass.stdout).toContain("Verify (staged-export) [2026-06-01..2026-06-10]: PASS");
    expect(pass.stdout).toContain(
      "  Profiles: PASS (2 snapshot days through 2026-06-12, expected=1200, Hapsu=1201)",
    );
    expect(pass.stdout).toContain(
      "  Profile snapshots after 2026-06-10 were checked through 2026-06-12, the latest closed day; the event range is unchanged.",
    );
    expect(pass.stdout).toContain("more profiles than expected (for example a second import");
    expect(pass.stdout.split(note)).toHaveLength(2);
    const json = JSON.parse((await h.run("--attach", run.id, "--json")).stdout);
    expect(json.verify.profiles).toEqual(verify.profiles);

    run.output = {
      action: "verify",
      ok: false,
      verify: {
        ...verify,
        ok: false,
        to_day: "2026-06-12",
        profiles: {
          ...verify.profiles,
          ok: false,
          total_hapsu: 1_150,
          missing_sample: [{ day: "2026-06-12", expected: 600, hapsuCount: 550 }],
          surplus_count: 0,
        },
      },
    };
    const fail = await h.run("--attach", run.id);
    expect(fail.code).toBe(EXIT_FAILED);
    expect(fail.stdout).toContain("  Profiles: FAIL (2 snapshot days through 2026-06-12");
    expect(fail.stdout).not.toContain("the event range is unchanged");
    expect(fail.stdout).toMatch(/SNAPSHOT DAY\s+EXPECTED\s+HAPSU\n.*2026-06-12\s+600\s+550/);

    // A profile-only failure: hapsu-jobs counts the missing snapshot day in mismatch_count, and
    // the profile lines already report it, so no event "Mismatches" line follows (#232 review).
    for (const profileCount of [{ missing_count: 1 }, {}]) {
      run.output = {
        action: "verify",
        ok: false,
        verify: {
          ...verify,
          ok: false,
          to_day: "2026-06-12",
          mismatch_count: 1,
          mismatches_sample: [],
          profiles: {
            ...verify.profiles,
            ...profileCount,
            ok: false,
            total_hapsu: 1_150,
            missing_sample: [{ day: "2026-06-12", expected: 600, hapsuCount: 550 }],
            surplus_count: 0,
          },
        },
      };
      const profileOnly = await h.run("--attach", run.id);
      expect(profileOnly.code).toBe(EXIT_FAILED);
      expect(profileOnly.stdout).toContain("  Profiles: FAIL");
      expect(profileOnly.stdout).not.toContain("Mismatches:");
    }

    // An event mismatch beside the profile one still prints the event count, without the profile.
    run.output = {
      action: "verify",
      ok: false,
      verify: {
        ...verify,
        ok: false,
        to_day: "2026-06-12",
        mismatch_count: 3,
        mismatches_sample: [],
        profiles: {
          ...verify.profiles,
          ok: false,
          missing_count: 1,
          missing_sample: [{ day: "2026-06-12", expected: 600, hapsuCount: 550 }],
        },
      },
    };
    const both = await h.run("--attach", run.id);
    expect(both.stdout).toContain("  Mismatches: 2 (see full report in R2)");
  });

  it("reports events, discards and profiles of a finished import, and the cutover steps", async () => {
    const h = createHarness({
      runs: [
        {
          id: "mixpanel-a-w1",
          status: "complete",
          params: {
            source: "mixpanel",
            mixpanelRegion: "us",
            mixpanelProjectId: "123",
            projectId: "app",
            noProfiles: true,
          },
        },
      ],
    });
    Object.assign(h.runs()[0] as object, {
      output: {
        action: "import",
        status: "loaded",
        rowsLoaded: 50,
        details: { discarded: { mixpanel_internal: 2 }, rejected: {} },
        profiles: {
          snapshotDay: "2026-06-12",
          since: null,
          fetched: 12,
          rowsLoaded: 11,
          discarded: { no_distinct_id: 1 },
        },
      },
    });
    const { code, stdout } = await h.run("--attach");
    expect(code).toBe(EXIT_OK);
    expect(stdout).toContain("Mixpanel import: loaded");
    expect(stdout).toContain("12 fetched, 11 rows loaded on 2026-06-12 (full snapshot)");
    expect(stdout).toContain("no_distinct_id=1");
    expect(stdout).toContain(`import mixpanel --name ${INSTANCE} --no-profiles --yes`);
    expect(stdout).toContain("delete the service account in Mixpanel");
    expect(stdout).not.toContain("PostHog");
  });

  it.each([
    ["mixpanel_auth", "mixpanel_auth_failed"],
    ["mixpanel_host_unreachable", "mixpanel_check_failed"],
    ["timezone_mismatch", "mixpanel_timezone_mismatch"],
    ["profiles_incomplete", "mixpanel_profiles_incomplete"],
  ])("explains a run that ended with [%s]", async (code, remediation) => {
    const h = createHarness({ runs: [{ id: "mixpanel-a-w1", status: "errored" }] });
    Object.assign(h.runs()[0] as object, {
      error: { name: "Error", message: `[${code}] details` },
    });
    const result = await h.run("--attach", "--json");
    expect(result.code).toBe(EXIT_FAILED);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ error_code: code, remediation: { code: remediation } });
    expect(result.stdout).not.toContain("PostHog");
    if (code === "profiles_incomplete") {
      expect(report.remediation.fix).toContain("skips the events already imported");
      expect(report.remediation.fix).toContain("--no-profiles");
    }
  });

  it.each([
    [
      "rate-limit waits ran out",
      "fetch-profiles b002 p3 w8: [profiles_incomplete] Mixpanel profiles page 3: HTTP 429 (gave up after 8 waits). No profile was loaded.",
      "Mixpanel's rate limit for user profiles did not lift. Run `npx @hapsu/cli import mixpanel",
      "--yes` in an hour or later: it skips the events already imported",
    ],
    [
      "the session was lost too often",
      "fetch-profiles b002 r2 p0: [profiles_incomplete] the session was lost (gave up after 2 restarts). No profile was loaded.",
      "Run `npx @hapsu/cli import mixpanel",
      "--yes` again: it skips the events already imported",
    ],
  ])("explains [profiles_incomplete] when %s", async (_, message, why, when) => {
    const h = createHarness({ runs: [{ id: "mixpanel-a-w1", status: "errored" }] });
    Object.assign(h.runs()[0] as object, { error: { name: "Error", message } });
    const report = JSON.parse((await h.run("--attach", "--json")).stdout);
    expect(report).toMatchObject({
      error_code: "profiles_incomplete",
      remediation: { code: "mixpanel_profiles_incomplete" },
    });
    expect(report.remediation.fix).toContain(why);
    expect(report.remediation.fix).toContain(when);
    expect(report.remediation.fix).toContain("--no-profiles");
    // Waiting helps only with the rate limit.
    expect(report.remediation.fix.includes("rate limit")).toBe(when.includes("hour"));
    const text = await h.run("--attach");
    expect(text.stderr).toContain(`fix: ${report.remediation.fix}`);
  });

  it("--cancel without an ID cancels its own run and leaves a PostHog run alone", async () => {
    const own = createHarness({ runs: [{ id: "mixpanel-a-w1", status: "running" }] });
    const cancelled = await own.run("--cancel");
    expect(cancelled.code).toBe(EXIT_OK);
    expect(own.runs()[0]).toMatchObject({ status: "terminated", rollbackRequested: true });

    const other = createHarness({ runs: [{ id: "posthog-a-w1", status: "running" }] });
    await expect(other.run("--cancel")).rejects.toThrow(
      /is a PostHog import; cancel it with `npx @hapsu\/cli import posthog --name hapsu-prod --cancel`/,
    );
    expect(other.runs()[0]?.status).toBe("running");
    expect((await other.run("--cancel", "posthog-a-w1")).code).toBe(EXIT_OK);

    const idle = await createHarness().run("--cancel");
    expect(idle.stdout).toBe(`No active Mixpanel import running on ${INSTANCE}.\n`);
  });

  it("does not start while a run of the other source holds the lock, and names it", async () => {
    const h = createHarness({
      env: CREDENTIALS,
      runs: [{ id: "posthog-a-w1", status: "running" }],
    });
    const { code, stderr } = await h.run("--mixpanel-project", "123", "--detach");
    expect(code).toBe(EXIT_FAILED);
    expect(stderr).toContain("A PostHog import is already running");
    expect(stderr).toContain("import posthog --name hapsu-prod --attach");
    expect(h.storedSecret()).toBeUndefined();
  });

  it("finds the source of a run with a custom ID in its params", async () => {
    const h = createHarness({
      env: CREDENTIALS,
      runs: [{ id: "backfill-w1", status: "running", params: { source: "mixpanel" } }],
    });
    const { stderr } = await h.run("--mixpanel-project", "123", "--detach");
    expect(stderr).toContain("A Mixpanel import is already running");
  });

  it("--attach names the source of a run with a custom ID, also from the other command", async () => {
    const h = createHarness({
      runs: [{ id: "backfill-w1", status: "running", params: { source: "mixpanel" } }],
    });
    let stdout = "";
    const io: Io = {
      ...h.io,
      stdout: (text) => {
        stdout += text;
      },
    };
    const attach = ["posthog", "--name", INSTANCE, "--attach", "backfill-w1"];
    const s = scriptedUi([]);
    const code = await importCommand(attach, { ...io, interactive: true }, { ui: s.ui });
    expect(code).toBe(EXIT_OK);
    expect(s.text()).toContain(`import mixpanel --name ${INSTANCE} --attach backfill-w1`);

    Object.assign(h.runs()[0] as object, {
      status: "errored",
      error: { name: "Error", message: "[run_locked] busy" },
    });
    expect(await importCommand([...attach, "--json"], io)).toBe(EXIT_FAILED);
    expect(JSON.parse(stdout).error).toBe("A Mixpanel import is already running");
  });

  it("--cleanup-secret deletes only MIXPANEL_SERVICE_ACCOUNT and reminds of the account", async () => {
    const h = createHarness({ stored: true });
    Object.assign(h.cf.workers.get(JOBS)?.secrets ?? {}, { POSTHOG_API_KEY: "phx_other_source" });
    const deleted = await h.run("--cleanup-secret");
    expect(deleted.code).toBe(EXIT_OK);
    expect(deleted.stdout).toContain(`Deleted MIXPANEL_SERVICE_ACCOUNT from ${JOBS}.`);
    expect(deleted.stdout).toContain("does NOT delete the service account in Mixpanel");
    expect(h.cf.workers.get(JOBS)?.secrets).toEqual({ POSTHOG_API_KEY: "phx_other_source" });
    const again = JSON.parse((await h.run("--cleanup-secret", "--json")).stdout);
    expect(again).toMatchObject({ status: "already_absent", secret: "MIXPANEL_SERVICE_ACCOUNT" });
  });

  it("rejects bad values and flags of the other source before any request", async () => {
    const h = createHarness({ env: CREDENTIALS });
    for (const [args, message] of [
      [["--mixpanel-project", "abc"], /expected a numeric project ID/],
      [["--mixpanel-region", "jp"], /expected us, eu, in/],
      [["--mixpanel-timezone", "+09:00"], /expected an IANA timezone name/],
      [["--posthog-project", "1"], /--posthog-project is an option of `hapsu import posthog`/],
      [["--export-lookback-days", "2"], /--export-lookback-days is an option of/],
      [["--update-mixpanel-credentials", "--verify"], /cannot be combined with --verify/],
      [["--update-mixpanel-credentials", "--cancel"], /cannot be combined with --cancel/],
    ] as [string[], RegExp][]) {
      await expect(h.run(...args)).rejects.toThrow(message);
    }
    expect(h.requestCount()).toBe(0);
    await expect(
      importCommand(["posthog", "--name", INSTANCE, "--no-profiles"], h.io),
    ).rejects.toThrow(/--no-profiles is an option of `hapsu import mixpanel`/);
    await expect(importCommand(["amplitude"], h.io)).rejects.toThrow(
      'unknown import source "amplitude" (supported: posthog, mixpanel)',
    );
  });
});

describe("every failure names its step and a cause category (#295)", () => {
  /** Vendor free text that must stay out of the step lines and the failure fields. */
  const VENDOR = "vendor-says-quota-exceeded-for-acct-77";
  const PROJECT = "93";
  const ARGS = ["--mixpanel-project", PROJECT, "--project", "app", "--yes"];
  const FIELDS = ["step", "cause", "http_status", "error_code", "workflow_status", "last_step"];

  /** The lines this change adds: one per step, and the failure. */
  const stepLines = (stderr: string) =>
    stderr
      .split("\n")
      .filter((l) =>
        /^\[import\] (Stored |Created ImportWorkflow |ImportWorkflow instance |failed at step |MIXPANEL_SERVICE_ACCOUNT already)/.test(
          l,
        ),
      );
  const failureLine = (stderr: string) =>
    stepLines(stderr).filter((l) => l.startsWith("[import] failed at step "));
  const failureFields = (json: Record<string, unknown>) =>
    Object.fromEntries(FIELDS.filter((k) => k in json).map((k) => [k, json[k]]));

  /** Without --json, through `main()`, which prints an error that leaves the command. */
  const human = async (h: ReturnType<typeof createHarness>, args: readonly string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await main(["import", "mixpanel", "--name", INSTANCE, ...args], {
      ...h.io,
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
    });
    return { code, stdout, stderr };
  };

  const expectClean = (stderr: string, json?: Record<string, unknown>) => {
    const added = stepLines(stderr).join("\n");
    expect(added).not.toContain(VENDOR);
    expect(failureLine(stderr).join("\n")).not.toContain(PROJECT);
    if (json) {
      const fields = JSON.stringify(failureFields(json));
      expect(fields).not.toContain(VENDOR);
      expect(fields).not.toContain(PROJECT);
    }
    expectNoSecrets(stderr + JSON.stringify(json ?? {}));
  };

  const cfError = (status: number) =>
    Response.json(
      { success: false, result: null, errors: [{ code: 10_000, message: VENDOR }] },
      { status },
    );

  interface Case {
    readonly name: string;
    readonly setup: () => Setup;
    readonly before?: (h: ReturnType<typeof createHarness>) => void;
    readonly flags: readonly string[];
    readonly failure: Record<string, unknown>;
    readonly line: string;
    /** Step lines before the failure line, in order. */
    readonly steps: readonly RegExp[];
  }

  const erroredOnRead =
    (fields: Record<string, unknown>) => (method: string, path: string, cf: FakeCloudflare) => {
      if (method === "GET" && /\/instances\/[^/]+$/.test(path)) {
        for (const run of cf.workflowInstances.get(WORKFLOW) ?? []) {
          Object.assign(run, { status: "errored", ...fields });
        }
      }
      return undefined;
    };

  const STORED = /^\[import\] Stored MIXPANEL_SERVICE_ACCOUNT on hapsu-prod-jobs$/;
  const CREATED = /^\[import\] Created ImportWorkflow instance mixpanel-[\w-]+$/;
  const ENDED = /^\[import\] ImportWorkflow instance mixpanel-[\w-]+ ended: errored$/;

  const cases: Case[] = [
    {
      name: "probe",
      setup: () => ({
        env: CREDENTIALS,
        mixpanel: () => new Response(VENDOR, { status: 401 }),
      }),
      flags: ["--detach"],
      failure: { step: "probe", cause: "source", http_status: 401 },
      line: "[import] failed at step probe: source, HTTP 401",
      steps: [],
    },
    {
      name: "busy_check",
      setup: () => ({ env: CREDENTIALS }),
      before: (h) => {
        h.cf.workflowInstances.set(`${JOBS}-ttl`, [
          { id: "ttl-1", status: "running", created_on: "2026-06-15T11:00:00Z" },
        ]);
      },
      flags: ["--detach"],
      failure: { step: "busy_check", cause: "busy" },
      line: "[import] failed at step busy_check: busy",
      steps: [],
    },
    {
      name: "secret_put (HTTP 500)",
      setup: () => ({
        env: CREDENTIALS,
        intercept: (m, path) =>
          m === "PUT" && path.endsWith("/secrets") ? cfError(500) : undefined,
      }),
      flags: ["--detach"],
      failure: { step: "secret_put", cause: "cloudflare_api", http_status: 500 },
      line: "[import] failed at step secret_put: cloudflare_api, HTTP 500",
      steps: [],
    },
    {
      name: "secret_put (HTTP 403)",
      setup: () => ({
        env: CREDENTIALS,
        intercept: (m, path) =>
          m === "PUT" && path.endsWith("/secrets") ? cfError(403) : undefined,
      }),
      flags: ["--detach"],
      failure: { step: "secret_put", cause: "cloudflare_auth", http_status: 403 },
      line: "[import] failed at step secret_put: cloudflare_auth, HTTP 403",
      steps: [],
    },
    {
      name: "instance_create",
      setup: () => ({
        env: CREDENTIALS,
        intercept: (m, path) =>
          m === "POST" && path.endsWith("/instances") ? cfError(500) : undefined,
      }),
      flags: ["--detach"],
      failure: { step: "instance_create", cause: "cloudflare_api", http_status: 500 },
      line: "[import] failed at step instance_create: cloudflare_api, HTTP 500",
      steps: [STORED],
    },
    {
      name: "workflow, errored without an error and no step",
      setup: () => ({ env: CREDENTIALS, intercept: erroredOnRead({ steps: [] }) }),
      flags: ["--wait"],
      failure: {
        step: "workflow",
        cause: "workflow",
        workflow_status: "errored",
        last_step: null,
      },
      line: "[import] failed at step workflow: workflow, status errored, no step ran",
      steps: [STORED, CREATED, ENDED],
    },
    {
      name: "workflow, errored without an error after a failed step",
      setup: () => ({
        env: CREDENTIALS,
        intercept: erroredOnRead({
          steps: [
            { name: "prepare-run-1", type: "step", success: true },
            { name: "load b001 2026-06-12", type: "step", success: false },
          ],
        }),
      }),
      flags: ["--wait"],
      failure: {
        step: "workflow",
        cause: "workflow",
        workflow_status: "errored",
        last_step: { name: "load b001 2026-06-12", status: "failed" },
      },
      line: '[import] failed at step workflow: workflow, status errored, last step "load b001 2026-06-12" failed',
      steps: [STORED, CREATED, ENDED],
    },
    {
      name: "workflow, errored after a failed fetch step, then cleanup and rollback (#244)",
      setup: () => ({
        env: CREDENTIALS,
        intercept: erroredOnRead({
          steps: [
            { name: "prepare-run-1", type: "step", success: true },
            { name: "fetch-profiles b002 p0-1", type: "step", success: true },
            { name: "fetch-profiles b002 p25-1", type: "step", success: true },
            {
              name: "fetch-profiles b002 p50-1",
              type: "step",
              success: false,
              attempts: [
                {
                  success: false,
                  error: {
                    name: "Error",
                    message: "Attempt failed due to internal workflows error",
                  },
                },
                { success: false, error: { name: "Error", message: `${VENDOR} ${PROJECT}` } },
                { success: false, error: { name: "Error", message: "Network connection lost." } },
              ],
            },
            { name: "stop container-1", type: "step", success: true },
            { name: "prepare-run-1", type: "rollback", success: true },
          ],
        }),
      }),
      flags: ["--wait"],
      failure: {
        step: "workflow",
        cause: "workflow",
        workflow_status: "errored",
        last_step: {
          name: "fetch-profiles b002 p50-1",
          status: "failed",
          error_category: "network_lost",
        },
      },
      line: '[import] failed at step workflow: workflow, status errored, last step "fetch-profiles b002 p50-1" failed (network_lost)',
      steps: [STORED, CREATED, ENDED],
    },
    {
      name: "workflow, errored with a vendor error on the failed step's last attempt",
      setup: () => ({
        env: CREDENTIALS,
        intercept: erroredOnRead({
          steps: [
            { name: "prepare-run-1", type: "step", success: true },
            {
              name: "fetch-profiles b001 p0-1",
              type: "step",
              success: false,
              attempts: [
                { success: false, error: { name: "Error", message: `${VENDOR} ${PROJECT}` } },
              ],
            },
            { name: "stop container-1", type: "step", success: true },
          ],
        }),
      }),
      flags: ["--wait"],
      failure: {
        step: "workflow",
        cause: "workflow",
        workflow_status: "errored",
        last_step: { name: "fetch-profiles b001 p0-1", status: "failed", error_category: "other" },
      },
      line: '[import] failed at step workflow: workflow, status errored, last step "fetch-profiles b001 p0-1" failed (other)',
      steps: [STORED, CREATED, ENDED],
    },
    {
      name: "workflow, errored with a known error code",
      setup: () => ({
        env: CREDENTIALS,
        intercept: erroredOnRead({
          error: { name: "Error", message: `[mixpanel_auth] ${VENDOR}` },
          steps: [{ name: "prepare-run-1", type: "step", success: null }],
        }),
      }),
      flags: ["--wait"],
      failure: {
        step: "workflow",
        cause: "source",
        workflow_status: "errored",
        error_code: "mixpanel_auth",
        last_step: { name: "prepare-run-1", status: "unfinished" },
      },
      line: '[import] failed at step workflow: source, status errored, error code mixpanel_auth, last step "prepare-run-1" unfinished',
      steps: [STORED, CREATED, ENDED],
    },
  ];

  const expectSteps = (stderr: string, c: Case) => {
    const lines = stepLines(stderr);
    expect(lines).toHaveLength(c.steps.length + 1);
    c.steps.forEach((re, i) => {
      expect(lines[i]).toMatch(re);
    });
    expect(lines.at(-1)).toBe(c.line);
  };

  it.each(cases)(
    "$name, with --json: the failure JSON on stdout, one line per step on stderr",
    async (c) => {
      const h = createHarness(c.setup());
      c.before?.(h);
      const { code, stdout, stderr } = await h.run(...ARGS, ...c.flags, "--json");
      expect(code, stderr).toBe(EXIT_FAILED);
      const json = JSON.parse(stdout) as Record<string, unknown>;
      expect(json.ok).toBe(false);
      expect(failureFields(json)).toEqual(c.failure);
      expectSteps(stderr, c);
      expectClean(stderr, json);
    },
  );

  it.each(cases)("$name, without --json: the same lines on stderr", async (c) => {
    const h = createHarness(c.setup());
    c.before?.(h);
    const { code, stdout, stderr } = await human(h, [...ARGS, ...c.flags]);
    expect(code, stderr).toBe(EXIT_FAILED);
    expect(stdout).toBe("");
    expectSteps(stderr, c);
    expectClean(stderr);
  });

  it("says what an errored instance without an error did, in the error line too", async () => {
    const h = createHarness({ env: CREDENTIALS, intercept: erroredOnRead({ steps: [] }) });
    const { stderr } = await human(h, [...ARGS, "--wait"]);
    expect(stderr).toMatch(
      /error: ImportWorkflow mixpanel-[\w-]+ failed: status "errored" without an error; no step ran\n/,
    );
  });

  it("a run that succeeds prints one line per step, and the JSON stays on stdout", async () => {
    const h = createHarness({
      env: CREDENTIALS,
      intercept: (method, path, cf) => {
        if (method === "GET" && /\/instances\/[^/]+$/.test(path)) {
          for (const run of cf.workflowInstances.get(WORKFLOW) ?? []) {
            Object.assign(run, {
              status: "complete",
              output: { action: "import", status: "loaded" },
            });
          }
        }
        return undefined;
      },
    });
    const { code, stdout, stderr } = await h.run(...ARGS, "--wait", "--json");
    expect(code, stderr).toBe(EXIT_OK);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, status: "loaded" });
    const lines = stepLines(stderr);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(STORED);
    expect(lines[1]).toMatch(CREATED);
    expect(lines[2]).toMatch(
      /^\[import\] ImportWorkflow instance mixpanel-[\w-]+ ended: complete$/,
    );
  });

  it("a reused secret says it was not written", async () => {
    const h = createHarness({ stored: true });
    const { code, stderr } = await h.run(...ARGS, "--detach", "--json");
    expect(code, stderr).toBe(EXIT_OK);
    expect(stepLines(stderr)).toEqual([
      "[import] MIXPANEL_SERVICE_ACCOUNT already stored on hapsu-prod-jobs; not written",
      expect.stringMatching(CREATED),
    ]);
  });

  describe("round 1 review (#296)", () => {
    /** Synthetic identifiers and a secret form, as a vendor might echo them. */
    const ECHO = `project_id=${PROJECT} distinct_id=synthetic_visitor echoed-by-vendor ${PAIR}`;
    const IDS = /mixpanel-\d{8}T\d{6}Z-[0-9a-f]{8}-w[0-9a-f]{8}/g;
    /** The whole of both streams, with Hapsu's own run IDs (random hex) taken out. */
    const expectNoVendorText = (out: { stdout: string; stderr: string }) => {
      const all = (out.stdout + out.stderr).replace(IDS, "<run>");
      for (const text of [
        "synthetic_visitor",
        "distinct_id",
        "project_id",
        PROJECT,
        "echoed-by-vendor",
      ]) {
        expect(all).not.toContain(text);
      }
      expectNoSecrets(all);
    };
    const both = async (h: () => ReturnType<typeof createHarness>, args: readonly string[]) => ({
      json: await h().run(...args, "--json"),
      text: await human(h(), args),
    });

    it("keeps vendor text and identifiers out of both streams, in both modes", async () => {
      const cfEcho = (m: string, path: string) =>
        m === "POST" && path.endsWith("/instances")
          ? Response.json(
              { success: false, result: null, errors: [{ code: 10_000, message: ECHO }] },
              { status: 500 },
            )
          : undefined;
      const scenarios: [string, () => ReturnType<typeof createHarness>, readonly string[]][] = [
        [
          "a Mixpanel 401 body",
          () =>
            createHarness({
              env: CREDENTIALS,
              mixpanel: () => new Response(ECHO, { status: 401 }),
            }),
          ["--detach"],
        ],
        [
          "a Cloudflare 500 body",
          () => createHarness({ env: CREDENTIALS, intercept: cfEcho }),
          ["--detach"],
        ],
        [
          "a Workflow error with a bracketed identifier",
          () =>
            createHarness({
              env: CREDENTIALS,
              intercept: erroredOnRead({
                error: {
                  name: "Error",
                  message: `error for distinct_id [synthetic_visitor] ${ECHO}`,
                },
                steps: [{ name: "prepare-run-1", type: "step", success: false }],
              }),
            }),
          ["--wait"],
        ],
      ];
      for (const [name, h, flags] of scenarios) {
        const { json, text } = await both(h, [...ARGS, ...flags]);
        expect(json.code, name).toBe(EXIT_FAILED);
        expect(text.code, name).toBe(EXIT_FAILED);
        expect(JSON.parse(json.stdout).ok, name).toBe(false);
        expectNoVendorText(json);
        expectNoVendorText(text);
        if (name.startsWith("a Workflow")) {
          expect(JSON.parse(json.stdout)).not.toHaveProperty("error_code");
          expect(json.stdout).toContain("with an error of no known code");
        }
      }
    });

    it("reports a response body that breaks off while the run is followed, in both modes", async () => {
      const dropped = (m: string, path: string) =>
        m === "GET" && /\/instances\/[^/]+$/.test(path)
          ? new Response(
              new ReadableStream({
                pull(controller) {
                  controller.error(new TypeError("terminated"));
                },
              }),
              { status: 200 },
            )
          : undefined;
      const h = () => createHarness({ env: CREDENTIALS, intercept: dropped });
      const { json, text } = await both(h, [...ARGS, "--wait"]);
      expect(json.code).toBe(EXIT_FAILED);
      expect(JSON.parse(json.stdout)).toMatchObject({
        ok: false,
        step: "workflow",
        cause: "network",
      });
      for (const out of [json, text]) {
        expect(failureLine(out.stderr)).toEqual(["[import] failed at step workflow: network"]);
      }
      expect(text.code).toBe(EXIT_FAILED);
      expect(text.stdout).toBe("");
    });

    it("a verification mismatch names the status and last step, in both modes", async () => {
      const h = () => {
        const harness = createHarness({
          runs: [
            {
              id: "mixpanel-a-w1",
              status: "complete",
              params: { source: "mixpanel", action: "verify", mixpanelProjectId: "123" },
            },
          ],
        });
        Object.assign(harness.runs()[0] as object, {
          output: {
            action: "verify",
            ok: false,
            verify: { ok: false, checked_pairs: 1, mismatches: [{ day: "2026-06-10" }] },
          },
          steps: [{ name: "verify-1", type: "step", success: true }],
        });
        return harness;
      };
      const { json, text } = await both(h, ["--attach", "mixpanel-a-w1"]);
      expect(json.code).toBe(EXIT_FAILED);
      expect(failureFields(JSON.parse(json.stdout))).toEqual({
        step: "workflow",
        cause: "verify_mismatch",
        workflow_status: "complete",
        last_step: { name: "verify-1", status: "succeeded" },
      });
      for (const out of [json, text]) {
        expect(stepLines(out.stderr)).toEqual([
          "[import] ImportWorkflow instance mixpanel-a-w1 ended: complete",
          '[import] failed at step workflow: verify_mismatch, status complete, last step "verify-1" succeeded',
        ]);
      }
      expect(text.code).toBe(EXIT_FAILED);
    });

    it("a Cloudflare outage before the probe is cloudflare_api, not usage, and keeps exit 2", async () => {
      const outage = (m: string, path: string) =>
        m === "GET" && path.endsWith(`/workers/scripts/${INSTANCE}-ingest/settings`)
          ? Response.json(
              { success: false, result: null, errors: [{ code: 10_013, message: ECHO }] },
              { status: 500 },
            )
          : undefined;
      const h = () => createHarness({ env: CREDENTIALS, intercept: outage });
      const { json, text } = await both(h, [...ARGS, "--detach"]);
      expect(json.code).toBe(2);
      expect(failureFields(JSON.parse(json.stdout))).toEqual({
        step: "probe",
        cause: "cloudflare_api",
        http_status: 500,
      });
      expect(text.code).toBe(2);
      for (const out of [json, text]) {
        expect(failureLine(out.stderr)).toEqual([
          "[import] failed at step probe: cloudflare_api, HTTP 500",
        ]);
      }
      expectNoVendorText(json);
      expectNoVendorText(text);
    });
  });

  describe("round 2 review (#296)", () => {
    const both = async (h: () => ReturnType<typeof createHarness>, args: readonly string[]) => ({
      json: await h().run(...args, "--json"),
      text: await human(h(), args),
    });
    const TIMEOUT_ERROR = {
      name: "NonRetryableError",
      message: `stage b001: exit 1: [step_timeout] ${VENDOR} distinct_id=synthetic_visitor`,
    };

    it("the CLI's hint is the jobs Worker's text", () => {
      // `apps/jobs` cannot be imported here (`cloudflare:workers`), so compare its source.
      const jobs = readFileSync(
        new URL("../../../apps/jobs/src/import-workflow.ts", import.meta.url),
        "utf-8",
      );
      expect(jobs).toContain(
        '"The batch is already one day (--batch-days 1), so a smaller --batch-days cannot help."',
      );
      expect(jobs).toContain(
        `\`Rerun with --batch-days \${smaller} (this run used \${batchDays}).\``,
      );
      expect(mixpanelStageTimeoutHint(4)).toBe("Rerun with --batch-days 2 (this run used 4).");
      expect(mixpanelStageTimeoutHint(3)).toBe("Rerun with --batch-days 1 (this run used 3).");
    });

    it.each([
      [5, "Rerun with --batch-days 2 (this run used 5)."],
      [1, "The batch is already one day (--batch-days 1), so a smaller --batch-days cannot help."],
    ])(
      "a stage timeout of a new run at --batch-days %i names the smaller setting",
      async (days, hint) => {
        expect(hint).toBe(mixpanelStageTimeoutHint(days));
        const h = () =>
          createHarness({
            env: CREDENTIALS,
            intercept: erroredOnRead({
              error: TIMEOUT_ERROR,
              steps: [{ name: "stage b001", type: "step", success: false }],
            }),
          });
        const { json, text } = await both(h, [...ARGS, "--batch-days", String(days), "--wait"]);
        const report = JSON.parse(json.stdout);
        expect(report).toMatchObject({
          step: "workflow",
          cause: "workflow",
          error_code: "step_timeout",
        });
        expect(report.error).toContain(hint);
        expect(text.stderr).toContain(hint);
        for (const out of [json, text]) {
          expect(failureLine(out.stderr)).toEqual([
            '[import] failed at step workflow: workflow, status errored, error code step_timeout, last step "stage b001" failed',
          ]);
          expect(out.stdout + out.stderr).not.toContain(VENDOR);
          expect(out.stdout + out.stderr).not.toContain("synthetic_visitor");
        }
      },
    );

    it.each([
      [5, "Rerun with --batch-days 2 (this run used 5)."],
      [1, "The batch is already one day (--batch-days 1), so a smaller --batch-days cannot help."],
    ])(
      "on reattach, the hint comes from the original run's --batch-days %i",
      async (days, hint) => {
        const h = () => {
          const harness = createHarness({
            runs: [
              {
                id: "mixpanel-a-w1",
                status: "errored",
                params: { source: "mixpanel", action: "import", batchDays: days },
              },
            ],
          });
          Object.assign(harness.runs()[0] as object, {
            error: TIMEOUT_ERROR,
            steps: [{ name: "stage b001", type: "step", success: false }],
          });
          return harness;
        };
        // The poller throws for an errored run; the hint must survive that path.
        const { json, text } = await both(h, ["--attach", "mixpanel-a-w1", "--wait"]);
        expect(json.code).toBe(EXIT_FAILED);
        expect(JSON.parse(json.stdout).error).toContain(hint);
        expect(text.stderr).toContain(hint);
        expect(text.stdout + text.stderr + json.stdout).not.toContain(VENDOR);
      },
    );

    it.each([
      [500, "cloudflare_api"],
      [403, "cloudflare_auth"],
    ])(
      "a failed Cloudflare account listing (HTTP %i) is %s, with exit 2",
      async (status, cause) => {
        const h = () =>
          createHarness({
            env: { ...CREDENTIALS, CLOUDFLARE_ACCOUNT_ID: "" },
            intercept: (m, path) =>
              m === "GET" && path === "/client/v4/accounts"
                ? Response.json(
                    { success: false, result: null, errors: [{ code: 10_000, message: VENDOR }] },
                    { status },
                  )
                : undefined,
          });
        const { json, text } = await both(h, [...ARGS, "--detach"]);
        expect(json.code).toBe(2);
        expect(text.code).toBe(2);
        expect(failureFields(JSON.parse(json.stdout))).toEqual({
          step: "probe",
          cause,
          http_status: status,
        });
        for (const out of [json, text]) {
          expect(failureLine(out.stderr)).toEqual([
            `[import] failed at step probe: ${cause}, HTTP ${status}`,
          ]);
          expect(out.stdout + out.stderr).not.toContain(VENDOR);
        }
        const said = JSON.parse(json.stdout).error as string;
        if (status === 500) expect(said).not.toContain("rejected");
        else expect(said).toContain("rejected this token");
      },
    );
  });
});
