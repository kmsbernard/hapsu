import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  belongsToInstance,
  CF_API,
  createNodeCliRunner,
  fetchWithDeadline,
} from "../../e2e/src/clients.ts";
import { Redactor } from "../../e2e/src/redact.ts";
import { parseJsonObject } from "../../e2e/src/stage-utils.ts";
import { checkGuards, checkTools } from "./checks.mjs";
import { checkAuth, checkCache, mcpClient, waitForCustomDomain } from "./client.mjs";
import { createReport, measure, requireCheck, writeReport } from "./report.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const instancePattern = /^hapsu-p5-[a-z0-9]{6}$/;
const initLine = /hapsu cf init (hapsu-p5-[a-z0-9]{6}) from /;
const help =
  "node --experimental-transform-types poc/4/poc4.mjs [--output-dir DIR] [--mcp-custom-domain-url https://HOST/mcp] [--keep-instance] [--single-token]";

function endpoint(value, path) {
  const u = new URL(value);
  requireCheck(
    u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      (u.pathname === path || u.pathname === "/"),
    "INVALID_ENDPOINT",
  );
  u.pathname = path;
  return u;
}
function timings(steps) {
  return (Array.isArray(steps) ? steps : []).map((step, i) => ({
    stage:
      /^(bucket|catalog|compaction|snapshot_expiration|verify|(stream|sink|pipeline)_(events|identity_edges)|deploy_(ingest|cleanup|mcp))$/.test(
        step.id,
      )
        ? step.id
        : i + 1,
    seconds: Number.isFinite(step.seconds) ? step.seconds : null,
  }));
}

export async function run(
  options,
  {
    env = process.env,
    cli = createNodeCliRunner(join(root, "packages/cli/dist/hapsu.js")),
    transport = fetch,
    sleep = (ms) => delay(ms, undefined, { signal: options.signal }),
    now = () => performance.now(),
    log = console.log,
    mode = "live",
  } = {},
) {
  const { customUrl, keepInstance, singleToken, outputDir = here, signal } = options;
  const manual = [
    "Cloudflare Paid 계정에서 R2·Basin과 workers.dev 활성화",
    "Node 24·pnpm 10·Docker 데몬 준비",
    "체크아웃 의존성 설치 및 Hapsu CLI 빌드",
    "계정 ID와 배포 토큰을 환경에 설정",
  ];
  if (env.HAPSU_DATA_TOKEN || !singleToken) manual.push("별도 R2 데이터 토큰 설정");
  if (customUrl) manual.push("전용 HTTPS 도메인을 이번 인스턴스의 MCP Worker로 연결");
  const report = createReport(manual, mode);
  const redactor = new Redactor(
    Object.fromEntries(Object.entries(env).filter(([k]) => /TOKEN|ACCOUNT_ID|WRITE_KEY/.test(k))),
  );
  const say = (message) => log(redactor.scrubText(message));
  const criteria = report.criteria;
  const runCheck = async (key, check) => {
    const ok = await measure(criteria[key], check);
    say(`${key} ${criteria[key].status} ${criteria[key].code}`);
    return ok;
  };
  const cliOptions = {
    cwd: root,
    env: {
      ...env,
      WRANGLER_WRITE_LOGS: "false",
      WRANGLER_LOG_SANITIZE: "true",
      CLOUDFLARE_API_TOKEN: env.CF_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: env.CF_ACCOUNT_ID,
    },
  };
  const request = (url, init = {}) => {
    const signals = [signal, init.signal].filter(Boolean);
    return fetchWithDeadline(
      transport,
      url,
      { ...init, redirect: "error", signal: AbortSignal.any(signals) },
      45_000,
    );
  };
  const deps = { request, sleep, now };
  // `cf teardown` does not list Workers Custom Domains, and the Cloudflare docs do not say
  // whether deleting a Worker removes them. Count the ones still attached to this instance's
  // Workers; null means the listing could not prove the count.
  const remainingCustomDomains = async () => {
    try {
      const res = await request(`${CF_API}/accounts/${env.CF_ACCOUNT_ID}/workers/domains`, {
        headers: { authorization: `Bearer ${env.CF_API_TOKEN}` },
      });
      const body = await res.json();
      const total = body?.result_info?.total_count;
      if (res.status !== 200 || body?.success !== true || !Array.isArray(body.result)) return null;
      if (Number.isInteger(total) && total > body.result.length) return null;
      return body.result.filter(
        (d) => typeof d?.service === "string" && belongsToInstance(d.service, instance),
      ).length;
    } catch {
      return null;
    }
  };
  let instance;
  let info;
  let custom;
  let initStarted = false;
  await mkdir(outputDir, { recursive: true });
  try {
    await runCheck("init", async (m) => {
      if (customUrl) {
        custom = endpoint(customUrl, "/mcp");
        requireCheck(!custom.hostname.endsWith(".workers.dev"), "CUSTOM_DOMAIN_IS_WORKERS_DEV");
      }
      requireCheck(
        env.CF_API_TOKEN && env.CF_ACCOUNT_ID && (env.HAPSU_DATA_TOKEN || singleToken),
        "MISSING_CREDENTIALS",
      );
      signal?.throwIfAborted();
      let buffer = "";
      const start = now();
      initStarted = true;
      const result = await cli(
        [
          "cf",
          "init",
          "--label",
          "p5",
          "--project",
          "p5",
          ...(singleToken ? ["--single-token"] : []),
          "--json",
        ],
        {
          ...cliOptions,
          timeoutMs: 900_000,
          onStderrChunk(chunk) {
            if (instance) return;
            buffer = buffer + chunk;
            const found = initLine.exec(buffer)?.[1];
            buffer = buffer.slice(-160);
            if (found) {
              instance = found;
              say(`cf init ${instance} (MCP Worker: ${instance}-mcp)`);
            }
          },
        },
      );
      m.init_duration_s = (now() - start) / 1000;
      const parsed = parseJsonObject(result.stdout);
      if (!instance && instancePattern.test(parsed?.instance ?? "")) instance = parsed.instance;
      redactor.addWriteKey(parsed?.credentials?.write_key);
      redactor.add("mcp-token", parsed?.credentials?.mcp_token);
      m.steps = timings(parsed?.steps);
      m.exit_code = result.code;
      requireCheck(
        result.code === 0 && parsed?.ok === true && instance && instance === parsed.instance,
        "INIT_FAILED",
      );
      const writeKey = parsed.credentials?.write_key;
      const token = parsed.credentials?.mcp_token;
      requireCheck(
        typeof writeKey === "string" && writeKey && typeof token === "string" && token,
        "MISSING_INSTANCE_CREDENTIALS",
      );
      const mcp = endpoint(parsed.urls.mcp, "/mcp");
      const ingest = endpoint(parsed.urls.ingest, "/");
      info = {
        instance,
        project: "p5",
        writeKey,
        token,
        mcp,
        ingest,
        accountId: env.CF_ACCOUNT_ID,
        sqlToken: env.HAPSU_SQL_TOKEN || env.HAPSU_DATA_TOKEN || env.CF_API_TOKEN,
      };
      requireCheck(m.init_duration_s < 300, "INIT_AT_OR_ABOVE_300_S");
    });
    if (info) {
      const c = mcpClient(info.mcp, info.token, request);
      if (await runCheck("auth", (m) => checkAuth(c, m))) {
        if (await runCheck("tools", (m) => checkTools(c, info, deps, m))) {
          await runCheck("guards", (m) => checkGuards(c, info, deps, m));
          const target = custom ?? info.mcp;
          await runCheck("cache", async (m) => {
            const client = mcpClient(target, info.token, request);
            if (custom) {
              say(`cache: waiting for the Custom Domain to serve ${instance}-mcp (up to 10 min)`);
              await waitForCustomDomain(client, deps, m);
            }
            return checkCache(
              client,
              info.project,
              !target.hostname.endsWith(".workers.dev"),
              now,
              m,
            );
          });
        }
      }
    }
  } finally {
    await runCheck("teardown", async (m) => {
      m.instance = instance ?? null;
      m.remaining_resources = null;
      m.remaining_custom_domains = null;
      if (!initStarted) return { status: "INFO", code: "INIT_NOT_STARTED" };
      requireCheck(instance && instancePattern.test(instance), "NO_VERIFIABLE_INSTANCE");
      if (keepInstance) return { status: "WARN", code: "KEPT_FOR_DEBUG" };
      const start = now();
      try {
        let clean = false;
        for (let attempt = 1; attempt <= 2 && !clean; attempt++) {
          m.attempts = attempt;
          const result = await cli(["cf", "teardown", "--name", instance, "--yes", "--json"], {
            ...cliOptions,
            timeoutMs: 300_000,
          });
          const parsed = parseJsonObject(result.stdout);
          m.exit_code = result.code;
          const verified =
            parsed?.instance === instance &&
            Array.isArray(parsed.leftovers) &&
            Array.isArray(parsed.verificationErrors);
          m.verification_errors = verified ? parsed.verificationErrors.length : null;
          m.remaining_resources =
            verified && !m.verification_errors ? parsed.leftovers.length : null;
          m.steps = timings(parsed?.steps);
          clean =
            verified && result.code === 0 && parsed.ok === true && m.remaining_resources === 0;
        }
        // Checked even after a failed teardown so the report says what is left.
        m.remaining_custom_domains = await remainingCustomDomains();
        requireCheck(clean, "TEARDOWN_NOT_VERIFIED_CLEAN");
        requireCheck(m.remaining_custom_domains !== null, "CUSTOM_DOMAINS_NOT_VERIFIED");
        requireCheck(m.remaining_custom_domains === 0, "CUSTOM_DOMAIN_LEFTOVER");
      } finally {
        m.teardown_duration_s = (now() - start) / 1000;
      }
    });
  }
  const finished = await writeReport(report, outputDir, redactor);
  say(`PoC 4 ${finished.verdict}`);
  return finished;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        "output-dir": { type: "string" },
        "mcp-custom-domain-url": { type: "string" },
        "keep-instance": { type: "boolean" },
        "single-token": { type: "boolean" },
        help: { type: "boolean" },
      },
    });
    if (values.help) console.log(help);
    else {
      const stop = new AbortController();
      const abort = () => stop.abort();
      process.on("SIGINT", abort);
      process.on("SIGTERM", abort);
      try {
        const report = await run({
          customUrl: values["mcp-custom-domain-url"],
          keepInstance: values["keep-instance"],
          singleToken: values["single-token"],
          outputDir: values["output-dir"],
          signal: stop.signal,
        });
        process.exitCode = report.verdict === "FAIL" ? 1 : 0;
      } finally {
        process.off("SIGINT", abort);
        process.off("SIGTERM", abort);
      }
    }
  } catch {
    console.error(`PoC 4 could not start or persist its reports. Usage: ${help}`);
    process.exitCode = 2;
  }
}
