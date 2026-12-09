import { fileURLToPath } from "node:url";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { describe, expect, it } from "vitest";
import { ApiError, CloudflareApi } from "../src/cf/api.ts";
import { instanceNames } from "../src/cf/naming.ts";
import { isTransientWranglerError, spawnWrangler } from "../src/cf/wrangler.ts";
import type { CfDeps } from "../src/io.ts";
import {
  AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
  classifyFetchError,
  configureNetworkDefaults,
  describeNetworkError,
  fetchWithRetry,
  hasAutoSelectFamilyOption,
  parseRetryAfterMs,
  withAutoSelectFamilyNodeOptions,
} from "../src/net.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-t1abc123";
const N = instanceNames(NAME);

describe("request deadlines", () => {
  it("aborts an 80ms fetch within a 5ms budget", async () => {
    let completed = false;
    let aborted = false;
    const start = performance.now();
    await expect(
      fetchWithRetry(
        (signal) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              completed = true;
              resolve(new Response("late"));
            }, 80);
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          }),
        { idempotent: true, maxElapsedMs: 5 },
      ),
    ).rejects.toThrow(/timeout/i);
    expect(aborted).toBe(true);
    expect(completed).toBe(false);
    expect(performance.now() - start).toBeLessThan(75);
  });

  it("composes caller cancellation with the deadline", async () => {
    const caller = new AbortController();
    caller.abort(new Error("caller cancelled"));
    let called = false;
    await expect(
      fetchWithRetry(
        async () => {
          called = true;
          return new Response();
        },
        {
          idempotent: true,
          signal: caller.signal,
        },
      ),
    ).rejects.toThrow("caller cancelled");
    expect(called).toBe(false);
  });

  it("keeps the deadline active while consuming the response body", async () => {
    const { response } = await fetchWithRetry(
      async (signal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener("abort", () => controller.error(signal.reason), {
                once: true,
              });
            },
          }),
        ),
      { idempotent: true, maxElapsedMs: 5 },
    );
    await expect(response.text()).rejects.toThrow(/timeout/i);
  });
});

describe("R2 bucket pagination", () => {
  it("follows every result_info.cursor including an empty middle page", async () => {
    const cursors: (string | null)[] = [];
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, async (input) => {
      const cursor = new URL(String(input)).searchParams.get("cursor");
      cursors.push(cursor);
      return Response.json({
        success: true,
        result: { buckets: cursor === "page 2" ? [] : [{ name: cursor ? NAME : "foreign" }] },
        result_info: { cursor: cursor === null ? "page 2" : cursor === "page 2" ? "page 3" : "" },
      });
    });
    expect(await api.listBuckets()).toEqual(["foreign", NAME]);
    expect(cursors).toEqual([null, "page 2", "page 3"]);
  });
});

function happyEyeballsTimeout(): TypeError {
  const v6 = Object.assign(new Error("connect EHOSTUNREACH 2606:4700::6813:c01d:443"), {
    code: "EHOSTUNREACH",
    syscall: "connect",
    address: "2606:4700::6813:c01d",
    port: 443,
  });
  const v4 = Object.assign(new Error("connect ETIMEDOUT 104.19.192.29:443"), {
    code: "ETIMEDOUT",
    syscall: "connect",
    address: "104.19.192.29",
    port: 443,
  });
  const agg = Object.assign(new AggregateError([v6, v4], ""), { code: "ETIMEDOUT" });
  return new TypeError("fetch failed", { cause: agg });
}

function connResetError(): TypeError {
  const cause = Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
    syscall: "read",
  });
  return new TypeError("fetch failed", { cause });
}

function certError(): TypeError {
  const cause = Object.assign(new Error("self-signed certificate"), {
    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
  });
  return new TypeError("fetch failed", { cause });
}

function makeClock(startMs = Date.parse("2026-11-29T10:00:00.000Z")) {
  let current = startMs;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
  };
}

function cfEnv() {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
  };
}

function cfDeps(fake: FakeCloudflare, extra: Partial<CfDeps> = {}): CfDeps {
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

function runCf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions & { deps?: Partial<CfDeps> } = {},
) {
  return run(argv, {
    env: cfEnv(),
    fetch: fake.fetch,
    ...options,
    cf: cfDeps(fake, options.deps),
  });
}

describe("autoSelectFamilyAttemptTimeout startup configuration", () => {
  it("raises the default timeout to 2000ms when the user did not configure it", () => {
    let applied: number | undefined;
    const changed = configureNetworkDefaults({
      env: {},
      execArgv: [],
      getTimeout: () => 250,
      setTimeout: (ms) => {
        applied = ms;
      },
    });
    expect(changed).toBe(true);
    expect(applied).toBe(AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS);
  });

  it("does not overwrite a value explicitly provided in NODE_OPTIONS (even 250ms)", () => {
    for (const nodeOptions of [
      "--network-family-autoselection-attempt-timeout=250",
      "--network-family-autoselection-attempt-timeout=5000",
      "--max-old-space-size=4096 --network-family-autoselection-attempt-timeout 750",
      "--network_family_autoselection_attempt_timeout=300",
      "--no-network-family-autoselection",
    ]) {
      let called = false;
      const changed = configureNetworkDefaults({
        env: { NODE_OPTIONS: nodeOptions },
        execArgv: [],
        getTimeout: () => 250,
        setTimeout: () => {
          called = true;
        },
      });
      expect(changed).toBe(false);
      expect(called).toBe(false);
      expect(hasAutoSelectFamilyOption(nodeOptions)).toBe(true);
    }
  });

  it("does not overwrite a value passed in process.execArgv or a higher existing default", () => {
    let called = false;
    expect(
      configureNetworkDefaults({
        env: {},
        execArgv: ["--network-family-autoselection-attempt-timeout=400"],
        getTimeout: () => 400,
        setTimeout: () => {
          called = true;
        },
      }),
    ).toBe(false);
    expect(
      configureNetworkDefaults({
        env: {},
        execArgv: [],
        getTimeout: () => 3000,
        setTimeout: () => {
          called = true;
        },
      }),
    ).toBe(false);
    expect(called).toBe(false);
  });

  it("still applies 2000ms when NODE_OPTIONS has only unrelated flags", () => {
    let applied: number | undefined;
    const changed = configureNetworkDefaults({
      env: { NODE_OPTIONS: "--max-old-space-size=4096" },
      execArgv: [],
      getTimeout: () => 250,
      setTimeout: (ms) => {
        applied = ms;
      },
    });
    expect(changed).toBe(true);
    expect(applied).toBe(2000);
  });

  it("builds child NODE_OPTIONS without clobbering existing or user-set flags", () => {
    expect(withAutoSelectFamilyNodeOptions(undefined)).toBe(
      "--network-family-autoselection-attempt-timeout=2000",
    );
    expect(withAutoSelectFamilyNodeOptions("--max-old-space-size=4096")).toBe(
      "--max-old-space-size=4096 --network-family-autoselection-attempt-timeout=2000",
    );
    expect(
      withAutoSelectFamilyNodeOptions("--network-family-autoselection-attempt-timeout=500"),
    ).toBe("--network-family-autoselection-attempt-timeout=500");
    expect(withAutoSelectFamilyNodeOptions("--no-network-family-autoselection")).toBe(
      "--no-network-family-autoselection",
    );
  });

  it("spawnWrangler passes the timeout via NODE_OPTIONS to the child Node process", async () => {
    const script =
      'import("node:net").then(n => console.log(JSON.stringify({ t: n.getDefaultAutoSelectFamilyAttemptTimeout(), opt: process.env.NODE_OPTIONS })))';
    const runner = spawnWrangler(
      [process.execPath],
      { token: DEPLOY_TOKEN, accountId: CF_ACCOUNT },
      { PATH: process.env.PATH, NODE_OPTIONS: "--max-old-space-size=4096" },
    );
    const res = await runner.run(["-e", script]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.output.trim())).toEqual({
      t: 2000,
      opt: "--max-old-space-size=4096 --network-family-autoselection-attempt-timeout=2000",
    });

    const userRunner = spawnWrangler(
      [process.execPath],
      { token: DEPLOY_TOKEN, accountId: CF_ACCOUNT },
      {
        PATH: process.env.PATH,
        NODE_OPTIONS: "--network-family-autoselection-attempt-timeout=777",
      },
    );
    const userRes = await userRunner.run(["-e", script]);
    expect(userRes.code).toBe(0);
    expect(JSON.parse(userRes.output.trim())).toEqual({
      t: 777,
      opt: "--network-family-autoselection-attempt-timeout=777",
    });
  });
});

describe("error classification & Retry-After parsing", () => {
  it("classifies pre-connect, post-connect/ambiguous, and fatal errors", () => {
    expect(classifyFetchError(happyEyeballsTimeout())).toBe("pre_connect");
    expect(
      classifyFetchError(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("Connect Timeout Error"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          }),
        }),
      ),
    ).toBe("pre_connect");
    expect(classifyFetchError(connResetError())).toBe("ambiguous");
    expect(classifyFetchError(new TypeError("fetch failed"))).toBe("ambiguous");
    expect(classifyFetchError(certError())).toBe("fatal");
    expect(classifyFetchError(new DOMException("aborted", "AbortError"))).toBe("fatal");
  });

  it("formats AggregateError root cause with code and per-address summary", () => {
    const desc = describeNetworkError(happyEyeballsTimeout());
    expect(desc).toContain("ETIMEDOUT");
    expect(desc).toContain("EHOSTUNREACH [2606:4700::6813:c01d]:443");
    expect(desc).toContain("ETIMEDOUT 104.19.192.29:443");
  });

  it("parses Retry-After in seconds and HTTP-date formats", () => {
    const now = Date.parse("2026-11-29T10:00:00.000Z");
    expect(parseRetryAfterMs("3", now)).toBe(3000);
    expect(parseRetryAfterMs("0", now)).toBe(0);
    expect(parseRetryAfterMs("Sun, 29 Nov 2026 10:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfterMs("invalid", now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });
});

describe("CloudflareApi retries", () => {
  it("retries network errors N times and succeeds", async () => {
    const fake = new FakeCloudflare();
    const clock = makeClock();
    let failCount = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      if (failCount++ < 2) throw happyEyeballsTimeout();
      return fake.fetch(input, init);
    };
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, flakyFetch, {
      sleep: clock.sleep,
      now: clock.now,
      random: () => 0.5,
    });

    const sub = await api.workersSubdomain();
    expect(sub).toBe("acme");
    expect(failCount).toBe(3);
    expect(clock.sleeps).toEqual([375, 750]);
  });

  it("includes attempt count and root cause (cause.code + per-address summary) when retries exhaust", async () => {
    const clock = makeClock();
    let calls = 0;
    const alwaysFail: typeof fetch = async () => {
      calls++;
      throw happyEyeballsTimeout();
    };
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, alwaysFail, {
      sleep: clock.sleep,
      now: clock.now,
      random: () => 0.5,
    });

    let caught: unknown;
    try {
      await api.workersSubdomain();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const msg = (caught as Error).message;
    expect(calls).toBe(4);
    expect(msg).toContain("GET /workers/subdomain");
    expect(msg).toContain("after 4 attempts");
    expect(msg).toContain("ETIMEDOUT");
    expect(msg).toContain("EHOSTUNREACH [2606:4700::6813:c01d]:443");
    expect(msg).toContain("ETIMEDOUT 104.19.192.29:443");
  });

  it("honours 429 Retry-After header and retries, and stops immediately when Retry-After exceeds cap", async () => {
    const fake = new FakeCloudflare();
    const clock = makeClock();
    let calls = 0;
    const rateLimitedFetch: typeof fetch = async (input, init) => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 10000, message: "rate limited" }] }),
          { status: 429, headers: { "retry-after": "3", "content-type": "application/json" } },
        );
      }
      return fake.fetch(input, init);
    };
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, rateLimitedFetch, {
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(await api.workersSubdomain()).toBe("acme");
    expect(calls).toBe(2);
    expect(clock.sleeps).toEqual([3000]);

    // When Retry-After (300s) exceeds maxElapsedMs (30s), do not sleep 5 minutes.
    const clock2 = makeClock();
    let longCalls = 0;
    const longRateLimit: typeof fetch = async () => {
      longCalls++;
      return new Response(
        JSON.stringify({ success: false, errors: [{ code: 971, message: "Too Many Requests" }] }),
        { status: 429, headers: { "retry-after": "300", "content-type": "application/json" } },
      );
    };
    const api2 = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, longRateLimit, {
      sleep: clock2.sleep,
      now: clock2.now,
    });
    await expect(api2.workersSubdomain()).rejects.toThrow(
      /HTTP 429.*Retry-After 300s exceeds retry limit/,
    );
    expect(longCalls).toBe(1);
    expect(clock2.sleeps).toEqual([]);
  });

  it("stops retrying when total elapsed time reaches maxElapsedMs", async () => {
    const clock = makeClock();
    let calls = 0;
    const api = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async () => {
        calls++;
        throw happyEyeballsTimeout();
      },
      {
        sleep: clock.sleep,
        now: clock.now,
        random: () => 1,
        maxAttempts: 6,
        baseDelayMs: 500,
        maxElapsedMs: 1200,
      },
    );
    await expect(api.workersSubdomain()).rejects.toThrow(/after 2 attempts/);
    // Attempt 1 fails -> sleeps 500ms (elapsed 500 <= 1200) -> Attempt 2 fails -> next delay 1000ms (500+1000 > 1200) -> stops
    expect(calls).toBe(2);
    expect(clock.sleeps).toEqual([500]);
  });

  it("retries transient 5xx for GET and DELETE, but never retries 4xx, 409, or 501", async () => {
    const fake = new FakeCloudflare();
    const clock = makeClock();
    let calls = 0;
    const transient503: typeof fetch = async (input, init) => {
      calls++;
      if (calls <= 2) return new Response("unavailable", { status: 503 });
      return fake.fetch(input, init);
    };
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, transient503, {
      sleep: clock.sleep,
      now: clock.now,
      random: () => 0,
    });
    expect(await api.workersSubdomain()).toBe("acme");
    expect(calls).toBe(3);

    for (const status of [400, 401, 403, 404, 409, 422, 501, 505]) {
      let seen = 0;
      const nonRetryableApi = new CloudflareApi(
        DEPLOY_TOKEN,
        CF_ACCOUNT,
        async () => {
          seen++;
          return new Response(JSON.stringify({ success: false, errors: [] }), { status });
        },
        { sleep: clock.sleep, now: clock.now },
      );
      const res = await nonRetryableApi.raw("GET", "/workers/scripts");
      expect(res.status).toBe(status);
      expect(seen).toBe(1);
    }
  });

  it("does NOT retry non-idempotent POST on post-connect/ambiguous network errors or 5xx, but DOES retry pre-connect errors and 429", async () => {
    const fake = new FakeCloudflare();
    fake.catalogs.set(N.bucket, { status: "active", tables: new Set() });
    const clock = makeClock();

    // 1. Ambiguous ECONNRESET on POST -> must NOT retry
    let resetCalls = 0;
    const resetApi = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async () => {
        resetCalls++;
        throw connResetError();
      },
      { sleep: clock.sleep, now: clock.now },
    );
    await expect(resetApi.post(`/r2-catalog/${N.bucket}/disable`)).rejects.toThrow(
      /ECONNRESET.*not retried/,
    );
    expect(resetCalls).toBe(1);

    // 2. HTTP 500 / 502 / 504 on POST -> must NOT retry
    for (const status of [500, 502, 504]) {
      let postCalls = 0;
      const serverErrApi = new CloudflareApi(
        DEPLOY_TOKEN,
        CF_ACCOUNT,
        async () => {
          postCalls++;
          return new Response(JSON.stringify({ success: false, errors: [] }), { status });
        },
        { sleep: clock.sleep, now: clock.now },
      );
      await expect(serverErrApi.post(`/r2-catalog/${N.bucket}/disable`)).rejects.toThrow(
        new RegExp(`HTTP ${status}`),
      );
      expect(postCalls).toBe(1);
    }

    // 3. Pre-connect error on POST (zero bytes sent) -> safe to retry and succeeds
    let preConnectCalls = 0;
    const preConnectApi = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async (input, init) => {
        preConnectCalls++;
        if (preConnectCalls === 1) throw happyEyeballsTimeout();
        return fake.fetch(input, init);
      },
      { sleep: clock.sleep, now: clock.now, random: () => 0 },
    );
    await preConnectApi.post(`/r2-catalog/${N.bucket}/disable`);
    expect(preConnectCalls).toBe(2);

    // 4. HTTP 429 on POST (rejected by rate limiter before execution) -> retries after Retry-After
    let rlCalls = 0;
    const rlApi = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async (input, init) => {
        rlCalls++;
        if (rlCalls === 1) {
          return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
        }
        return fake.fetch(input, init);
      },
      { sleep: clock.sleep, now: clock.now },
    );
    await rlApi.post(`/r2-catalog/${N.bucket}/disable`);
    expect(rlCalls).toBe(2);
  });

  it("never retries fatal TLS certificate errors even on GET", async () => {
    const clock = makeClock();
    let calls = 0;
    const api = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async () => {
        calls++;
        throw certError();
      },
      { sleep: clock.sleep, now: clock.now },
    );
    await expect(api.workersSubdomain()).rejects.toThrow(/DEPTH_ZERO_SELF_SIGNED_CERT/);
    expect(calls).toBe(1);
  });

  it("never leaks token or account ID in error messages (network or HTTP)", async () => {
    const clock = makeClock();
    const leakyNetApi = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async () => {
        const cause = Object.assign(
          new Error(`failed Bearer ${DEPLOY_TOKEN} for accounts/${CF_ACCOUNT}`),
          { code: "ECONNRESET" },
        );
        throw new TypeError(`fetch failed ${DEPLOY_TOKEN} ${CF_ACCOUNT}`, { cause });
      },
      { sleep: clock.sleep, now: clock.now, maxAttempts: 2 },
    );
    let netMsg = "";
    try {
      await leakyNetApi.get(`/accounts/${CF_ACCOUNT}/workers/subdomain`);
    } catch (err) {
      netMsg = (err as Error).message;
    }
    expect(netMsg).toContain("after 2 attempts");
    expect(netMsg).not.toContain(DEPLOY_TOKEN);
    expect(netMsg).not.toContain(CF_ACCOUNT);

    const leakyHttpApi = new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 500, message: `bad ${DEPLOY_TOKEN} in account ${CF_ACCOUNT}` }],
          }),
          { status: 500 },
        ),
      { sleep: clock.sleep, now: clock.now, maxAttempts: 2 },
    );
    let httpMsg = "";
    try {
      await leakyHttpApi.get("/workers/scripts");
    } catch (err) {
      httpMsg = (err as Error).message;
    }
    expect(httpMsg).toContain("HTTP 500");
    expect(httpMsg).toContain("after 2 attempts");
    expect(httpMsg).not.toContain(DEPLOY_TOKEN);
    expect(httpMsg).not.toContain(CF_ACCOUNT);
  });
});

describe("cf init & teardown resilience with FakeCloudflare", () => {
  it("cf init recovers from transient API network errors and safe wrangler retries", async () => {
    const fake = new FakeCloudflare();
    let subdomainFails = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.url.endsWith("/workers/subdomain") && subdomainFails < 2) {
        subdomainFails++;
        throw happyEyeballsTimeout();
      }
      return fake.fetch(input, init);
    };
    let compactionFails = 0;
    let ingestDeployFails = 0;
    fake.failWrangler = (args) => {
      if (args[2] === "compaction" && args[3] === "enable" && compactionFails < 1) {
        compactionFails++;
        return "✘ [ERROR] fetch failed";
      }
      if (args[0] === "deploy" && args.includes("-c") && ingestDeployFails < 2) {
        ingestDeployFails++;
        return "✘ [ERROR] fetch failed\n  cause: AggregateError [ETIMEDOUT]";
      }
      return undefined;
    };

    const res = await runCf(fake, ["init", "--name", NAME], { fetch: flakyFetch });
    expect(res.stderr).not.toContain("error:");
    expect(res.code).toBe(0);
    expect(subdomainFails).toBe(2);
    expect(compactionFails).toBe(1);
    // 2 failed attempts + 1 succeeded deploy for ingest, plus mcp and cleanup deploys = 5 deploy calls
    expect(fake.calls.filter((c) => c.args[0] === "deploy")).toHaveLength(5);
  });

  it("does NOT retry non-idempotent wrangler create steps on fetch failed (preserves resume and --teardown-on-failure)", async () => {
    const fake = new FakeCloudflare();
    let streamCalls = 0;
    fake.failWrangler = (args) => {
      if (args[2] === "streams" && args[3] === "create") {
        streamCalls++;
        return "✘ [ERROR] fetch failed";
      }
      return undefined;
    };

    const first = await runCf(fake, ["init", "--name", NAME]);
    expect(first.code).toBe(1);
    // Non-idempotent stream create was NOT retried automatically.
    expect(streamCalls).toBe(1);
    expect(first.stderr).toContain(`hapsu init --name ${NAME}`);

    // Re-running resumes cleanly from the failed step.
    fake.failWrangler = undefined;
    const second = await runCf(fake, ["init", "--name", NAME]);
    expect(second.code).toBe(0);

    // --teardown-on-failure still cleans up when a non-idempotent create fails with fetch failed.
    const fake2 = new FakeCloudflare();
    let sinkCalls = 0;
    fake2.failWrangler = (args) => {
      if (args[2] === "sinks" && args[3] === "create") {
        sinkCalls++;
        return "✘ [ERROR] fetch failed";
      }
      return undefined;
    };
    const third = await runCf(fake2, ["init", "--name", NAME, "--teardown-on-failure", "--json"]);
    expect(third.code).toBe(1);
    expect(sinkCalls).toBe(1);
    expect(JSON.parse(third.stdout)).toMatchObject({ ok: false, torn_down: true });
    expect(fake2.inventory()).toEqual([]);
  });

  it("does NOT retry wrangler deploy on authentication errors", async () => {
    const fake = new FakeCloudflare();
    let deployCalls = 0;
    fake.failWrangler = (args) => {
      if (args[0] === "deploy") {
        deployCalls++;
        return "✘ [ERROR] Authentication error [code: 10000]";
      }
      return undefined;
    };
    const res = await runCf(fake, ["init", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(deployCalls).toBe(1);
    expect(
      isTransientWranglerError({ code: 1, output: "Authentication error [code: 10000]" }),
    ).toBe(false);
    expect(
      isTransientWranglerError({ code: 1, output: "✘ [ERROR] fetch failed", timedOut: true }),
    ).toBe(false);
  });

  it("cf teardown retries transient errors on API deletes and wrangler image list/delete", async () => {
    const fake = new FakeCloudflare();
    await runCf(fake, ["init", "--name", NAME]);
    let listImageFails = 0;
    let deleteImageFails = 0;
    fake.failWrangler = (args) => {
      if (args[0] === "containers" && args[1] === "images" && args[2] === "list") {
        if (listImageFails++ === 0) return "✘ [ERROR] fetch failed";
      }
      if (args[0] === "containers" && args[1] === "images" && args[2] === "delete") {
        if (deleteImageFails++ === 0) return "✘ [ERROR] HTTP 503 Service Unavailable";
      }
      return undefined;
    };
    let deleteApiFails = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === "DELETE" && deleteApiFails++ < 2) throw happyEyeballsTimeout();
      return fake.fetch(input, init);
    };

    const res = await runCf(fake, ["teardown", "--name", NAME, "--yes", "--allow-non-disposable"], {
      fetch: flakyFetch,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("FAILED");
    expect(listImageFails).toBeGreaterThanOrEqual(2);
    expect(deleteImageFails).toBe(2);
    expect(deleteApiFails).toBeGreaterThanOrEqual(3);
  });
});

describe("hapsu tool call retry seam", () => {
  const TOOL_ENV = {
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_BUCKET: "data",
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
  };
  const SQL =
    "SELECT event_name, COUNT(*) AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day' GROUP BY 1";

  it("retries transient network errors on EXPLAIN through BasinSqlClient and succeeds", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      calls++;
      if (calls <= 2) throw happyEyeballsTimeout();
      const req = new Request(input, init);
      const body = (await req.json()) as { query: string };
      if (body.query.startsWith("EXPLAIN ")) {
        return Response.json({
          success: true,
          result: {
            schema: [{ name: "plan", descriptor: "Utf8" }],
            rows: [
              { plan: JSON.stringify({ name: "DataSourceExec", table: "events", bytes: 500 }) },
            ],
          },
        });
      }
      return Response.json({
        success: true,
        result: {
          schema: [
            { name: "event_name", descriptor: "Utf8" },
            { name: "n", descriptor: "Int64" },
          ],
          rows: [{ event_name: "Purchase", n: 4 }],
          metrics: { bytes_scanned: 500, files_scanned: 1 },
        },
      });
    };

    const res = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: TOOL_ENV,
      fetch: fetchImpl,
    });
    expect(res.code).toBe(0);
    expect(calls).toBe(4); // 2 failed EXPLAIN + 1 ok EXPLAIN + 1 ok QUERY
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, rows: [["Purchase", 4]] });
  });

  it("reports attempt count and root cause without secrets when tool call exhausts retries", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      throw happyEyeballsTimeout();
    };
    const res = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: TOOL_ENV,
      fetch: fetchImpl,
    });
    expect(res.code).toBe(1);
    expect(calls).toBe(4);
    const body = JSON.parse(res.stdout) as { ok: false; error: { message: string } };
    expect(body.error.message).toContain("ETIMEDOUT");
    expect(body.error.message).toContain("EHOSTUNREACH");
    expect(body.error.message).toContain("after 4 attempts");
    expect(res.stdout + res.stderr).not.toContain(DEPLOY_TOKEN);
    expect(res.stdout + res.stderr).not.toContain(CF_ACCOUNT);
  });

  it("does NOT retry non-retryable errors or query timeouts in tool call", async () => {
    let timeoutCalls = 0;
    const timeoutEngine: QueryEngine = {
      explain: async () => {
        timeoutCalls++;
        return {
          ok: false,
          error: { kind: "timeout", message: "query timed out after 30000 ms", retryable: true },
        };
      },
      query: async () => ({
        ok: false,
        error: { kind: "timeout", message: "query timed out after 30000 ms", retryable: true },
      }),
    };
    const r1 = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: TOOL_ENV,
      createEngine: () => timeoutEngine,
    });
    expect(r1.code).toBe(1);
    expect(timeoutCalls).toBe(1);

    let authCalls = 0;
    const authEngine: QueryEngine = {
      explain: async () => {
        authCalls++;
        return { ok: false, error: { kind: "auth", message: "forbidden", retryable: false } };
      },
      query: async () => ({
        ok: false,
        error: { kind: "auth", message: "forbidden", retryable: false },
      }),
    };
    const r2 = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: TOOL_ENV,
      createEngine: () => authEngine,
    });
    expect(r2.code).toBe(1);
    expect(authCalls).toBe(1);
  });
});
