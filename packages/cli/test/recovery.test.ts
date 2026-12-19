import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames } from "../src/cf/naming.ts";
import { CANCEL_ANSWER } from "../src/cf/ui.ts";
import type { CfDeps } from "../src/io.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, fakeIo, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-r3abc123";
const N = instanceNames(NAME);

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
    ...extra,
  };
}

function deps(fake: FakeCloudflare, extra: Partial<CfDeps> = {}): CfDeps {
  let counter = 0;
  return {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
    ...extra,
  };
}

function cf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions & { deps?: Partial<CfDeps> } = {},
) {
  return run(argv, {
    env: env(),
    fetch: fake.fetch,
    ...options,
    cf: deps(fake, options.deps),
  });
}

describe("Stage 3: mid-deploy recovery & InitSession token propagation", () => {
  it("hot-swaps deploy token mid-deploy on 403, updates Wrangler & API, and prints stale-env note without leaking tokens", async () => {
    const fake = new FakeCloudflare();
    const NEW_DEPLOY = "new-deploy-token-9876543210";
    fake.tokens.add(NEW_DEPLOY);

    const wranglerTokens: { token: string; args: readonly string[] }[] = [];
    let swapObserved = false;
    const postSwapApiTokens: string[] = [];

    const res = await run(["init", "--name", NAME], {
      env: env(),
      interactive: true,
      fetch: async (input, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (bearer === NEW_DEPLOY) swapObserved = true;
        if (swapObserved && bearer) postSwapApiTokens.push(bearer);
        return fake.fetch(input, init);
      },
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        // stream_events fails with 403 -> recovery menu:
        // 1: Open Cloudflare Dashboard
        // 2: Paste a replacement deploy token
        "2",
        NEW_DEPLOY, // paste replacement deploy token
      ],
      cf: deps(fake, {
        wrangler: (_cmd, creds) => {
          const inner = fake.wrangler();
          return {
            display: inner.display,
            run: async (args, opts) => {
              wranglerTokens.push({ token: creds.token, args });
              // Fail stream_events when called with the old deploy token.
              if (
                creds.token === DEPLOY_TOKEN &&
                args.includes("streams") &&
                args.includes(N.stream.events)
              ) {
                return { code: 1, output: "HTTP 403 Authentication error [code: 10000]" };
              }
              return inner.run(args, opts);
            },
          };
        },
      }),
    });

    expect(res.code).toBe(0);
    // Stream, sinks, pipelines, and all three Workers completed in one session.
    expect(fake.streams.has(N.stream.events)).toBe(true);
    expect(fake.workers.has(N.worker.ingest)).toBe(true);
    expect(fake.workers.has(N.worker.mcp)).toBe(true);
    expect(fake.workers.has(N.worker.jobs)).toBe(true);

    // Every Wrangler call after the swap (including deploy_ingest/mcp/jobs) used NEW_DEPLOY.
    const postSwapWrangler = wranglerTokens.filter((w) => w.args[0] === "deploy");
    expect(postSwapWrangler).toHaveLength(3);
    expect(postSwapWrangler.every((w) => w.token === NEW_DEPLOY)).toBe(true);

    // No API call after the swap carried the old DEPLOY_TOKEN.
    expect(postSwapApiTokens.length).toBeGreaterThan(0);
    expect(postSwapApiTokens).not.toContain(DEPLOY_TOKEN);

    // Stale env reminder mentions CLOUDFLARE_API_TOKEN.
    expect(res.stdout).toContain(
      "Note: your shell environment still holds the old CLOUDFLARE_API_TOKEN",
    );

    // Neither old nor new deploy token leaked into stdout or stderr.
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).not.toContain(DEPLOY_TOKEN);
    expect(combined).not.toContain(NEW_DEPLOY);
    expect(combined).not.toContain(DATA_TOKEN);
    expect(combined).not.toContain(SQL_TOKEN);
  });

  it("P1-4: prints stale-env reminder on stop/failure path when an env token was swapped earlier", async () => {
    const fake = new FakeCloudflare();
    const NEW_DEPLOY = "new-deploy-token-for-stop-123";
    fake.tokens.add(NEW_DEPLOY);

    const res = await run(["init", "--name", NAME], {
      env: env(),
      interactive: true,
      fetch: fake.fetch,
      answers: [
        "default",
        "",
        "y",
        // stream_events 403 -> swap deploy token
        "2",
        NEW_DEPLOY,
        // deploy_ingest unclassified -> Stop & keep ("2")
        "2",
      ],
      cf: deps(fake, {
        wrangler: (_cmd, creds) => {
          const inner = fake.wrangler();
          return {
            display: inner.display,
            run: async (args, opts) => {
              if (
                creds.token === DEPLOY_TOKEN &&
                args.includes("streams") &&
                args.includes(N.stream.events)
              ) {
                return { code: 1, output: "HTTP 403 Authentication error" };
              }
              if (args[0] === "deploy") return { code: 1, output: "unexpected build failure" };
              return inner.run(args, opts);
            },
          };
        },
      }),
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "Note: your shell environment still holds the old CLOUDFLARE_API_TOKEN",
    );
  });

  it("recovers from mid-deploy Workers Paid / Containers failure via browser remediation and skips already-created steps", async () => {
    const fake = new FakeCloudflare();
    const opened: string[] = [];
    let failedOnce = false;
    fake.failWrangler = (args) => {
      if (!failedOnce && args[0] === "deploy" && args.some((a) => a.includes("jobs"))) {
        failedOnce = true;
        fake.workersPaid = false;
        return "Workers Paid plan is required to deploy Containers";
      }
      return undefined;
    };

    let pollChecks = 0;
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/subscriptions") && !fake.workersPaid) {
          pollChecks++;
          if (pollChecks >= 2) fake.workersPaid = true;
        }
        return fake.fetch(input, init);
      },
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        "1", // Open Workers Paid plan page & auto-detect activation
      ],
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          return true;
        },
      },
    });

    expect(res.code).toBe(0);
    expect(opened).toEqual([`https://dash.cloudflare.com/${CF_ACCOUNT}/workers/plans`]);
    expect(fake.workers.has(N.worker.jobs)).toBe(true);
    // Bucket was created once, not duplicated on retry.
    const bucketCreates = fake.calls.filter(
      (c) => c.args[0] === "r2" && c.args[1] === "bucket" && c.args[2] === "create",
    );
    expect(bucketCreates).toHaveLength(1);
  });

  it("P1-1: pressing 'm' during R2 activation wait reopens the recovery menu instead of ending init", async () => {
    const fake = new FakeCloudflare();
    let failedOnce = false;
    let openedOnce = false;
    let sawWaitProbe = false;
    fake.failWrangler = (args) => {
      if (!failedOnce && args[0] === "r2" && args[1] === "bucket" && args[2] === "create") {
        failedOnce = true;
        fake.r2Enabled = false;
        return "Please enable R2 through the Cloudflare Dashboard [code: 10042]";
      }
      return undefined;
    };

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      fetch: async (input, init) => {
        const resFetch = await fake.fetch(input, init);
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (openedOnce && !sawWaitProbe && u.includes("/r2/buckets")) {
          // Tick 0 returned 403 -> now simulate user finishing R2 activation before choosing Retry from 'm' menu.
          sawWaitProbe = true;
          fake.r2Enabled = true;
        }
        return resFetch;
      },
      answers: [
        "default",
        "",
        "y",
        "1", // Open R2 dashboard & auto-detect
        "m", // Press 'm' during wait -> MUST reopen the recovery menu!
        "2", // Pick "Retry this step now" from the reopened menu
      ],
      deps: {
        openBrowser: async () => {
          openedOnce = true;
          return true;
        },
      },
    });

    // If 'm' reopened the menu and user chose Retry, bucket creation runs and init completes!
    expect(res.code).toBe(0);
    const menuPrompts = res.prompts.filter((p) => p.includes("How would you like to proceed?"));
    expect(menuPrompts).toHaveLength(2);
    expect(fake.buckets.has(N.bucket)).toBe(true);
  });

  it("P0-2 Option A: allows HAPSU_DATA_TOKEN swap when compaction fails before any token-bearing step succeeded", async () => {
    const fake = new FakeCloudflare();
    const NEW_DATA = "new-data-token-value-987654321";
    fake.tokens.add(NEW_DATA);

    fake.failWrangler = (args) => {
      if (args[0] === "basin" && args[2] === "compaction" && args.includes(DATA_TOKEN)) {
        return "Invalid catalog token for R2 Data Catalog";
      }
      return undefined;
    };

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        // compaction failed with data_token_rejected -> Option A allows swap:
        // 1: Open Cloudflare Dashboard to fix this
        // 2: Paste a replacement HAPSU_DATA_TOKEN & retry this step
        "2",
        NEW_DATA,
      ],
    });

    expect(res.code).toBe(0);
    expect(fake.catalogs.get(N.bucket)?.compaction).toBe("enabled");
    // Cleanup Worker received the NEW_DATA token, never the rejected DATA_TOKEN.
    expect(fake.workers.get(N.worker.jobs)?.secrets.HAPSU_CATALOG_TOKEN).toBe(NEW_DATA);
    expect(res.stdout).toContain(
      "Note: your shell environment still holds the old HAPSU_DATA_TOKEN",
    );
    expect(`${res.stdout}\n${res.stderr}`).not.toContain(NEW_DATA);
  });

  it("P1-3: swapping out of --single-token into dedicated HAPSU_DATA_TOKEN says so at the swap", async () => {
    const fake = new FakeCloudflare();
    const NEW_DATA = "dedicated-data-token-123456789";
    fake.tokens.add(NEW_DATA);

    fake.failWrangler = (args) => {
      if (args[0] === "basin" && args[2] === "compaction" && args.includes(DEPLOY_TOKEN)) {
        return "Invalid catalog token for R2 Data Catalog";
      }
      return undefined;
    };

    const res = await run(["init", "--name", NAME, "--single-token"], {
      env: {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      },
      interactive: true,
      fetch: fake.fetch,
      answers: [
        "default",
        "",
        "y",
        "2", // Paste replacement HAPSU_DATA_TOKEN
        NEW_DATA,
      ],
      cf: deps(fake),
    });

    expect(res.code).toBe(0);
    // The end screen no longer warns about --single-token once the run swapped it out, and it
    // repeats no non-interactive command (the plan box showed one before the confirmation).
    expect(res.stdout).not.toContain("--single-token");
    expect(res.stdout).not.toContain("Run non-interactively");
    // At the swap it says the run's mode changed and what later or CI runs need.
    expect(res.stderr).toContain(
      "Separate tokens are now in use: for later or CI runs, omit --single-token and set HAPSU_DATA_TOKEN.",
    );
    expect(fake.workers.get(N.worker.jobs)?.secrets.HAPSU_CATALOG_TOKEN).toBe(NEW_DATA);
  });

  it("P0-2 Option A: blocks HAPSU_DATA_TOKEN swap once compaction/sink_events already succeeded (fresh and on resume)", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) => {
      if (args.includes("sinks") && args.includes(N.sink.identity_edges)) {
        return "Invalid catalog token while creating sink";
      }
      return undefined;
    };

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        // Swap is blocked! Menu options: 1=browser, 2=retry, 3=stop, 4=teardown
        "3",
      ],
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("already stored the previous HAPSU_DATA_TOKEN");
    expect(res.stderr).not.toContain("Paste a replacement HAPSU_DATA_TOKEN");
    expect(fake.sinks.has(N.sink.events)).toBe(true);

    // Resume on the SAME partial instance (which already has compaction + sink_events): swap MUST STILL be blocked!
    const resume = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", "3"],
    });
    expect(resume.code).toBe(1);
    expect(resume.stderr).toContain("already stored the previous HAPSU_DATA_TOKEN");
    expect(resume.stderr).not.toContain("Paste a replacement HAPSU_DATA_TOKEN");
  });

  it("P0-2 Option A: blocks deploy-token swap in --single-token mode after sink_events already succeeded", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) => {
      if (args.includes("sinks") && args.includes(N.sink.identity_edges)) {
        return "HTTP 403 Authentication error [code: 10000]";
      }
      return undefined;
    };

    const res = await run(["init", "--name", NAME, "--single-token"], {
      env: {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      },
      interactive: true,
      fetch: fake.fetch,
      answers: ["default", "", "y", "3"], // stop
      cf: deps(fake),
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "Earlier steps already stored the deploy token (--single-token mode)",
    );
    expect(res.stderr).not.toContain("Paste a replacement deploy token");
  });

  it("P0-4: emits credentials once BEFORE verify recovery menu, does not duplicate on retry, and never leaks MCP token on stderr", async () => {
    const fake = new FakeCloudflare();
    let healthAttempts = 0;
    let stdoutBeforeRecoveryPrompt = "";

    const { io, out, err, prompts } = fakeIo({
      env: env(),
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        "1", // retry verify step
      ],
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.endsWith("/healthz")) {
          healthAttempts++;
          if (healthAttempts === 1) {
            return new Response("warming up", { status: 503 });
          }
        }
        return fake.fetch(input, init);
      },
      cf: deps(fake),
    });

    const origPrompt = io.prompt.bind(io);
    io.prompt = async (q: string) => {
      if (q.includes("How would you like to proceed?")) {
        stdoutBeforeRecoveryPrompt = out.join("");
      }
      return origPrompt(q);
    };

    const { main } = await import("../src/main.ts");
    const code = await main(["init", "--name", NAME, "--verify-timeout", "0"], io);
    const stdout = out.join("");
    const stderr = err.join("");

    expect(code).toBe(0);
    // Credentials were emitted BEFORE the recovery menu ever asked the user!
    // The write key first, then the one secret under its own heading.
    expect(stdoutBeforeRecoveryPrompt).toContain(
      "Deployment completed; verification failed.\n  Write key   hk_",
    );
    expect(stdoutBeforeRecoveryPrompt).toMatch(
      /\(project: [^\n]*hapsu keys list[^\n]*\)\nSave this secret now:\n {2}MCP token {3}\S+\n/,
    );
    const mcpMatch = stdoutBeforeRecoveryPrompt.match(/MCP token\s+(\S+)/);
    expect(mcpMatch?.[1]).toBeTruthy();
    const mcpToken = mcpMatch?.[1] as string;

    expect(prompts.some((p) => p.includes("How would you like to proceed?"))).toBe(true);

    // The final summary shows the write key again with the URLs (it is not a secret), says the
    // MCP token was already printed, and does not print the token again.
    const writeKeyBannerMatches = stdout.match(/Write key\s+hk_/g) ?? [];
    expect(writeKeyBannerMatches).toHaveLength(2);
    expect(stdout.split(mcpToken)).toHaveLength(2);
    expect(stdout).toContain("The MCP token was already printed above");
    expect(stderr).not.toContain("hk_");
    expect(stderr).not.toContain(mcpToken);
  });

  it("P0-1 & P0-5: guided + --teardown-on-failure NEVER tears down on Ctrl+C or Enter-on-default; teardown requires exact name", async () => {
    // 1. Ctrl+C in recovery menu with --teardown-on-failure MUST keep all resources!
    const fakeCtrlC = new FakeCloudflare();
    fakeCtrlC.failWrangler = (args) => (args[0] === "deploy" ? "unexpected crash" : undefined);
    const resCtrlC = await cf(fakeCtrlC, ["init", "--name", NAME, "--teardown-on-failure"], {
      interactive: true,
      answers: ["default", "", "y", CANCEL_ANSWER],
    });
    expect(resCtrlC.code).toBe(1);
    expect(fakeCtrlC.buckets.has(N.bucket)).toBe(true);

    // 2. Enter on default Stop (unclassified) with --teardown-on-failure MUST keep all resources!
    const fakeEnter = new FakeCloudflare();
    fakeEnter.failWrangler = (args) => (args[0] === "deploy" ? "unexpected crash" : undefined);
    const resEnter = await cf(fakeEnter, ["init", "--name", NAME, "--teardown-on-failure"], {
      interactive: true,
      answers: ["default", "", "y", ""],
    });
    expect(resEnter.code).toBe(1);
    expect(fakeEnter.buckets.has(N.bucket)).toBe(true);

    // 3. Typing a wrong name at teardown confirmation keeps resources.
    const fakeWrongName = new FakeCloudflare();
    fakeWrongName.failWrangler = (args) => (args[0] === "deploy" ? "unexpected crash" : undefined);
    const resWrong = await cf(fakeWrongName, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", "3", "wrong-instance-name"],
    });
    expect(resWrong.code).toBe(1);
    expect(resWrong.prompts.at(-1)).toContain(`Tear down ${NAME} now?`);
    expect(fakeWrongName.buckets.has(N.bucket)).toBe(true);

    // 4. Typing exact NAME after a mid-deploy deploy-token swap tears down using NEW_DEPLOY!
    const fakeTeardown = new FakeCloudflare();
    const NEW_DEPLOY = "swapped-deploy-for-teardown-123";
    fakeTeardown.tokens.add(NEW_DEPLOY);
    const deleteAuthTokens: string[] = [];
    const resTeardown = await run(["init", "--name", NAME], {
      env: env(),
      interactive: true,
      fetch: async (input, init) => {
        if ((init?.method ?? "GET").toUpperCase() === "DELETE") {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          deleteAuthTokens.push(auth.replace(/^Bearer /, ""));
        }
        return fakeTeardown.fetch(input, init);
      },
      answers: [
        "default",
        "",
        "y",
        // stream_events fails 403 -> swap deploy token to NEW_DEPLOY
        "2",
        NEW_DEPLOY,
        // deploy_ingest fails unclassified -> choose teardown ("3") and confirm exact NAME
        "3",
        NAME,
      ],
      cf: deps(fakeTeardown, {
        wrangler: (_cmd, creds) => {
          const inner = fakeTeardown.wrangler();
          return {
            display: inner.display,
            run: async (args, opts) => {
              if (
                creds.token === DEPLOY_TOKEN &&
                args.includes("streams") &&
                args.includes(N.stream.events)
              ) {
                return { code: 1, output: "HTTP 403 Authentication error" };
              }
              if (args[0] === "deploy") {
                fakeTeardown.tokens.delete(DEPLOY_TOKEN);
                return { code: 1, output: "unexpected crash" };
              }
              return inner.run(args, opts);
            },
          };
        },
      }),
    });

    expect(resTeardown.code).toBe(1);
    expect(fakeTeardown.inventory().filter((r) => r.includes("abc123"))).toEqual([]);
    const bearerDeletes = deleteAuthTokens.filter((t) => t !== DATA_TOKEN && !t.startsWith("AWS4"));
    expect(bearerDeletes.length).toBeGreaterThan(0);
    expect(bearerDeletes).not.toContain(DEPLOY_TOKEN);
    expect(bearerDeletes.every((t) => t === NEW_DEPLOY)).toBe(true);
  });

  it("P1-2 & P1-12: defaults to Retry on failures 1-2 of a classified error, flips to Stop on 3rd strike, and unclassified defaults to Stop immediately", async () => {
    // 1. Classified failure (`docker_not_running`):
    // Menu options: 1=wait_docker, 2=retry, 3=stop, 4=teardown
    // Failures 1 & 2 default to [1]; Failure 3 flips default to [3] (Stop)!
    const fake3 = new FakeCloudflare();
    fake3.failWrangler = (args) =>
      args[0] === "deploy"
        ? "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
        : undefined;

    const res3 = await cf(fake3, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default",
        "",
        "y",
        "2", // Failure #1: choose Retry (default was [1])
        "2", // Failure #2: choose Retry (default was [1])
        "", // Failure #3: press Enter -> picks default [3] (Stop & keep)!
      ],
    });

    expect(res3.code).toBe(1);
    const recoveryPrompts = res3.prompts.filter((p) =>
      p.includes("How would you like to proceed?"),
    );
    expect(recoveryPrompts).toHaveLength(3);
    expect(recoveryPrompts[0]).toContain("[1]");
    expect(recoveryPrompts[1]).toContain("[1]");
    expect(recoveryPrompts[2]).toContain("[3]");
    expect(fake3.buckets.has(N.bucket)).toBe(true);

    // 2. Unclassified failure defaults to Stop ([2]) on the VERY FIRST failure.
    const fakeUnclassified = new FakeCloudflare();
    fakeUnclassified.failWrangler = (args) =>
      args[0] === "deploy" ? "totally opaque build crash" : undefined;
    const resUnclass = await cf(fakeUnclassified, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", ""], // Enter immediately picks Stop ([2])
    });
    expect(resUnclass.code).toBe(1);
    const unclassPrompts = resUnclass.prompts.filter((p) =>
      p.includes("How would you like to proceed?"),
    );
    expect(unclassPrompts).toHaveLength(1);
    expect(unclassPrompts[0]).toContain("[2]");
    expect(fakeUnclassified.buckets.has(N.bucket)).toBe(true);

    // 3. Ctrl+C inside recovery menu stops and keeps resources.
    const fakeCancel = new FakeCloudflare();
    fakeCancel.failWrangler = (args) =>
      args[0] === "deploy" ? "Cannot connect to the Docker daemon" : undefined;
    const resCancel = await cf(fakeCancel, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", CANCEL_ANSWER],
    });
    expect(resCancel.code).toBe(1);
    expect(fakeCancel.buckets.has(N.bucket)).toBe(true);
  });

  it("emits structured remediation JSON with :account URL (or /profile for user tokens), substituted instance name, and zero raw accountId", async () => {
    // 1. Preflight failure (R2 not enabled)
    const fakePre = new FakeCloudflare();
    fakePre.r2Enabled = false;
    const preRes = await cf(fakePre, ["init", "--name", NAME, "--json"]);
    expect(preRes.code).toBe(1);
    const preJson = JSON.parse(preRes.stdout) as {
      ok: boolean;
      stage: string;
      remediation?: { code: string; title: string; fix: string; url?: string };
    };
    expect(preJson.ok).toBe(false);
    expect(preJson.stage).toBe("preflight");
    expect(preJson.remediation?.code).toBe("r2_not_enabled");
    expect(preJson.remediation?.url).toContain("/:account/");
    expect(`${preRes.stdout}\n${preRes.stderr}`).not.toContain(CF_ACCOUNT);

    // 2. Mid-deploy step failure (403 on stream_events) with user-owned deploy token
    const fakeStep = new FakeCloudflare();
    fakeStep.userOwnedTokens.add(DEPLOY_TOKEN);
    fakeStep.failWrangler = (args) =>
      args.includes(N.stream.events) ? "HTTP 403 Authentication error [code: 10000]" : undefined;
    const stepRes = await cf(fakeStep, ["init", "--name", NAME, "--json"]);
    expect(stepRes.code).toBe(1);
    const stepJson = JSON.parse(stepRes.stdout) as {
      ok: boolean;
      failed_step: string;
      remediation?: { code: string; title: string; fix: string; url?: string };
    };
    expect(stepJson.ok).toBe(false);
    expect(stepJson.failed_step).toBe("stream_events");
    expect(stepJson.remediation?.code).toBe("deploy_write_perm_denied");
    expect(stepJson.remediation?.fix).toContain(`hapsu init --name ${NAME}`);
    expect(stepJson.remediation?.fix).not.toContain("<instance>");
    expect(`${stepRes.stdout}\n${stepRes.stderr}`).not.toContain(CF_ACCOUNT);
  });
});

describe("Stage 3: post-deploy Custom Domains & Cloudflare Access inline recovery", () => {
  it("recovers from Zone Read 403 in promptCustomDomains via opt-in edit & auto-poll (and Enter skips by default)", async () => {
    // 1. Default Enter skips cleanly without opening browser.
    const fakeSkip = new FakeCloudflare();
    fakeSkip.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fakeSkip.deny.add("/zones");
    const openedSkip: string[] = [];
    const resSkip = await cf(fakeSkip, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", ""], // Enter -> default false -> skip!
      deps: {
        openBrowser: async (url) => {
          openedSkip.push(url);
          return true;
        },
      },
    });
    expect(resSkip.code).toBe(0);
    expect(openedSkip).toEqual([]);
    expect(fakeSkip.domains).toEqual([]);

    // 2. Opt-in edit & auto-poll succeeds cleanly.
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.deny.add("/zones");
    const opened: string[] = [];

    let zonePollCount = 0;
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/zones?") && opened.length > 0 && fake.deny.has("/zones")) {
          zonePollCount++;
          if (zonePollCount >= 2) fake.deny.delete("/zones");
        }
        return fake.fetch(input, init);
      },
      answers: [
        "default",
        "",
        "y",
        "y", // opt-in confirm
        "1", // Open API Tokens to add Zone Read & auto-detect
        "", // Tick 1 of waitForCondition -> check again
        "events.example.com", // ingest domain
        "", // skip mcp domain
        "y", // disable workers.dev
      ],
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          return true;
        },
      },
    });

    expect(res.code).toBe(0);
    expect(opened).toEqual([`https://dash.cloudflare.com/${CF_ACCOUNT}/api-tokens`]);
    expect(fake.domains.map((d) => d.hostname)).toContain("events.example.com");
  });

  it("recovers from Custom Domain DNS 409 conflict (100117) via browser DNS link & retry", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.conflictingHostnames.add("events.example.com");
    const opened: string[] = [];

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default",
        "",
        "y",
        "y", // attach Custom Domains
        "events.example.com",
        "", // skip mcp
        "y", // disable workers.dev
        "1", // Open Cloudflare DNS Records to remove the conflict
        "y", // Ready to retry attaching the Custom Domain?
      ],
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          fake.conflictingHostnames.delete("events.example.com");
          return true;
        },
      },
    });

    expect(res.code).toBe(0);
    expect(opened).toEqual([`https://dash.cloudflare.com/${CF_ACCOUNT}/example.com/dns/records`]);
    expect(fake.domains.map((d) => d.hostname)).toContain("events.example.com");
  });

  it("recovers from Zero Trust disabled via unified dash.cloudflare.com/<account>/one URL & transitions to Access 403 fix when needed", async () => {
    // 1. Direct Zero Trust activation -> Access succeeds.
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = false;
    const opened: string[] = [];

    let accessChecks = 0;
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/access/apps") && opened.length > 0 && !fake.zeroTrustEnabled) {
          accessChecks++;
          if (accessChecks >= 2) fake.zeroTrustEnabled = true;
        }
        return fake.fetch(input, init);
      },
      answers: [
        "default",
        "",
        "y",
        "y", // attach Custom Domains
        "events.example.com",
        "mcp.example.com",
        "y", // disable workers.dev
        "y", // opt-in confirm to enable Zero Trust
        "@acme.com", // allowed emails/domains
      ],
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          return true;
        },
      },
    });

    expect(res.code).toBe(0);
    expect(opened).toEqual([`https://dash.cloudflare.com/${CF_ACCOUNT}/one`]);
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessApps[0]?.domain).toBe("mcp.example.com");

    // 2. P2 #3: Zero Trust gets enabled, but token lacks Access Edit (starts returning 403)
    // -> Zero Trust wait breaks cleanly into the Access 403 permission flow!
    const fake2 = new FakeCloudflare();
    fake2.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake2.zeroTrustEnabled = false;
    const opened2: string[] = [];
    let permGranted = false;

    const res2 = await cf(fake2, ["init", "--name", NAME], {
      interactive: true,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/access/apps") && opened2.length === 1 && !fake2.zeroTrustEnabled) {
          // User enabled Zero Trust, but token now returns 403!
          fake2.zeroTrustEnabled = true;
          return Response.json(
            { success: false, result: null, errors: [{ code: 10000, message: "Forbidden" }] },
            { status: 403 },
          );
        }
        if (u.includes("/access/apps") && opened2.length >= 2 && !permGranted) {
          permGranted = true;
        }
        return fake2.fetch(input, init);
      },
      answers: [
        "default",
        "",
        "y",
        "y",
        "events.example.com",
        "mcp.example.com",
        "y",
        "y", // opt-in to enable Zero Trust -> opens /one -> probe gets 403 -> enters Access 403 menu!
        "1", // Open API Tokens to add Access Edit -> auto-poll succeeds!
        "@acme.com",
      ],
      deps: {
        openBrowser: async (url) => {
          opened2.push(url);
          return true;
        },
      },
    });

    expect(res2.code).toBe(0);
    expect(opened2).toEqual([
      `https://dash.cloudflare.com/${CF_ACCOUNT}/one`,
      `https://dash.cloudflare.com/${CF_ACCOUNT}/api-tokens`,
    ]);
    expect(fake2.accessApps).toHaveLength(1);
  });

  it("recovers from Access Read 403 and Access Write (POST) 403 inline without restarting", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    fake.deny.add("/access/apps");
    const opened: string[] = [];

    let getChecks = 0;
    let postDeniedOnce = true;

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const m = (init?.method ?? "GET").toUpperCase();
        if (
          u.includes("/access/apps") &&
          m === "GET" &&
          opened.length > 0 &&
          fake.deny.has("/access/apps")
        ) {
          getChecks++;
          if (getChecks >= 2) fake.deny.delete("/access/apps");
        }
        if (u.includes("/access/apps") && m === "POST" && postDeniedOnce) {
          postDeniedOnce = false;
          return Response.json(
            {
              success: false,
              result: null,
              errors: [{ code: 10000, message: "Authentication error" }],
            },
            { status: 403 },
          );
        }
        return fake.fetch(input, init);
      },
      answers: [
        "default",
        "",
        "y",
        "y", // attach Custom Domains
        "events.example.com",
        "mcp.example.com",
        "y", // disable workers.dev
        "y", // opt-in confirm to fix Access permissions
        "1", // Open API Tokens to add Access: Apps and Policies Edit
        "", // Tick 1 of waitForCondition -> re-check (clears GET 403)
        "@acme.com", // allowed emails/domains
        "1", // POST /access/apps 403 -> Open API Tokens to grant Access Edit, then retry
        "y", // Ready to retry Cloudflare Access setup?
      ],
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          return true;
        },
      },
    });

    expect(res.code).toBe(0);
    expect(opened).toHaveLength(2);
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessApps[0]?.domain).toBe("mcp.example.com");
  });
});
