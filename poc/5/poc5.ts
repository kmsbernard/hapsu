import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createNodeCliRunner } from "../../e2e/src/clients.ts";
import { Redactor } from "../../e2e/src/redact.ts";
import { runAttackSimulation } from "./lib/attack.ts";
import { findInstancePipelineIds, listInstanceDoNamespaces } from "./lib/cf-analytics.ts";
import { buildEmpiricalCostModel } from "./lib/cost-model.ts";
import { collectLocalEvidence } from "./lib/evidence.ts";
import { runLiveSdkVerification } from "./lib/live-sdk.ts";
import { buildPoc5Report, writePoc5Reports } from "./lib/report.ts";
import { buildSoakReconciliation, loadSoakState, runBillingSoak } from "./lib/soak.ts";
import type {
  AttackSimulationResult,
  BillingReconciliationSummary,
  InvoiceReconciliationInput,
  LiveSdkVerification,
  TeardownResult,
} from "./lib/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const HELP = `Hapsu PoC 5 Harness (P6)

Usage:
  node --experimental-transform-types poc/5/poc5.ts <command> [options]

Commands:
  evidence     Offline ($0): aggregate I7/I8/Web evidence + v2 fixture sizing + §6.8 cost table
  rehearsal    Live (~$0.01, ~10m): cf init -> live-sdk -> attack -> cf teardown (no 7-day soak)
  all          Live (full): cf init -> live-sdk -> attack -> 7-day soak -> reconcile -> teardown
  soak         Run or resume the 7-day traffic generator against an existing state file
  reconcile    Query Basin SQL + CF GraphQL + optional --invoice-file and emit report

Options:
  --output-dir DIR            Directory for report.json & report.md
  --state-dir DIR             Directory for soak/instance state (default: poc/.state/p6)
  --days N                    Soak duration in days (default: 7)
  --events-per-day N          Target events/day for soak (default: 200000 -> 1.4M/week)
  --quota-daily-bytes B       Daily byte budget on instance (default: 2000000000 = 2 GB)
  --quota-hourly-bytes B      Hourly byte budget for attack cap (default: 400000000 = 400 MB)
  --existing-instance NAME    Reuse an already-provisioned hapsu-p6-* instance (skips cf init)
  --ingest-url URL            Ingest URL when using --existing-instance
  --invoice-file PATH         Actual Cloudflare Billing/Usage JSON for final reconciliation
  --single-token              Pass --single-token to hapsu cf init
  --keep-instance             Skip automatic teardown (for continuing 7-day soak or debugging)
  --teardown                  Tear down instance recorded in --state-dir after reconcile
  --help                      Show this message
`;

interface InstanceState {
  readonly instance: string;
  readonly project_id: string;
  readonly ingest_url: string;
  readonly write_key: string;
  readonly write_key_2: string;
  readonly created_at: string;
}

function buildRedactor(
  env: NodeJS.ProcessEnv,
  extras: readonly (string | undefined)[] = [],
): Redactor {
  const redactor = new Redactor(
    Object.fromEntries(Object.entries(env).filter(([k]) => /TOKEN|ACCOUNT_ID|WRITE_KEY/.test(k))),
  );
  for (const val of extras) {
    if (val) redactor.addWriteKey(val);
  }
  return redactor;
}

async function putWriteKeysSecret(options: {
  workerName: string;
  writeKey1: string;
  writeKey2: string;
  projectId: string;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const wranglerBin = join(repoRoot, "node_modules/.bin/wrangler");
  const payload = JSON.stringify({
    [options.writeKey1]: `${options.projectId}_attack`,
    [options.writeKey2]: options.projectId,
  });
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(
      wranglerBin,
      ["secret", "put", "INGEST_WRITE_KEYS", "--name", options.workerName],
      {
        cwd: repoRoot,
        env: {
          ...options.env,
          CLOUDFLARE_API_TOKEN: options.env.CF_API_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: options.env.CF_ACCOUNT_ID,
          WRANGLER_WRITE_LOGS: "false",
          WRANGLER_LOG_SANITIZE: "true",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const errChunks: Buffer[] = [];
    child.stderr.on("data", (d: Buffer) => errChunks.push(d));
    child.stdin.write(payload);
    child.stdin.end();
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else
        reject(
          new Error(
            `wrangler secret put failed (code ${code}): ${Buffer.concat(errChunks).toString("utf8")}`,
          ),
        );
    });
  });
}

async function teardownInstance(options: {
  instance: string;
  env: NodeJS.ProcessEnv;
  cliPath: string;
}): Promise<TeardownResult> {
  const started = performance.now();
  const cli = createNodeCliRunner(options.cliPath);
  const res = await cli(["cf", "teardown", "--name", options.instance, "--yes", "--json"], {
    cwd: repoRoot,
    env: {
      ...options.env,
      CLOUDFLARE_API_TOKEN: options.env.CF_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: options.env.CF_ACCOUNT_ID,
      WRANGLER_WRITE_LOGS: "false",
      WRANGLER_LOG_SANITIZE: "true",
    },
  });
  let parsed: {
    ok?: boolean;
    deleted?: unknown[];
    leftovers?: Record<string, unknown[]>;
    verificationErrors?: string[];
  } = {};
  try {
    parsed = JSON.parse(res.stdout) as typeof parsed;
  } catch {
    // leave empty
  }
  const leftoversCount = parsed.leftovers
    ? Object.values(parsed.leftovers).reduce(
        (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
        0,
      )
    : null;

  let remainingDo: number | null = null;
  if (options.env.CF_ACCOUNT_ID && options.env.CF_API_TOKEN) {
    try {
      const nss = await listInstanceDoNamespaces({
        accountId: options.env.CF_ACCOUNT_ID,
        apiToken: options.env.CF_API_TOKEN,
        instance: options.instance,
      });
      remainingDo = nss.length;
    } catch {
      remainingDo = null;
    }
  }

  return {
    instance: options.instance,
    ok: res.code === 0 && parsed.ok === true,
    duration_s: Math.round(((performance.now() - started) / 1000) * 100) / 100,
    deleted_count: Array.isArray(parsed.deleted) ? parsed.deleted.length : null,
    leftovers_count: leftoversCount,
    verification_errors: Array.isArray(parsed.verificationErrors) ? parsed.verificationErrors : [],
    remaining_do_namespaces: remainingDo,
    kept_for_debug: false,
  };
}

function loadInvoiceFile(path: string | undefined): InvoiceReconciliationInput | null {
  if (!path) return null;
  return JSON.parse(readFileSync(path, "utf8")) as InvoiceReconciliationInput;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "output-dir": { type: "string" },
      "state-dir": { type: "string", default: join(repoRoot, "poc/.state/p6") },
      days: { type: "string", default: "7" },
      "events-per-day": { type: "string", default: "200000" },
      "quota-daily-bytes": { type: "string", default: "2000000000" },
      "quota-hourly-bytes": { type: "string", default: "400000000" },
      "existing-instance": { type: "string" },
      "ingest-url": { type: "string" },
      "invoice-file": { type: "string" },
      "single-token": { type: "boolean", default: false },
      "keep-instance": { type: "boolean", default: false },
      teardown: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  const command = positionals[0];
  if (values.help || !command) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }

  const redactor = buildRedactor(process.env);
  const say = (msg: string) => console.log(redactor.scrubText(msg));
  const evidence = await collectLocalEvidence(repoRoot);

  // --- OFFLINE EVIDENCE MODE ($0, no Cloudflare calls) ---
  if (command === "evidence") {
    const outDir = values["output-dir"] ?? join(repoRoot, "poc/.state/p6-evidence");
    const costModel = buildEmpiricalCostModel(evidence.payload_profiles);
    const report = buildPoc5Report({ mode: "offline-evidence", evidence, costModel });
    const { jsonPath, mdPath } = writePoc5Reports(outDir, report, redactor);
    say(`PoC 5 offline evidence verdict: ${report.verdict}`);
    say(`Wrote ${jsonPath} and ${mdPath}`);
    return report.verdict === "FAIL" ? 1 : 0;
  }

  const accountId = process.env.CF_ACCOUNT_ID ?? "";
  const apiToken = process.env.CF_API_TOKEN ?? "";
  const sqlToken = process.env.HAPSU_SQL_TOKEN ?? process.env.HAPSU_DATA_TOKEN ?? apiToken;
  if (!accountId || !apiToken) {
    console.error("CF_ACCOUNT_ID and CF_API_TOKEN must be set for live PoC 5 commands.");
    return 2;
  }

  const stateDir = values["state-dir"] ?? join(repoRoot, "poc/.state/p6");
  const instanceFile = join(stateDir, "instance.json");
  const soakStateFile = join(stateDir, "soak-state.json");
  const liveSdkFile = join(stateDir, "live-sdk.json");
  const attackFile = join(stateDir, "attack.json");
  const cliPath = join(repoRoot, "packages/cli/dist/hapsu.js");

  // --- RECONCILE SUBCOMMAND ---
  if (command === "reconcile") {
    if (!existsSync(instanceFile)) {
      console.error(`Missing instance state file: ${instanceFile}`);
      return 2;
    }
    const inst = JSON.parse(readFileSync(instanceFile, "utf8")) as InstanceState;
    redactor.addWriteKey(inst.write_key);
    redactor.addWriteKey(inst.write_key_2);
    const soakState = loadSoakState(soakStateFile);
    if (!soakState) {
      console.error(`Missing soak state file: ${soakStateFile}`);
      return 2;
    }
    const liveSdk = existsSync(liveSdkFile)
      ? (JSON.parse(readFileSync(liveSdkFile, "utf8")) as LiveSdkVerification)
      : null;
    const attack = existsSync(attackFile)
      ? (JSON.parse(readFileSync(attackFile, "utf8")) as AttackSimulationResult)
      : null;
    const nss = await listInstanceDoNamespaces({ accountId, apiToken, instance: inst.instance });
    const doNs = nss.find((n) => n.class === "WriteKeyQuota")?.id ?? null;
    const pipes = await findInstancePipelineIds({ accountId, apiToken, instance: inst.instance });
    const billing = await buildSoakReconciliation({
      state: soakState,
      accountId,
      apiToken,
      sqlToken,
      bucket: inst.instance,
      doNamespaceId: doNs,
      eventsPipelineId: pipes.eventsPipelineId,
      edgesPipelineId: pipes.edgesPipelineId,
      extraAcceptedOutputBytes:
        attack && attack.instance === soakState.instance ? attack.flood.accepted_output_bytes : 0,
      invoice: loadInvoiceFile(values["invoice-file"]),
    });

    let teardown: TeardownResult | null = null;
    if (values.teardown) {
      teardown = await teardownInstance({ instance: inst.instance, env: process.env, cliPath });
    } else {
      teardown = {
        instance: inst.instance,
        ok: true,
        duration_s: 0,
        deleted_count: null,
        leftovers_count: null,
        verification_errors: [],
        remaining_do_namespaces: null,
        kept_for_debug: true,
      };
    }

    const invoiceCompression =
      billing.ledger_events_sent >= 10_000 &&
      billing.invoice?.pipelines_gb_billed &&
      billing.invoice?.r2_gb_month &&
      billing.invoice.r2_gb_month > 0
        ? Math.round((billing.invoice.pipelines_gb_billed / billing.invoice.r2_gb_month) * 100) /
          100
        : null;
    const steadyStateCompression =
      invoiceCompression ??
      (liveSdk && liveSdk.observed_rows >= 10_000 ? liveSdk.parquet_compression_ratio : null);
    const costModel = buildEmpiricalCostModel(evidence.payload_profiles, steadyStateCompression);
    const report = buildPoc5Report({
      mode: "live",
      evidence,
      costModel,
      liveSdk,
      billingReconciliation: billing,
      attack,
      teardown,
    });
    const outDir = values["output-dir"] ?? here;
    const { jsonPath, mdPath } = writePoc5Reports(outDir, report, redactor);
    say(`PoC 5 reconcile verdict: ${report.verdict} (${jsonPath}, ${mdPath})`);
    return report.verdict === "FAIL" ? 1 : 0;
  }

  // --- SOAK RESUME SUBCOMMAND ---
  if (command === "soak") {
    if (!existsSync(instanceFile)) {
      console.error(`Missing instance state file: ${instanceFile}`);
      return 2;
    }
    const inst = JSON.parse(readFileSync(instanceFile, "utf8")) as InstanceState;
    redactor.addWriteKey(inst.write_key);
    redactor.addWriteKey(inst.write_key_2);
    const nss = await listInstanceDoNamespaces({ accountId, apiToken, instance: inst.instance });
    const doNs = nss.find((n) => n.class === "WriteKeyQuota")?.id ?? null;
    const pipes = await findInstancePipelineIds({ accountId, apiToken, instance: inst.instance });

    const finalState = await runBillingSoak({
      stateFile: soakStateFile,
      instance: inst.instance,
      projectId: inst.project_id,
      ingestUrl: inst.ingest_url,
      writeKey: inst.write_key_2,
      days: Number(values.days),
      eventsPerDay: Number(values["events-per-day"]),
      accountId,
      apiToken,
      doNamespaceId: doNs,
      eventsPipelineId: pipes.eventsPipelineId,
      edgesPipelineId: pipes.edgesPipelineId,
      onProgress: (s) =>
        say(
          `soak progress: ${s.events_sent}/${s.target_total_events} events (${s.event_requests} reqs, ${s.aux_requests} aux)`,
        ),
    });
    say(`Soak finished: ${finalState.events_sent} events sent (completed=${finalState.completed})`);
    return 0;
  }

  // --- LIVE ALL / REHEARSAL SINGLE-COMMAND FLOW ---
  if (command !== "all" && command !== "rehearsal") {
    console.error(`Unknown command: ${command}\n${HELP}`);
    return 2;
  }

  const quotaDailyBytes = Number(values["quota-daily-bytes"]);
  const quotaHourlyBytes = Number(values["quota-hourly-bytes"]);
  const quotaDailyMb = Math.max(10, Math.round(quotaDailyBytes / 1_000_000));
  const quotaHourlyMb = Math.max(10, Math.round(quotaHourlyBytes / 1_000_000));
  const outDir =
    values["output-dir"] ??
    (command === "rehearsal" ? join(repoRoot, "poc/.state/p6-rehearsal") : here);

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  let instanceName: string | null = null;
  let liveSdk: LiveSdkVerification | null = null;
  let attack: AttackSimulationResult | null = null;
  let billing: BillingReconciliationSummary | null = null;
  let teardown: TeardownResult | null = null;

  try {
    let ingestUrl: string;
    let writeKey1: string;
    const writeKey2 = `hk_${randomBytes(20).toString("hex")}`;

    if (values["existing-instance"]) {
      instanceName = values["existing-instance"];
      ingestUrl = values["ingest-url"] ?? "";
      if (!ingestUrl) {
        throw new Error("--ingest-url is required when using --existing-instance");
      }
      writeKey1 = `hk_${randomBytes(20).toString("hex")}`;
      say(`Reusing existing PoC 5 instance: ${instanceName}`);
    } else {
      const cli = createNodeCliRunner(cliPath);
      const cliEnv = {
        ...process.env,
        CLOUDFLARE_API_TOKEN: apiToken,
        CLOUDFLARE_ACCOUNT_ID: accountId,
        WRANGLER_WRITE_LOGS: "false",
        WRANGLER_LOG_SANITIZE: "true",
      };
      const buildInitArgs = (resumeName?: string): string[] => {
        const args = [
          "cf",
          "init",
          ...(resumeName ? ["--name", resumeName] : ["--disposable", "--label", "p6"]),
          "--project",
          "p6",
          "--json",
          "--quota-daily",
          `${quotaDailyMb}MB`,
          "--quota-hourly",
          `${quotaHourlyMb}MB`,
        ];
        if (values["single-token"]) args.push("--single-token");
        return args;
      };

      say(
        `Provisioning PoC 5 instance (quota ${quotaDailyMb}MB/day · ${quotaHourlyMb}MB/hr for attack cap + 7d soak)...`,
      );
      let initRes = await cli(buildInitArgs(), {
        cwd: repoRoot,
        env: cliEnv,
        onStderrChunk: (chunk) => {
          const m = /hapsu (?:cf )?init (hapsu-p6[a-z0-9]{6})\b/.exec(chunk);
          if (m?.[1] && !instanceName) instanceName = m[1];
        },
      });
      if (initRes.code !== 0 && instanceName && /step "verify" failed/.test(initRes.stderr)) {
        say(
          `cf init hit transient workers.dev propagation failure on ${instanceName}; waiting 15 s and resuming...`,
        );
        await delay(15_000);
        initRes = await cli(buildInitArgs(instanceName), { cwd: repoRoot, env: cliEnv });
      }
      if (initRes.code !== 0) {
        throw new Error(
          `hapsu cf init failed (code ${initRes.code}): ${redactor.scrubText(initRes.stderr)}`,
        );
      }
      const initJson = JSON.parse(initRes.stdout) as {
        instance: string;
        urls: { ingest: string };
        credentials: { write_key: string };
      };
      instanceName = initJson.instance;
      ingestUrl = initJson.urls.ingest;
      writeKey1 = initJson.credentials.write_key;
      say(`Instance provisioned: ${instanceName}`);
    }

    redactor.addWriteKey(writeKey1);
    redactor.addWriteKey(writeKey2);

    const instState: InstanceState = {
      instance: instanceName,
      project_id: "p6",
      ingest_url: ingestUrl,
      write_key: writeKey1,
      write_key_2: writeKey2,
      created_at: new Date().toISOString(),
    };
    writeFileSync(instanceFile, `${JSON.stringify(instState, null, 2)}\n`, { mode: 0o600 });

    // Configure second write key for unaffected-key verification in attack simulation
    await putWriteKeysSecret({
      workerName: `${instanceName}-ingest`,
      writeKey1,
      writeKey2,
      projectId: "p6",
      env: process.env,
    });
    // Wait 25 s for Wrangler secret deployment to roll across edge isolates, then verify
    // 5 consecutive HTTP 200 responses on a zero-row PostHog $snapshot probe for writeKey2.
    say("Waiting 25 s + probing for updated INGEST_WRITE_KEYS secret propagation...");
    await delay(25_000);
    const probeDeadline = Date.now() + 60_000;
    let consecutiveOk = 0;
    while (Date.now() < probeDeadline && consecutiveOk < 5) {
      const res = await fetch(`${instState.ingest_url.replace(/\/+$/, "")}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: writeKey2,
          batch: [{ event: "$snapshot", distinct_id: "poc5-secret-probe" }],
        }),
      });
      await res.text();
      if (res.status === 200) consecutiveOk++;
      else consecutiveOk = 0;
      if (consecutiveOk < 5) await delay(2_000);
    }
    if (consecutiveOk < 5) {
      throw new Error("Timed out waiting for updated INGEST_WRITE_KEYS secret to propagate");
    }

    // Stage 1: Live 4-SDK (+Web) replay & real Python SDK send + Basin SQL verification
    // Uses healthy writeKey2 (project "p6") so leaked writeKey1 starts attack with 0 bytes used.
    say("Running live SDK verification (RN + Web replay + live Python SDKs)...");
    liveSdk = await runLiveSdkVerification({
      repoRoot,
      instance: instanceName,
      bucket: instanceName,
      projectId: "p6",
      ingestUrl: instState.ingest_url,
      writeKey: writeKey2,
      accountId,
      sqlToken,
    });
    writeFileSync(liveSdkFile, `${JSON.stringify(liveSdk, null, 2)}\n`, "utf8");
    say(
      `Live SDK verified: ${liveSdk.observed_rows} rows, client Geo=${liveSdk.client_geo_countries.join(",")}`,
    );

    // Stage 2: Leaked-key abuse attack simulation (uses writeKey1 as leaked key, writeKey2 as healthy key)
    const nss = await listInstanceDoNamespaces({ accountId, apiToken, instance: instanceName });
    const doNs = nss.find((n) => n.class === "WriteKeyQuota")?.id ?? null;
    const tailPath = join(stateDir, "attack-tail.jsonl");
    const tailStream = createWriteStream(tailPath, { flags: "w", mode: 0o600 });
    const tailChild = spawn(
      join(repoRoot, "node_modules/.bin/wrangler"),
      ["tail", `${instanceName}-ingest`, "--format", "json"],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          CLOUDFLARE_API_TOKEN: apiToken,
          CLOUDFLARE_ACCOUNT_ID: accountId,
          WRANGLER_WRITE_LOGS: "false",
          WRANGLER_LOG_SANITIZE: "true",
        },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    tailChild.stdout.pipe(tailStream);
    say("Capturing wrangler tail for 10 s before starting leaked-key attack simulation...");
    await delay(10_000);
    try {
      say("Running leaked-key DO byte quota attack simulation...");
      attack = await runAttackSimulation({
        instance: instanceName,
        ingestUrl: instState.ingest_url,
        leakedWriteKey: writeKey1,
        healthyWriteKey: writeKey2,
        configuredDailyBudgetBytes: quotaDailyBytes,
        configuredHourlyBudgetBytes: quotaHourlyBytes,
        tailFilePath: tailPath,
        accountId,
        apiToken,
        doNamespaceId: doNs,
      });
    } finally {
      await delay(5_000);
      tailChild.kill("SIGTERM");
      tailStream.end();
    }
    writeFileSync(attackFile, `${JSON.stringify(attack, null, 2)}\n`, "utf8");
    say(
      `Attack simulation done: accepted=${attack.flood.accepted_output_bytes} B, overshoot=${attack.flood.overshoot_bytes} B, quota_429=${attack.flood.quota_exceeded_429}`,
    );

    // Stage 3: 7-day soak (only in `all` mode; uses healthy writeKey2)
    if (command === "all") {
      const pipes = await findInstancePipelineIds({ accountId, apiToken, instance: instanceName });
      say("Starting 7-day realistic traffic soak on healthy key...");
      const soakState = await runBillingSoak({
        stateFile: soakStateFile,
        instance: instanceName,
        projectId: "p6",
        ingestUrl: instState.ingest_url,
        writeKey: writeKey2,
        days: Number(values.days),
        eventsPerDay: Number(values["events-per-day"]),
        accountId,
        apiToken,
        doNamespaceId: doNs,
        eventsPipelineId: pipes.eventsPipelineId,
        edgesPipelineId: pipes.edgesPipelineId,
        onProgress: (s) =>
          say(`soak: ${s.events_sent}/${s.target_total_events} events (${s.event_requests} reqs)`),
      });
      billing = await buildSoakReconciliation({
        state: soakState,
        accountId,
        apiToken,
        sqlToken,
        bucket: instanceName,
        doNamespaceId: doNs,
        eventsPipelineId: pipes.eventsPipelineId,
        edgesPipelineId: pipes.edgesPipelineId,
        extraAcceptedOutputBytes:
          attack && attack.instance === soakState.instance ? attack.flood.accepted_output_bytes : 0,
        invoice: loadInvoiceFile(values["invoice-file"]),
      });
    }
  } finally {
    if (instanceName) {
      if (values["keep-instance"]) {
        teardown = {
          instance: instanceName,
          ok: true,
          duration_s: 0,
          deleted_count: null,
          leftovers_count: null,
          verification_errors: [],
          remaining_do_namespaces: null,
          kept_for_debug: true,
        };
      } else {
        say(`Tearing down ${instanceName}...`);
        teardown = await teardownInstance({ instance: instanceName, env: process.env, cliPath });
      }
    }
  }

  // Only override the 7x steady-state Parquet compression ratio when we observed a compacted
  // dataset (>= 10k rows); tiny ~150-row micro-batches are dominated by Parquet footer overhead.
  const steadyStateCompression =
    liveSdk && liveSdk.observed_rows >= 10_000 ? liveSdk.parquet_compression_ratio : null;
  const costModel = buildEmpiricalCostModel(evidence.payload_profiles, steadyStateCompression);
  const report = buildPoc5Report({
    mode: "live",
    evidence,
    costModel,
    liveSdk,
    billingReconciliation: billing,
    attack,
    teardown,
  });
  const { jsonPath, mdPath } = writePoc5Reports(outDir, report, redactor);
  say(`PoC 5 verdict: ${report.verdict} (${jsonPath}, ${mdPath})`);
  return report.verdict === "FAIL" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
