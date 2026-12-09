/**
 * Stub recording & fault measurement for `posthog-node` 6.x (Capture v1, H14 / #63).
 *
 * Run from repo root after `(cd apps/ingest/contract/node && npm ci)`:
 *   node --experimental-strip-types apps/ingest/contract/node/posthog_node_v1_contract.mjs \
 *     --mode payloads|faults --out <scratch>
 *
 * Records strictly against the local manifest-driven stub proxy (`createRecorderProxy`,
 * `upstream: "stub"`, zero live vendor calls). Writes Format 2 fixtures and
 * `all-call-types.calls.json` to `<out>/fixtures/posthog/node-v1/<version>/recorded/`
 * and results to `<out>/results/posthog-node-<version>.{json,md}`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PostHog } from "posthog-node";
import {
  createRecorderProxy,
  DEFAULT_RECORDED_HEADER_ALLOWLIST,
} from "../../../../harness/cli/recorder-proxy.ts";
import { allCredentialValues, bytesToBase64 } from "../../../../harness/core/index.ts";
import credentials from "../../../../harness/credentials.json" with { type: "json" };
import { posthogManifest } from "../../../../harness/protocols/index.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../../../..");
const SENDER_ID = "node-v1";
const PKG_NAME = "posthog-node";
const KEY =
  posthogManifest.wire.fakeKeys[SENDER_ID] ?? "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00";
const EXTRA_ALLOWED_KEYS = allCredentialValues(credentials);
const HEADER_ALLOWLIST = new Set([
  ...DEFAULT_RECORDED_HEADER_ALLOWLIST,
  ...(posthogManifest.wire.recordedHeaders ?? []).map((h) => h.toLowerCase()),
]);

const nodePkgJson = JSON.parse(
  fs.readFileSync(path.join(SCRIPT_DIR, "node_modules/posthog-node/package.json"), "utf8"),
);
const VERSION = String(nodePkgJson.version);
const SENDER_META = { id: SENDER_ID, package: PKG_NAME, version: VERSION };

function parseArgs(argv) {
  let mode = "faults";
  let outDir = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length);
      if (val !== "payloads" && val !== "faults") {
        throw new Error(`Invalid --mode "${val ?? ""}" (expected payloads or faults)`);
      }
      mode = val;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = arg === "--out" ? argv[++i] : arg.slice("--out=".length);
      if (!val) throw new Error("--out requires a directory path");
      outDir = path.resolve(val);
    } else if (arg === "--") {
      // ignore
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    mode,
    outDir: outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-posthog-node-v1-")),
  };
}

/** Deterministic RFC 4122 UUIDv5-shaped ID for reproducible recordings. */
function detUuid(tag, name) {
  const hash = crypto.createHash("sha256").update(`hapsu-node-v1/${tag}/${name}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function scrub(text) {
  if (text === null || text === undefined) return null;
  return text.split(REPO_ROOT).join("/repo").split(os.homedir()).join("/home/user");
}

function filterHeaders(rawHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (HEADER_ALLOWLIST.has(lower)) out[lower] = v;
  }
  return out;
}

function writeFormat2Fixture(dir, scenario, seq, ex) {
  fs.mkdirSync(dir, { recursive: true });
  const headers = filterHeaders(ex.rawHeaders);
  const rawText = ex.decoded.text;
  const scrubbedText = scrub(rawText);
  let bodyBase64 = bytesToBase64(new Uint8Array(ex.rawBody));
  if (rawText !== null && scrubbedText !== null && scrubbedText !== rawText) {
    const plain = Buffer.from(scrubbedText, "utf8");
    const encoded = headers["content-encoding"]?.toLowerCase() === "gzip" ? gzipSync(plain) : plain;
    bodyBase64 = bytesToBase64(new Uint8Array(encoded));
  }
  const fixture = {
    format: 2,
    scenario,
    seq,
    origin: "recorded",
    upstream: "stub",
    sender: SENDER_META,
    received_at: new Date(ex.startedAt).toISOString(),
    client_ip: "192.0.2.10",
    request: {
      method: ex.method,
      path: ex.path,
      query: ex.query,
      headers,
      body_base64: bodyBase64,
      body_text: scrubbedText,
    },
    response: {
      status: ex.status,
      headers: ex.responseHeaders,
      body: ex.responseBody,
    },
  };
  const filePath = path.join(dir, `${scenario}-${String(seq).padStart(2, "0")}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  return filePath;
}

function writeCallsFile(dir, scenario, calls) {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${scenario}.calls.json`);
  fs.writeFileSync(filePath, `${JSON.stringify({ calls }, null, 2)}\n`, "utf8");
  return filePath;
}

async function openStubProxy(initialPlan = []) {
  const exchanges = [];
  const proxy = await createRecorderProxy({
    manifests: [posthogManifest],
    upstream: "stub",
    extraAllowedKeys: EXTRA_ALLOWED_KEYS,
    initialPlan,
    retainExchanges: false,
    onExchange: (ex) => {
      if (ex.answeredBy !== "upstream-error") exchanges.push(ex);
    },
  });
  return {
    proxy,
    exchanges,
    ingest: () => exchanges.filter((e) => e.routeKind === "ingest"),
    aux: () => exchanges.filter((e) => e.routeKind === "aux"),
    unknown: () => exchanges.filter((e) => e.routeKind === "unknown"),
    close: () => proxy.close(),
  };
}

const checks = [];
function check(name, ok, detail = null) {
  checks.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? "ok  " : "FAIL";
  const suffix = ok || detail === null ? "" : ` -- ${JSON.stringify(detail).slice(0, 300)}`;
  console.log(`${mark} ${name}${suffix}`);
  return ok;
}

async function recordAllCallTypesJourney(format2Dir, unknownReqs) {
  const session = await openStubProxy();
  const errors = [];
  try {
    const client = new PostHog(KEY, {
      host: session.proxy.url,
      captureCompression: "none",
      flushAt: 20,
      flushInterval: 60_000,
    });
    client.on("error", (err) => errors.push(String(err)));

    const u = "ph-node-v1-user";
    const a = "ph-node-v1-anon";
    const callsSpec = [
      { marker: "all-call-types#1", kind: "track", name: "order_completed", user: u },
      { kind: "identify", user: u, edge: true },
      { marker: "all-call-types#3", kind: "screen", name: "홈", user: u },
      { marker: "all-call-types#4", kind: "group" },
      { kind: "alias", user: u, edge: true },
    ];

    client.capture({
      distinctId: u,
      event: "order_completed",
      uuid: detUuid("journey", "track"),
      properties: { hapsu_step: "all-call-types#1", amount: 12000, currency: "KRW" },
    });
    client.identify({
      distinctId: u,
      properties: { $anon_distinct_id: a, $set: { plan: "pro" } },
    });
    client.capture({
      distinctId: u,
      event: "$screen",
      uuid: detUuid("journey", "screen"),
      properties: { hapsu_step: "all-call-types#3", $screen_name: "홈" },
    });
    client.groupIdentify({
      groupType: "company",
      groupKey: "acme",
      properties: { hapsu_step: "all-call-types#4", name: "Acme" },
    });
    client.alias({ distinctId: u, alias: a });

    await client.flush();
    await client.shutdown();

    const reqs = session.ingest();
    const unknowns = session.unknown();
    unknownReqs.push(...unknowns);

    check("journey: SDK reported no error", errors.length === 0, errors);
    check(
      "journey: every ingest request answered 200 on /i/v1/analytics/events",
      reqs.length > 0 && reqs.every((r) => r.status === 200 && r.path === "/i/v1/analytics/events"),
      reqs.map((r) => [r.path, r.status]),
    );
    check("journey: no unknown requests", unknowns.length === 0, unknowns.length);
    check("journey: zero refused keys", session.proxy.getRefusedKeyCount() === 0);

    reqs.forEach((ex, i) => {
      writeFormat2Fixture(format2Dir, "all-call-types", i + 1, ex);
    });
    writeCallsFile(format2Dir, "all-call-types", callsSpec);

    return {
      requests: reqs.map((r) => `${r.method} ${r.path} (${r.wireEvents.length} events)`),
      headers: reqs.map((r) => Object.keys(r.rawHeaders).sort()),
    };
  } finally {
    await session.close();
  }
}

async function recordRichPayloads(format2Dir, unknownReqs) {
  const out = {};
  const configs = [
    ["rich-plain", { captureCompression: "none", captureAiCompression: "none" }],
    ["rich-default-gzip", {}],
  ];

  for (const [label, opts] of configs) {
    const session = await openStubProxy();
    const errors = [];
    try {
      const client = new PostHog(KEY, {
        host: session.proxy.url,
        flushAt: 50,
        flushInterval: 60_000,
        ...opts,
      });
      client.on("error", (err) => errors.push(String(err)));

      const tag = `node-v1-${label}`;
      const u = `${tag}-user`;
      const a = `${tag}-anon`;

      client.capture({
        distinctId: u,
        event: "order_completed",
        uuid: detUuid(tag, "capture"),
        properties: { amount: 12000, currency: "KRW" },
      });
      client.capture({
        distinctId: u,
        event: "report_exported",
        uuid: detUuid(tag, "groups-session"),
        groups: { company: "acme" },
        properties: { $session_id: `${tag}-sess`, $window_id: `${tag}-win` },
      });
      client.capture({
        distinctId: u,
        event: "결제_완료 🎉",
        uuid: detUuid(tag, "non-ascii"),
        properties: { 상품: "커피", note: "naïve – ✓" },
      });
      client.capture({
        distinctId: u,
        event: "options_lifted",
        uuid: detUuid(tag, "options"),
        properties: { $ignore_sent_at: true, $process_person_profile: false },
      });
      client.setPersonProperties({
        distinctId: u,
        properties: { plan: "pro" },
        propertiesOnce: { first_seen: "2026-12-09" },
      });
      client.identify({
        distinctId: u,
        properties: { $anon_distinct_id: a, $set: { plan: "pro" } },
      });
      client.groupIdentify({
        groupType: "company",
        groupKey: "acme",
        properties: { name: "Acme" },
      });
      client.alias({ distinctId: u, alias: a });
      client.capture({
        distinctId: u,
        event: "$screen",
        uuid: detUuid(tag, "screen"),
        properties: { $screen_name: "홈" },
      });
      client.captureException(new Error("boom"), {
        distinctId: u,
        properties: { source: "contract" },
      });
      client.captureAi({
        distinctId: u,
        event: "$ai_generation",
        uuid: detUuid(tag, "ai"),
        properties: { $ai_model: "m-1", $ai_input_tokens: 12, $ai_output_tokens: 3 },
      });

      await client.flush();
      await client.shutdown();

      const reqs = session.ingest();
      const aux = session.aux();
      const unknowns = session.unknown();
      unknownReqs.push(...unknowns);

      const paths = [...new Set(reqs.map((r) => r.path))].sort();
      const encodings = [...new Set(reqs.map((r) => r.rawHeaders["content-encoding"] ?? "none"))];

      check(`${label}: SDK reported no error`, errors.length === 0, errors);
      check(
        `${label}: every request answered 200`,
        reqs.length >= 2 && reqs.every((r) => r.status === 200),
        reqs.map((r) => [r.path, r.status]),
      );
      check(
        `${label}: uses /i/v1/analytics/events and /i/v1/ai/events`,
        JSON.stringify(paths) === JSON.stringify(["/i/v1/ai/events", "/i/v1/analytics/events"]),
        paths,
      );
      check(`${label}: no aux calls`, aux.length === 0, aux.length);
      check(`${label}: no unknown requests`, unknowns.length === 0, unknowns.length);

      const suffix = label === "rich-plain" ? "plain" : "gzip";
      let analyticsSeq = 0;
      let aiSeq = 0;
      for (const r of reqs) {
        if (r.path === "/i/v1/ai/events") {
          aiSeq += 1;
          writeFormat2Fixture(format2Dir, `ai-batch-rich-${suffix}`, aiSeq, r);
        } else {
          analyticsSeq += 1;
          writeFormat2Fixture(format2Dir, `batch-rich-${suffix}`, analyticsSeq, r);
        }
      }

      out[label] = {
        requests: reqs.map((r) => ({
          path: r.path,
          events: r.wireEvents.length,
          content_encoding: r.rawHeaders["content-encoding"] ?? null,
          wire_bytes: r.rawBody.length,
        })),
        encodings,
      };
    } finally {
      await session.close();
    }
  }
  return out;
}

async function recordAuxCalls(unknownReqs) {
  const session = await openStubProxy();
  try {
    const client = new PostHog(KEY, {
      host: session.proxy.url,
      flushAt: 20,
      flushInterval: 60_000,
    });
    const evalResult = await client.evaluateFlags("flag-user");
    const enabled = evalResult.isEnabled("new-checkout");
    const allFlags = await client.getAllFlags("flag-user");
    await client.shutdown();

    const aux = session.aux();
    const unknowns = session.unknown();
    unknownReqs.push(...unknowns);
    const flagReqs = aux.filter((r) => r.path.startsWith("/flags"));

    check(
      "aux remote flags: every /flags call answered 200",
      flagReqs.length > 0 && flagReqs.every((r) => r.status === 200),
      flagReqs.map((r) => [r.path, r.status]),
    );
    check("aux remote flags: no unknown requests", unknowns.length === 0, unknowns.length);

    return {
      remote_evaluation: {
        isFeatureEnabled: enabled ?? null,
        getAllFlags: allFlags ?? null,
        side_calls: aux.map(
          (r) => `${r.method} ${r.path}${r.query ? `?${r.query}` : ""} -> ${r.status}`,
        ),
      },
    };
  } finally {
    await session.close();
  }
}

async function runSingleFaultCase(spec) {
  const plan = [];
  if (spec.drop) {
    plan.push({
      action: "drop",
      times: spec.mode === "persistent" ? -1 : 1,
      routes: "ingest",
    });
  } else {
    plan.push({
      status: spec.status,
      ...(spec.retryAfter ? { headers: { "retry-after": spec.retryAfter } } : {}),
      body: { error: `stub_fault_${spec.status}` },
      times: spec.mode === "persistent" ? -1 : 1,
      routes: "ingest",
    });
  }

  const session = await openStubProxy(plan);
  const errors = [];
  let raised = null;
  const started = Date.now();
  try {
    const client = new PostHog(KEY, {
      host: session.proxy.url,
      captureCompression: "none",
      flushAt: 10,
      flushInterval: 60_000,
    });
    client.on("error", (err) => {
      errors.push({
        name: err instanceof Error ? err.name : typeof err,
        message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    });

    if (spec.immediate) {
      try {
        await client.captureImmediate({
          distinctId: `${spec.id}-0`,
          event: `fault ${spec.id}`,
          uuid: detUuid("fault", `${spec.id}-0`),
        });
      } catch (err) {
        raised = {
          name: err instanceof Error ? err.name : typeof err,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        };
      }
      await client.shutdown();
    } else {
      for (let i = 0; i < 3; i++) {
        client.capture({
          distinctId: `${spec.id}-${i}`,
          event: `fault ${spec.id}`,
          uuid: detUuid("fault", `${spec.id}-${i}`),
        });
      }
      try {
        await client.flush();
      } catch (err) {
        raised = {
          name: err instanceof Error ? err.name : typeof err,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        };
      }
      await client.shutdown();
    }

    const reqs = session.ingest();
    const aux = session.aux();
    const times = reqs.map((r) => r.startedAt);
    const delays = [];
    for (let i = 1; i < times.length; i++) {
      delays.push(Math.round(((times[i] - times[i - 1]) / 1000) * 100) / 100);
    }
    const statuses = reqs.map((r) => r.status);
    const okCount = statuses.filter((s) => s >= 200 && s < 300).length;
    const reqIds = [
      ...new Set(reqs.map((r) => r.rawHeaders["posthog-request-id"]).filter(Boolean)),
    ];
    const attemptsHeader = reqs.map((r) => r.rawHeaders["posthog-attempt"] ?? null);

    return {
      id: spec.id,
      status: spec.status,
      retry_after: spec.retryAfter ?? null,
      mode: spec.mode,
      immediate: Boolean(spec.immediate),
      attempts: reqs.length,
      statuses,
      delays_s: delays,
      total_s: times.length > 1 ? Math.round(((times.at(-1) - times[0]) / 1000) * 100) / 100 : 0,
      elapsed_ms: Date.now() - started,
      outcome: okCount > 0 ? "delivered" : "dropped",
      same_request_id: reqIds.length <= 1,
      posthog_attempt_headers: attemptsHeader,
      on_error_calls: errors,
      raised_to_caller: raised,
      aux_requests: aux.map((r) => `${r.method} ${r.path}`),
    };
  } finally {
    await session.close();
  }
}

async function measureV1PartialResponses() {
  const u1 = detUuid("v1-resp", "ev1");
  const u2 = detUuid("v1-resp", "ev2");
  const specs = [
    {
      id: "200-empty-results",
      description: "200 {results: {}} (absent UUIDs treated as ok)",
      plan: [{ status: 200, body: { results: {} }, times: 1, routes: "ingest" }],
    },
    {
      id: "200-explicit-ok",
      description: "200 {results: {u1: ok, u2: ok}}",
      plan: [
        {
          status: 200,
          body: { results: { [u1]: { result: "ok" }, [u2]: { result: "ok" } } },
          times: 1,
          routes: "ingest",
        },
      ],
    },
    {
      id: "200-partial-drop",
      description: "200 {results: {u1: ok, u2: drop}} (terminal per-event drop)",
      plan: [
        {
          status: 200,
          body: {
            results: {
              [u1]: { result: "ok" },
              [u2]: { result: "drop", details: "invalid_event" },
            },
          },
          times: 5,
          routes: "ingest",
        },
      ],
    },
    {
      id: "200-partial-retry-transient",
      description: "200 {results: {u1: ok, u2: retry}} then 200 {results: {}}",
      plan: [
        {
          status: 200,
          body: {
            results: {
              [u1]: { result: "ok" },
              [u2]: { result: "retry", details: "not_persisted" },
            },
          },
          times: 1,
          routes: "ingest",
        },
      ],
    },
    {
      id: "200-legacy-v0-body",
      description: "200 {status: 1} (missing results map -> malformed 2xx)",
      plan: [{ status: 200, body: { status: 1 }, times: 5, routes: "ingest" }],
    },
  ];

  const rows = [];
  for (const spec of specs) {
    const session = await openStubProxy(spec.plan);
    const errors = [];
    try {
      const client = new PostHog(KEY, {
        host: session.proxy.url,
        captureCompression: "none",
        flushAt: 10,
        flushInterval: 60_000,
      });
      client.on("error", (err) => {
        errors.push({
          name: err instanceof Error ? err.name : typeof err,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
      });
      client.capture({ distinctId: "u1", event: "ev_one", uuid: u1 });
      client.capture({ distinctId: "u2", event: "ev_two", uuid: u2 });
      await client.flush();
      await client.shutdown();

      const reqs = session.ingest();
      const eventIdsPerAttempt = reqs.map((r) => r.wireEvents.map((e) => e.id).filter(Boolean));
      const reqIds = [
        ...new Set(reqs.map((r) => r.rawHeaders["posthog-request-id"]).filter(Boolean)),
      ];
      const row = {
        id: spec.id,
        description: spec.description,
        attempts: reqs.length,
        statuses: reqs.map((r) => r.status),
        event_ids_per_attempt: eventIdsPerAttempt,
        same_request_id: reqIds.length <= 1,
        posthog_attempt_headers: reqs.map((r) => r.rawHeaders["posthog-attempt"] ?? null),
        on_error_calls: errors,
      };
      rows.push(row);
      console.log(
        `v1-2xx ${spec.id.padEnd(28)} attempts=${row.attempts} event_counts=${JSON.stringify(eventIdsPerAttempt.map((x) => x.length))} on_error=${errors.length}`,
      );
    } finally {
      await session.close();
    }
  }

  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  check(
    "v1-2xx: empty results succeeds with 1 attempt and no error",
    byId["200-empty-results"].attempts === 1 &&
      byId["200-empty-results"].on_error_calls.length === 0,
    byId["200-empty-results"],
  );
  check(
    "v1-2xx: partial retry resends only the retry UUID with same PostHog-Request-Id",
    byId["200-partial-retry-transient"].attempts === 2 &&
      JSON.stringify(byId["200-partial-retry-transient"].event_ids_per_attempt) ===
        JSON.stringify([[u1, u2], [u2]]) &&
      byId["200-partial-retry-transient"].same_request_id,
    byId["200-partial-retry-transient"],
  );
  check(
    "v1-2xx: partial drop is terminal (1 attempt) and invokes on_error",
    byId["200-partial-drop"].attempts === 1 && byId["200-partial-drop"].on_error_calls.length === 1,
    byId["200-partial-drop"],
  );
  check(
    "v1-2xx: legacy {status: 1} body is terminal (1 attempt) and invokes on_error",
    byId["200-legacy-v0-body"].attempts === 1 &&
      byId["200-legacy-v0-body"].on_error_calls.length === 1,
    byId["200-legacy-v0-body"],
  );
  return rows;
}

function summarizeFaults(results) {
  const table = {};
  for (const r of results) {
    if (r.immediate) continue;
    const key = r.status === 0 ? "drop" : `${r.status}${r.retry_after ? "+Retry-After" : ""}`;
    table[key] ??= {};
    table[key][r.mode] = {
      attempts: r.attempts,
      statuses: r.statuses,
      delays_s: r.delays_s,
      total_s: r.total_s,
      outcome: r.outcome,
      same_request_id: r.same_request_id,
      on_error: r.on_error_calls.length,
    };
  }
  return table;
}

function renderMarkdown(mode, table, results, v1Partial, aux) {
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.filter((c) => !c.ok);
  const lines = [
    `# ${PKG_NAME} ${VERSION} (Node Capture v1): stub recording & fault results`,
    "",
    `- **Mode**: \`${mode}\` | **Upstream**: \`stub\` | **Sender**: \`${SENDER_ID}\``,
    `- **Node**: \`${process.version}\` | **Verdict**: **${failed.length === 0 ? "PASS" : "FAIL"}** (${passed}/${checks.length} checks)`,
    "",
    "## Observed retry behavior (queued `flush()`, default config)",
    "",
    "| Status | Persistent attempts | Delays (s) | Outcome | `on_error` | Transient (1x then 200) |",
    "|---|---:|---|---|---:|---|",
  ];
  for (const [key, row] of Object.entries(table)) {
    const p = row.persistent ?? {};
    const t = row.transient ?? {};
    lines.push(
      `| \`${key}\` | ${p.attempts} | ${JSON.stringify(p.delays_s)} | ${p.outcome} | ${p.on_error ?? 0} | ${t.attempts} attempt(s), ${t.outcome} |`,
    );
  }
  if (v1Partial.length > 0) {
    lines.push(
      "",
      "## Capture v1 2xx per-event response handling",
      "",
      "| Case | Attempts | Events per attempt | Same Request-Id | `on_error` |",
      "|---|---:|---|---|---:|",
    );
    for (const r of v1Partial) {
      lines.push(
        `| \`${r.id}\` | ${r.attempts} | ${JSON.stringify(r.event_ids_per_attempt.map((x) => x.length))} | ${r.same_request_id ? "yes" : "no"} | ${r.on_error_calls.length} |`,
      );
    }
  }
  const imm = results.filter((r) => r.immediate);
  if (imm.length > 0) {
    lines.push(
      "",
      "## `captureImmediate()`",
      "",
      "| Status | Attempts | Delays (s) | Raised to caller | `on_error` |",
      "|---|---:|---|---|---:|",
    );
    for (const r of imm) {
      const k = `${r.status}${r.retry_after ? "+Retry-After" : ""}`;
      lines.push(
        `| \`${k}\` | ${r.attempts} | ${JSON.stringify(r.delays_s)} | ${r.raised_to_caller ? r.raised_to_caller.name : "none"} | ${r.on_error_calls.length} |`,
      );
    }
  }
  lines.push("", "## Side calls", "");
  lines.push(`- \`remote_evaluation\`: ${JSON.stringify(aux.remote_evaluation.side_calls)}`);
  if (failed.length > 0) {
    lines.push("", "## Failed checks", "");
    for (const c of failed) {
      lines.push(`- ${c.name}: \`${JSON.stringify(c.detail).slice(0, 300)}\``);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const { mode, outDir } = parseArgs(process.argv.slice(2));
  const format2Dir = path.join(outDir, "fixtures", "posthog", SENDER_ID, VERSION, "recorded");
  const resultsDir = path.join(outDir, "results");
  const unknownReqs = [];

  console.log(`${PKG_NAME} ${VERSION} (${SENDER_ID}): payloads (mode=${mode}, upstream=stub)`);
  const happyPath = {
    all_call_types: await recordAllCallTypesJourney(format2Dir, unknownReqs),
    rich_payloads: await recordRichPayloads(format2Dir, unknownReqs),
  };
  const auxCalls = await recordAuxCalls(unknownReqs);

  let faultResults = [];
  let v1Partial = [];
  let retryTable = {};

  if (mode === "faults") {
    console.log(`${PKG_NAME} ${VERSION} (${SENDER_ID}): fault matrix (parallel)`);
    const specs = [];
    for (const [status, retryAfter] of [
      [400, null],
      [401, null],
      [403, null],
      [404, null],
      [408, null],
      [413, null],
      [415, null],
      [429, "2"],
      [429, null],
      [500, null],
      [503, null],
    ]) {
      const tag = `${status}${retryAfter ? "-ra" : ""}`;
      specs.push({ id: `node-v1-${tag}-persistent`, status, retryAfter, mode: "persistent" });
      specs.push({ id: `node-v1-${tag}-transient`, status, retryAfter, mode: "transient" });
    }
    specs.push({ id: "node-v1-drop-persistent", status: 0, drop: true, mode: "persistent" });
    specs.push({ id: "node-v1-drop-transient", status: 0, drop: true, mode: "transient" });
    for (const [status, retryAfter] of [
      [400, null],
      [401, null],
      [404, null],
      [429, "2"],
      [503, null],
    ]) {
      const tag = `${status}${retryAfter ? "-ra" : ""}`;
      specs.push({
        id: `node-v1-${tag}-immediate`,
        status,
        retryAfter,
        mode: "persistent",
        immediate: true,
      });
    }

    faultResults = await Promise.all(specs.map((spec) => runSingleFaultCase(spec)));
    for (const r of faultResults) {
      check(`${r.id}: no unexpected side calls`, r.aux_requests.length === 0, r.aux_requests);
    }
    retryTable = summarizeFaults(faultResults);
    v1Partial = await measureV1PartialResponses();
  }

  fs.mkdirSync(resultsDir, { recursive: true });
  const failed = checks.filter((c) => !c.ok);
  const reportObj = {
    sdk: PKG_NAME,
    version: VERSION,
    node: process.version,
    mode,
    upstream: "stub",
    sender: SENDER_ID,
    ran_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    verdict: failed.length === 0 ? "PASS" : "FAIL",
    checks_passed: checks.length - failed.length,
    checks_failed: failed.length,
    happy_path: happyPath,
    aux_calls: auxCalls,
    unknown_requests: unknownReqs.map((r) => `${r.method} ${r.path}`),
    retry_table: retryTable,
    fault_scenarios: faultResults,
    v1_2xx_responses: v1Partial,
    coverage: {
      mode,
      upstream: "stub",
      sender: SENDER_ID,
      format2_scenarios: [
        "all-call-types",
        "batch-rich-plain",
        "ai-batch-rich-plain",
        "batch-rich-gzip",
        "ai-batch-rich-gzip",
      ],
      fault_cases_run: faultResults.length,
      v1_2xx_cases_run: v1Partial.length,
    },
    checks,
  };
  const stem = `${PKG_NAME}-${VERSION}`;
  const jsonPath = path.join(resultsDir, `${stem}.json`);
  const mdPath = path.join(resultsDir, `${stem}.md`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(reportObj, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    mdPath,
    renderMarkdown(mode, retryTable, faultResults, v1Partial, auxCalls),
    "utf8",
  );
  console.log(`wrote ${jsonPath}`);
  if (failed.length > 0) {
    console.error(`${failed.length} check(s) failed`);
    process.exitCode = 1;
  }
}

await main();
