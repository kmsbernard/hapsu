import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { wranglerVersion } from "../src/cf/remediate.ts";
import { InitSession } from "../src/cf/session.ts";
import { dataTokenTemplateUrl } from "../src/cf/tokens-guide.ts";
import { CANCEL_ANSWER, CancelledError, createClackUi, createPromptUi } from "../src/cf/ui.ts";
import {
  classifyRawKeyChunk,
  runWaitController,
  type WaitKeyAction,
} from "../src/cf/wait-controller.ts";
import { type CfDeps, Redactor } from "../src/io.ts";
import { CF_ACCOUNT, DATA_TOKEN, DEPLOY_TOKEN, FakeCloudflare, S3 } from "./fake-cloudflare.ts";
import { type FakeIoOptions, fakeIo, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));

function makeDeps(
  fake: FakeCloudflare,
  openedUrls: string[] = [],
  extra: Partial<CfDeps> = {},
): CfDeps {
  let counter = 0;
  return {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
    openBrowser: async (url) => {
      openedUrls.push(url);
      return true;
    },
    ...extra,
  };
}

function cf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions & { deps?: Partial<CfDeps>; openedUrls?: string[] } = {},
) {
  return run(argv, {
    env: {},
    fetch: fake.fetch,
    ...options,
    cf: makeDeps(fake, options.openedUrls, options.deps),
  });
}

describe("Stage 2: WaitController & raw-mode terminal safety", () => {
  it("classifyRawKeyChunk accepts single control keys and discards pasted tokens & escape sequences (P0-5)", () => {
    expect(classifyRawKeyChunk("\x03")).toBe("cancel");
    expect(classifyRawKeyChunk("\r")).toBe("check");
    expect(classifyRawKeyChunk("\n")).toBe("check");
    expect(classifyRawKeyChunk("m")).toBe("menu");
    expect(classifyRawKeyChunk("M")).toBe("menu");
    // Multi-byte pasted token containing 'm', 'j', 'k', newline must be completely ignored.
    expect(classifyRawKeyChunk("cfat_jmkm1234567890\n")).toBe("ignore");
    expect(classifyRawKeyChunk("mm")).toBe("ignore");
    // ANSI escape / arrow keys must be ignored.
    expect(classifyRawKeyChunk("\x1b[A")).toBe("ignore");
    expect(classifyRawKeyChunk("\x1b")).toBe("ignore");
    expect(classifyRawKeyChunk("j")).toBe("ignore");
  });

  it("polls without overlapping, coalesces Enter during in-flight probe, pauses on 429, and aborts on menu/cancel", async () => {
    const timers: { id: number; fn: () => void; ms: number }[] = [];
    let nextTimer = 1;
    const setTimer = (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timers.push({ id, fn, ms });
      return id;
    };
    const clearTimer = (handle: unknown) => {
      const idx = timers.findIndex((t) => t.id === handle);
      if (idx >= 0) timers.splice(idx, 1);
    };

    // 1. Coalescing + 429 backoff (Enter respects cooldown) + resolution
    let nowMs = 1_000;
    let keyCb: ((a: WaitKeyAction) => void) | undefined;
    let resolveFirst!: () => void;
    let probeCalls = 0;
    const statuses: string[] = [];

    const waitP = runWaitController({
      intervalMs: 4000,
      timeoutMs: 60_000,
      now: () => nowMs,
      setTimer,
      clearTimer,
      onStatus: (s) => statuses.push(s),
      subscribeKey: (cb) => {
        keyCb = cb;
        return () => {
          keyCb = undefined;
        };
      },
      probe: async () => {
        probeCalls += 1;
        if (probeCalls === 1) {
          await new Promise<void>((r) => {
            resolveFirst = r;
          });
          return { ok: false, rateLimited: true, retryAfterMs: 12_000 };
        }
        return { ok: true, detail: "enabled" };
      },
    });

    // Pressing Enter while probe #1 is in flight must coalesce (still 1 call).
    keyCb?.("check");
    expect(probeCalls).toBe(1);

    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(statuses[0]).toContain("Rate limited");
    expect(timers.some((t) => t.ms === 12_000)).toBe(true);

    // Pressing Enter during active 429 cooldown must be ignored (still 1 call).
    keyCb?.("check");
    expect(probeCalls).toBe(1);

    // Once cooldown elapses, pressing Enter triggers probe #2 immediately.
    nowMs += 12_000;
    keyCb?.("check");
    const outcome = await waitP;
    expect(outcome).toEqual({ kind: "resolved", detail: "enabled" });
    expect(probeCalls).toBe(2);
    expect(timers).toEqual([]);
    expect(keyCb).toBeUndefined();

    // 2. Pressing 'm' aborts the in-flight probe cleanly.
    let aborted = false;
    let keyCb2: ((a: WaitKeyAction) => void) | undefined;
    const waitMenu = runWaitController({
      setTimer,
      clearTimer,
      subscribeKey: (cb) => {
        keyCb2 = cb;
        return () => {
          keyCb2 = undefined;
        };
      },
      probe: (signal) =>
        new Promise((_res, rej) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("aborted"));
          });
        }),
    });
    keyCb2?.("menu");
    expect(await waitMenu).toEqual({ kind: "menu" });
    expect(aborted).toBe(true);
    expect(timers).toEqual([]);
  });

  it("createClackUi waitForCondition restores raw mode, ignores pastes, pauses stdin, and handles SIGINT", async () => {
    const input = new PassThrough() as PassThrough & {
      isTTY: boolean;
      isRaw: boolean;
      setRawMode: (mode: boolean) => void;
    };
    const rawHistory: boolean[] = [];
    input.isTTY = true;
    input.isRaw = false;
    input.setRawMode = (mode: boolean) => {
      rawHistory.push(mode);
      input.isRaw = mode;
    };
    const pauseSpy = vi.spyOn(input, "pause");

    const { io } = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } });
    const ui = createClackUi(io, { input });

    let probeCount = 0;
    const waitP = ui.waitForCondition({
      message: "Waiting for R2...",
      intervalMs: 60_000,
      probe: async () => {
        probeCount += 1;
        return probeCount >= 2 ? { ok: true, detail: "ready" } : { ok: false };
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    // Pasted token containing 'm' and '\n' must NOT open menu or trigger check!
    input.write("cfat_token_with_m_and_newline\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(probeCount).toBe(1);

    // Single Enter byte triggers immediate re-check -> resolves!
    input.write("\r");
    const outcome = await waitP;
    expect(outcome).toEqual({ kind: "resolved", detail: "ready" });
    expect(rawHistory).toEqual([true, false]);
    expect(input.isRaw).toBe(false);
    expect(pauseSpy).toHaveBeenCalled();

    // Ctrl+C throws CancelledError after restoring raw mode when onInterrupt is omitted.
    const cancelP = ui.waitForCondition({
      message: "Waiting forever...",
      intervalMs: 60_000,
      probe: async () => ({ ok: false }),
    });
    await new Promise((r) => setTimeout(r, 10));
    input.write("\x03");
    await expect(cancelP).rejects.toBeInstanceOf(CancelledError);
    expect(input.isRaw).toBe(false);

    // When onInterrupt is provided, Ctrl+C restores raw mode FIRST and invokes onInterrupt without throwing.
    let interruptedWithRawOff = false;
    const interruptP = ui.waitForCondition({
      message: "Waiting with interrupt handler...",
      intervalMs: 60_000,
      probe: async () => ({ ok: false }),
      onInterrupt: () => {
        interruptedWithRawOff = input.isRaw === false;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    input.write("\x03");
    expect(await interruptP).toEqual({ kind: "cancelled" });
    expect(interruptedWithRawOff).toBe(true);
  });
});

describe("Stage 2: InitSession verify-before-commit & P0-2 Option A swap guard", () => {
  it("verifies candidate tokens on the same account before committing and redacts rejected attempts", async () => {
    const fake = new FakeCloudflare();
    const badCandidate = "bad-replacement-token-999999999";
    const goodReplacement = "good-replacement-deploy-token-8888";
    const goodDataReplacement = "good-replacement-data-token-7777";
    fake.tokens.add(goodReplacement);
    fake.tokens.add(goodDataReplacement);
    fake.userOwnedTokens.add(goodReplacement);

    const { io } = fakeIo({ fetch: fake.fetch });
    const progressRedactor = new Redactor();
    const outRedactor = new Redactor();
    const wranglerTokens: string[] = [];

    const session = new InitSession({
      accountId: CF_ACCOUNT,
      accountName: "Acme Corp",
      tokens: {
        deploy: DEPLOY_TOKEN,
        data: DATA_TOKEN,
        sql: DATA_TOKEN,
        analytics: DEPLOY_TOKEN,
        single: false,
      },
      rawIo: io,
      progressRedactor,
      outRedactor,
      retry: { sleep: async () => {} },
      wranglerFactory: (creds) => {
        wranglerTokens.push(creds.token);
        return fake.wrangler();
      },
      initialEnvTokens: new Set(["CLOUDFLARE_API_TOKEN", "HAPSU_DATA_TOKEN"]),
    });

    // Rejected candidate leaves session untouched but is redacted in BOTH redactors.
    const bad = await session.verifyAndCommitToken("deploy", badCandidate);
    expect(bad.ok).toBe(false);
    expect(session.tokens.deploy).toBe(DEPLOY_TOKEN);
    expect(progressRedactor.scrub(badCandidate)).toBe("<deploy>");
    expect(outRedactor.scrub(badCandidate)).toBe("<deploy>");

    // Valid deploy token commits, updates scope to user, rebuilds api & wrangler, records stale env.
    const good = await session.verifyAndCommitToken("deploy", goodReplacement);
    expect(good.ok).toBe(true);
    expect(session.tokens.deploy).toBe(goodReplacement);
    expect(session.deployTokenScope).toBe("user");
    expect(wranglerTokens).toEqual([DEPLOY_TOKEN, goodReplacement]);
    expect(session.replacedEnvTokens).toContain("CLOUDFLARE_API_TOKEN");

    // Data token equal to deploy token is rejected.
    const dup = await session.verifyAndCommitToken("data", goodReplacement);
    expect(dup.ok).toBe(false);
    expect(dup.ok === false && dup.error).toContain("same value as your deploy token");

    // Data token swap succeeds BEFORE any token-bearing step completes (and syncs sql when shared).
    expect(session.canSwapDataToken()).toBe(true);
    const dataSwap = await session.verifyAndCommitToken("data", goodDataReplacement);
    expect(dataSwap.ok).toBe(true);
    expect(session.tokens.data).toBe(goodDataReplacement);
    expect(session.tokens.sql).toBe(goodDataReplacement);

    // P0-2 Option A: once a token-bearing step completes, further data swaps are blocked!
    session.markStepCompleted("compaction");
    expect(session.canSwapDataToken()).toBe(false);
    const blockedSwap = await session.verifyAndCommitToken("data", DATA_TOKEN);
    expect(blockedSwap.ok).toBe(false);
    expect(blockedSwap.ok === false && blockedSwap.error).toContain("Tear down");

    // P1-4: syncFromSnapshot seeds both data and SQL swap guards on resume.
    const resumed = new InitSession({
      accountId: CF_ACCOUNT,
      tokens: {
        deploy: DEPLOY_TOKEN,
        data: DATA_TOKEN,
        sql: DATA_TOKEN,
        analytics: DEPLOY_TOKEN,
        single: false,
      },
      rawIo: io,
      progressRedactor: new Redactor(),
      outRedactor: new Redactor(),
      retry: { sleep: async () => {} },
      wranglerFactory: () => fake.wrangler(),
      initialSnapshot: {
        bucket: true,
        catalog: {
          status: "active",
          catalogUri: "https://catalog.fake.test",
          warehouse: "w",
          compaction: "enabled",
          compactionTargetSizeMb: "128",
          snapshotExpiration: "enabled",
          maxSnapshotAge: "1d",
          minSnapshotsToKeep: 5,
          credentialStatus: "present",
        },
        streams: {},
        sinks: {},
        pipelines: {},
        workers: { mcp: { secrets: [], marker: null, markerReadable: true } },
        workflow: false,
        existingWorkflows: [],
        containerApps: [],
        durableObjects: [],
        subdomain: "acme",
        domains: [],
        accessApps: [],
        accessReadable: true,
        writeKeys: { kind: "absent" },
        mcpAccessAud: null,
        mcpVersion: null,
        jobsHasImportSources: false,
      },
    });
    expect(resumed.canSwapDataToken()).toBe(false);
    expect(resumed.canSwapSqlToken()).toBe(false);
  });
});

describe("Stage 2: end-to-end Phase 1A -> 1B -> 1C preflight repair", () => {
  it("Scenario A: fresh Free account with no Paid, no R2, and no workers.dev completes in one session", async () => {
    const fake = new FakeCloudflare();
    fake.workersPaid = false;
    fake.r2Enabled = false;
    fake.subdomain = null;
    fake.takenSubdomains.add("taken-sub");

    const opened: string[] = [];
    const res = await cf(fake, ["init"], {
      env: {},
      interactive: true,
      openedUrls: opened,
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          // Simulate user completing each dashboard action as soon as the browser opens!
          if (url.includes("/workers/plans")) fake.workersPaid = true;
          if (url.includes("/r2/overview")) fake.r2Enabled = true;
          return true;
        },
      },
      answers: [
        // Phase 1A: deploy token (accepted even though R2 is disabled 10042!)
        "y", // open deploy token URL
        DEPLOY_TOKEN, // paste deploy token
        // Phase 1B: 3 account blockers cleared in-place!
        "browser", // [1] Workers Paid -> opens workers/plans -> auto-detected!
        "browser", // [2] R2 -> opens r2/overview -> auto-detected!
        "cli", // [3] workers.dev -> CLI direct registration
        "taken-sub", // first attempt -> 409 taken
        "y", // try another subdomain name
        "acme-fresh", // second attempt -> succeeds!
        // Phase 1C: R2 is now enabled -> create HAPSU_DATA_TOKEN
        "create",
        "y", // open the pre-filled data token URL
        DATA_TOKEN,
        "reuse", // reuse data token as SQL token
        // Phase 2: setup prompts
        "fresh", // label
        "prod", // project
        "standard", // quota
        "y", // confirm deployment
      ],
    });

    expect(res.code).toBe(0);
    expect(fake.subdomain).toBe("acme-fresh");
    expect(fake.workers.size).toBe(3);
    expect(opened).toContain(`https://dash.cloudflare.com/${CF_ACCOUNT}/workers/plans`);
    expect(opened).toContain(`https://dash.cloudflare.com/${CF_ACCOUNT}/r2/overview`);
    expect(opened).toContain(dataTokenTemplateUrl());
    expect(res.stdout).toContain("acme-fresh.workers.dev");
    // No raw account ID or token leaked into terminal output.
    for (const secret of [DEPLOY_TOKEN, DATA_TOKEN, CF_ACCOUNT]) {
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }
  });

  it("allows bypassing Workers Paid advisory for Enterprise/contract accounts", async () => {
    const fake = new FakeCloudflare();
    fake.workersPaid = false;
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "ent",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: {
          CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
          HAPSU_DATA_TOKEN: DATA_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
        },
        interactive: true,
        answers: [
          "continue", // "I already have Workers Paid (or Enterprise contract) — continue"
          "y", // confirm deploy
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(fake.workers.size).toBe(3);
  });

  it("edits an env deploy token missing a permission in-place by polling only the failing probe", async () => {
    const fake = new FakeCloudflare();
    fake.deny.add("/pipelines/");
    const opened: string[] = [];

    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "edit",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: {
          CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
          HAPSU_DATA_TOKEN: DATA_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
        },
        interactive: true,
        openedUrls: opened,
        deps: {
          openBrowser: async (url) => {
            opened.push(url);
            // User grants Pipelines Edit on the existing token in the dashboard!
            fake.deny.delete("/pipelines/");
            return true;
          },
        },
        answers: [
          "edit", // open API tokens page & auto-detect
          "y", // confirm deploy
        ],
      },
    );

    expect(res.code).toBe(0);
    expect(opened).toEqual([`https://dash.cloudflare.com/${CF_ACCOUNT}/api-tokens`]);
    expect(fake.workers.size).toBe(3);
    // The blocker note prints the edit link once; opening the browser does not repeat it.
    const lines = (res.stdout + res.stderr).split("\n").map((l) => l.trim());
    expect(lines.filter((l) => /^https:\/\/\S*api-tokens\S*$/.test(l))).toHaveLength(1);
    expect(lines.some((l) => l.startsWith("Opened the link above in your browser"))).toBe(true);
  });

  it("recovers from an explicit --account-id mismatch by switching to an accessible account", async () => {
    const fake = new FakeCloudflare();
    const wrongAccount = "ffffffffffffffffffffffffffffffff";
    const res = await cf(
      fake,
      [
        "init",
        "--account-id",
        wrongAccount,
        "--label",
        "acct",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: {
          CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
          HAPSU_DATA_TOKEN: DATA_TOKEN,
        },
        interactive: true,
        answers: [
          "y", // switch to accessible account (CF_ACCOUNT)
          "y", // confirm deploy
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(fake.workers.size).toBe(3);
  });

  it("never performs mutating remedies (like registering workers.dev) under --dry-run", async () => {
    const fake = new FakeCloudflare();
    fake.subdomain = null;
    fake.workersPaid = false;
    const opened: string[] = [];

    const res = await cf(fake, ["init", "--dry-run", "--label", "dry"], {
      env: {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        HAPSU_DATA_TOKEN: DATA_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      },
      interactive: true,
      openedUrls: opened,
    });
    expect(res.code).toBe(1);
    expect(fake.subdomain).toBeNull();
    expect(opened).toEqual([]);
    expect(res.prompts).toEqual([]);
  });

  it("defaults browser-open confirm to false on SSH sessions", async () => {
    const fake = new FakeCloudflare();
    const opened: string[] = [];
    const res = await cf(
      fake,
      [
        "init",
        "--single-token",
        "--label",
        "ssh",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: { SSH_TTY: "/dev/pts/0", CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT },
        interactive: true,
        openedUrls: opened,
        answers: [
          "", // pressing Enter accepts default (No on SSH!)
          DEPLOY_TOKEN,
          "y", // confirm deploy
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(opened).toEqual([]);
  });

  it("recovers inline from an expired env CLOUDFLARE_API_TOKEN without --account-id (P1-3)", async () => {
    const fake = new FakeCloudflare();
    const expiredEnvToken = "expired-env-token-0123456789000";
    const res = await cf(
      fake,
      [
        "init",
        "--single-token",
        "--label",
        "exp",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: { CLOUDFLARE_API_TOKEN: expiredEnvToken },
        interactive: true,
        answers: [
          "y", // replace invalid env token interactively
          "n", // do not open browser
          DEPLOY_TOKEN, // paste working deploy token
          "y", // confirm deploy
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain(expiredEnvToken);
    expect(res.stdout).toContain("still holds the old CLOUDFLARE_API_TOKEN");
    expect(fake.workers.size).toBe(3);
  });

  it("Proceed No after an account change uses the account-change wording (F2)", async () => {
    const fake = new FakeCloudflare();
    fake.workersPaid = false;
    const res = await cf(fake, ["init"], {
      env: {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        HAPSU_DATA_TOKEN: DATA_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      },
      interactive: true,
      deps: {
        openBrowser: async (url) => {
          if (url.includes("/workers/plans")) fake.workersPaid = true;
          return true;
        },
      },
      answers: ["browser", "demo", "app", "standard", "n"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts.at(-1)).toContain("Proceed with deployment?");
    expect(res.stderr).not.toContain("Nothing was created");
    expect(res.stderr).toContain(
      "Setup cancelled (account-level changes completed above remain in place; no Hapsu instance resources were created). Run `hapsu init` again",
    );
  });

  it("does not misreport 'Nothing was created' when Ctrl+C happens mid-1B after account mutation (P1-2)", async () => {
    const fake = new FakeCloudflare();
    fake.workersPaid = false;
    fake.r2Enabled = false;
    const res = await cf(fake, ["init"], {
      env: {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        HAPSU_DATA_TOKEN: DATA_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      },
      interactive: true,
      deps: {
        openBrowser: async (url) => {
          if (url.includes("/workers/plans")) fake.workersPaid = true;
          return true;
        },
      },
      answers: [
        "browser", // upgrades Workers Paid -> sets mutatedAccount immediately via callback!
        CANCEL_ANSWER, // Ctrl+C at R2 prompt
      ],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).not.toContain("Nothing was created");
    expect(res.stderr).toContain("account-level changes completed above remain in place");
  });
});

describe("Account prerequisites are not token faults (R2 10042, Containers 401/1000 Workers Paid)", () => {
  type Prereq = "paid" | "r2" | "both";
  const cases: readonly Prereq[] = ["paid", "r2", "both"];

  function freshAccount(prereq: Prereq): {
    fake: FakeCloudflare;
    opened: string[];
    deps: Partial<CfDeps>;
  } {
    const fake = new FakeCloudflare();
    fake.paidGatesContainers = true;
    if (prereq !== "r2") fake.workersPaid = false;
    if (prereq !== "paid") fake.r2Enabled = false;
    const opened: string[] = [];
    const deps: Partial<CfDeps> = {
      openBrowser: async (url) => {
        opened.push(url);
        if (url.includes("/workers/plans")) fake.workersPaid = true;
        if (url.includes("/r2/overview")) fake.r2Enabled = true;
        return true;
      },
    };
    return { fake, opened, deps };
  }

  /** Phase 1B answers: Workers Paid is resolved first, then R2. */
  function prereqAnswers(prereq: Prereq): string[] {
    return [...(prereq !== "r2" ? ["browser"] : []), ...(prereq !== "paid" ? ["browser"] : [])];
  }

  function expectAccountSteps(
    res: { code: number; stdout: string; stderr: string; prompts: string[] },
    fake: FakeCloudflare,
    opened: string[],
    prereq: Prereq,
  ) {
    const out = res.stdout + res.stderr;
    expect(res.code).toBe(0);
    expect(fake.workers.size).toBe(3);
    const prompts = res.prompts.join("\n");
    expect(prompts).not.toContain("Try pasting a different deploy token?");
    expect(prompts).not.toContain("How would you like to fix the deploy token?");
    expect(out).not.toContain("Deploy token check failed");
    expect(out).not.toContain("grant Account > Containers > Edit");
    if (prereq !== "r2") {
      expect(opened).toContain(`https://dash.cloudflare.com/${CF_ACCOUNT}/workers/plans`);
      expect(out).toContain("Workers Paid plan detected");
      expect(out).toContain("upgrade to Cloudflare Workers Paid");
    }
    if (prereq !== "paid") {
      expect(opened).toContain(`https://dash.cloudflare.com/${CF_ACCOUNT}/r2/overview`);
      expect(out).toContain("R2 Object Storage enabled");
    }
  }

  for (const prereq of cases) {
    it(`interactive paste: ${prereq} — keeps the pasted token and walks the account steps`, async () => {
      const { fake, opened, deps } = freshAccount(prereq);
      const res = await cf(fake, ["init"], {
        env: {},
        interactive: true,
        openedUrls: opened,
        deps,
        answers: [
          "y", // open deploy token URL
          DEPLOY_TOKEN, // paste deploy token once
          ...prereqAnswers(prereq),
          "create",
          "y", // open R2 API tokens URL
          DATA_TOKEN,
          "reuse",
          "fresh", // label
          "prod", // project
          "standard", // quota
          "y", // confirm deployment
          CANCEL_ANSWER, // an unexpected extra prompt fails instead of submitting Enter
        ],
      });
      expectAccountSteps(res, fake, opened, prereq);
    });

    it(`environment token: ${prereq} — walks the account steps instead of the token fix`, async () => {
      const { fake, opened, deps } = freshAccount(prereq);
      const res = await cf(
        fake,
        [
          "init",
          "--label",
          "envtok",
          "--project",
          "p",
          "--quota-daily",
          "10GB",
          "--quota-hourly",
          "2GB",
        ],
        {
          env: {
            CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
            HAPSU_DATA_TOKEN: DATA_TOKEN,
            CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
          },
          interactive: true,
          openedUrls: opened,
          deps,
          answers: [...prereqAnswers(prereq), "y", CANCEL_ANSWER],
        },
      );
      expectAccountSteps(res, fake, opened, prereq);
    });
  }

  it("interactive paste: a real missing permission on a Free account still asks for another token", async () => {
    const { fake, opened, deps } = freshAccount("paid");
    fake.deny.add("/pipelines/");
    const res = await cf(fake, ["init"], {
      env: {},
      interactive: true,
      openedUrls: opened,
      deps,
      answers: ["y", DEPLOY_TOKEN, "n", CANCEL_ANSWER],
    });
    const out = res.stdout + res.stderr;
    expect(res.code).not.toBe(0);
    expect(out).toContain("Deploy token check failed");
    expect(res.prompts.join("\n")).toContain("Try pasting a different deploy token?");
    expect(out).toContain("grant Account > Pipelines > Edit");
    // The Containers line names the plan, not a permission.
    expect(out).not.toContain("grant Account > Containers > Edit");
    expect(out).toContain("upgrade to Cloudflare Workers Paid");
  });

  it("environment token: a real missing permission on a Free account still offers the token fix", async () => {
    const { fake, opened, deps } = freshAccount("paid");
    fake.deny.add("/pipelines/");
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "envtok",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: {
          CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
          HAPSU_DATA_TOKEN: DATA_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
        },
        interactive: true,
        openedUrls: opened,
        deps,
        answers: ["stop", CANCEL_ANSWER],
      },
    );
    const out = res.stdout + res.stderr;
    expect(res.code).not.toBe(0);
    expect(res.prompts.join("\n")).toContain("How would you like to fix the deploy token?");
    expect(out).toContain("Pipelines");
    expect(out).not.toContain("grant Account > Containers > Edit");
    expect(out).not.toMatch(/missing[^\n]*Containers/);
  });
  const ENV_INIT = [
    "init",
    "--label",
    "envtok",
    "--project",
    "p",
    "--quota-daily",
    "10GB",
    "--quota-hourly",
    "2GB",
  ];
  const ENV_TOKENS = {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
  };
  const PAID_MENU = "Workers Paid ($5/mo) was not detected on this account";

  for (const path of ["interactive paste", "environment token"] as const) {
    it(`${path}: "I already have Workers Paid" re-checks and brings the Paid menu back while Containers still needs Paid`, async () => {
      const { fake, opened, deps } = freshAccount("paid");
      const res = await cf(fake, path === "environment token" ? ENV_INIT : ["init"], {
        env: path === "environment token" ? ENV_TOKENS : {},
        interactive: true,
        openedUrls: opened,
        deps,
        answers: [
          ...(path === "interactive paste" ? ["y", DEPLOY_TOKEN] : []),
          "continue", // I already have Workers Paid — but Containers still says otherwise
          "stop",
          CANCEL_ANSWER,
        ],
      });
      const paidMenus = res.prompts.filter((q) => q.includes(PAID_MENU));
      expect(paidMenus).toHaveLength(2);
      expect(res.stdout + res.stderr).toContain("Re-checking account prerequisites");
      expect(res.prompts.join("\n")).not.toContain("Retry preflight checks?");
      expect(res.code).not.toBe(0);
      expect(fake.workers.size).toBe(0);
    });
  }

  it("environment token: Paid polling stops when Containers turns into a real permission denial", async () => {
    const { fake, opened } = freshAccount("paid");
    const res = await cf(fake, ENV_INIT, {
      env: ENV_TOKENS,
      interactive: true,
      openedUrls: opened,
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          // The upgrade lands, but the token turns out to lack Containers access.
          if (url.includes("/workers/plans")) {
            fake.workersPaid = true;
            fake.deny.add("/containers/");
          }
          return true;
        },
      },
      answers: ["browser", "stop", CANCEL_ANSWER],
    });
    const out = res.stdout + res.stderr;
    expect(out).toContain("Containers now reports a token problem");
    expect(out).not.toContain("Workers Paid plan detected");
    expect(res.prompts.join("\n")).toContain("How would you like to fix the deploy token?");
    expect(res.code).not.toBe(0);
  });
});

describe("Workers Paid and R2 browser steps: the link once, and what the wait checks (rc.8 owner run)", () => {
  const PLANS = "https://dash.cloudflare.com/?to=/:account/workers/plans";
  const R2 = "https://dash.cloudflare.com/?to=/:account/r2/overview";
  const HINT =
    "Cloudflare can take a minute or more after you click · checking every 4s · Enter: check now · m: menu · Ctrl+C: stop";

  /** Runs init on a new account; records each wait's message and hint line. */
  async function freshInit(gate: "containers" | "subscription") {
    const fake = new FakeCloudflare();
    fake.paidGatesContainers = gate === "containers";
    fake.workersPaid = false;
    fake.r2Enabled = false;
    const waits: { message: string; hintLine?: string }[] = [];
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "envtok",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: {
          CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
          HAPSU_DATA_TOKEN: DATA_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
        },
        interactive: true,
        deps: {
          openBrowser: async (url) => {
            if (url.includes("/workers/plans")) fake.workersPaid = true;
            if (url.includes("/r2/overview")) fake.r2Enabled = true;
            return true;
          },
          ui: (io, opts) => {
            const inner = createPromptUi(io, opts);
            return {
              ...inner,
              waitForCondition: (o) => {
                waits.push({
                  message: o.message,
                  ...(o.hintLine !== undefined ? { hintLine: o.hintLine } : {}),
                });
                return inner.waitForCondition(o);
              },
            };
          },
        },
        answers: ["browser", "browser", "y", CANCEL_ANSWER],
      },
    );
    return { res, waits, lines: (res.stdout + res.stderr).split("\n").map((l) => l.trim()) };
  }

  it("prints the Workers Plans URL and the R2 Overview URL once each, then opens the link above", async () => {
    const { res, lines } = await freshInit("containers");
    expect(res.code, res.stderr).toBe(0);
    expect(lines.filter((l) => l === PLANS)).toHaveLength(1);
    expect(lines.filter((l) => l === R2)).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("Opened the link above in your browser"))).toHaveLength(
      2,
    );
    expect(lines.join("\n")).not.toContain("Opened in your browser");
  });

  it("names Containers as the Paid gate when Containers needs Paid; R2 keeps its message; both carry the hint", async () => {
    const { res, waits } = await freshInit("containers");
    expect(res.code, res.stderr).toBe(0);
    expect(waits).toEqual([
      { message: "Waiting for Cloudflare Containers to accept Workers Paid...", hintLine: HINT },
      { message: "Waiting for R2 Object Storage activation...", hintLine: HINT },
    ]);
  });

  it("keeps the subscription message when only the subscription advisory is open", async () => {
    const { res, waits } = await freshInit("subscription");
    expect(res.code, res.stderr).toBe(0);
    expect(waits).toEqual([
      { message: "Waiting for Workers Paid subscription...", hintLine: HINT },
      { message: "Waiting for R2 Object Storage activation...", hintLine: HINT },
    ]);
  });
});

describe("wranglerVersion", () => {
  it.each([
    ["4.169.0\n", "4.169.0"],
    [
      "npm warn deprecated node-domexception@1.0.0: Use your platform's native DOMException instead\n4.169.0\n",
      "4.169.0",
    ],
    [
      "4.169.0\nnpm warn deprecated node-domexception@1.0.0: Use your platform's native DOMException instead\n",
      "4.169.0",
    ],
    [
      "npm warn exec The following package was not found and will be installed: wrangler@4.169.0\n \u26c5\ufe0f wrangler 4.169.0\n",
      "4.169.0",
    ],
    ["npm warn deprecated old-tool@1.0.0: please use wrangler 3.0.0\n4.169.0\n", "4.169.0"],
    ["v4.0.0-rc.1\r\n", "4.0.0-rc.1"],
    [
      "npm warn deprecated node-domexception@1.0.0: Use your platform's native DOMException instead\n",
      undefined,
    ],
    ["", undefined],
  ])("reads the version from %j", (output, version) => {
    expect(wranglerVersion(output)).toBe(version);
  });
});
