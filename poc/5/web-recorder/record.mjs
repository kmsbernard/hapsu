/**
 * Manifest-driven Playwright web SDK recorder (H2b, design §8).
 *
 *   node --experimental-strip-types poc/5/web-recorder/record.mjs
 *        [--protocol P] [--mode payloads|faults] [--profiles desktop,iphone,android]
 *        [--out DIR] [--write-committed]
 *
 * Zero hardcoded protocol names, keys, ports, or stub responses:
 * - Discovers every `web-playwright` sender with `webDriver` from `@hapsu/harness/protocols`.
 * - Binds port 0 for the synthetic page server, collector, and external-network guard so
 *   concurrent runs on one machine never collide.
 * - Uses `manifest.wire.{classify,decode,events,findKeys}` and `findStubResponse` (fail-closed
 *   on any key outside `manifest.wire.fakeKeys` / `harness/credentials.json`).
 * - Supports planned fault statuses (400, 401, 413, 429, 429+Retry-After, 503, drop) for
 *   browser SDK retry tables (`--mode faults`).
 * - Writes Format 2 fixtures, `*.calls.json`, legacy-compatible web recordings, and a unified
 *   report into `--out` (default: per-run temp scratch dir).
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, devices, webkit } from "playwright";
import {
  allCredentialValues,
  bytesToBase64,
  findStubResponse,
} from "../../../harness/core/index.ts";
import credentials from "../../../harness/credentials.json" with { type: "json" };
import { BUILTIN_PROTOCOLS } from "../../../harness/protocols/index.ts";
import pins from "./package.json" with { type: "json" };

const RECORDER_DIR = fileURLToPath(new URL(".", import.meta.url));
const COMMITTED_WEB_OUTPUT = resolve(
  RECORDER_DIR,
  "../../../apps/ingest/test/fixtures/recorded-web",
);

const CAMPAIGN_QUERY =
  "?utm_source=example-source&utm_medium=example-medium&utm_campaign=example-name&utm_term=example-term&utm_content=example-content&extra=keep#fragment";

const ALL_PROFILES = [
  ["desktop", chromium, "Desktop Chrome"],
  ["iphone", webkit, "iPhone 15"],
  ["android", chromium, "Pixel 7"],
];

const RELEVANT_HEADERS = [
  "content-type",
  "content-encoding",
  "authorization",
  "origin",
  "referer",
  "user-agent",
  "access-control-request-method",
  "access-control-request-headers",
  "x-retry-count",
];

const ERROR_CODE_FOR_STATUS = {
  400: "malformed_body",
  401: "unknown_write_key",
  413: "too_many_events",
  429: "rate_limited",
  500: "internal_error",
  503: "send_failed",
};

export function parseWebRecorderArgs(argv) {
  let protocolFilter = null;
  let mode = "payloads";
  let outDir = null;
  let profiles = null;
  let writeCommitted = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--protocol" || arg.startsWith("--protocol=")) {
      protocolFilter = arg === "--protocol" ? argv[++i] : arg.slice("--protocol=".length);
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length);
      if (val !== "payloads" && val !== "faults") {
        throw new Error(`Invalid --mode "${val ?? ""}" (expected: payloads | faults)`);
      }
      mode = val;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = arg === "--out" ? argv[++i] : arg.slice("--out=".length);
      if (!val) throw new Error("--out requires a directory path");
      outDir = resolve(val);
    } else if (arg === "--profiles" || arg.startsWith("--profiles=")) {
      const val = arg === "--profiles" ? argv[++i] : arg.slice("--profiles=".length);
      profiles = (val ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--write-committed") {
      writeCommitted = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!protocolFilter) {
      protocolFilter = arg;
    }
  }
  return { protocolFilter, mode, outDir, profiles, writeCommitted };
}

export function discoverWebSenders(manifests = BUILTIN_PROTOCOLS) {
  const found = [];
  for (const manifest of manifests) {
    for (const sender of manifest.senders) {
      if (sender.runtime === "web-playwright" && sender.webDriver) {
        found.push({ manifest, sender, driver: sender.webDriver });
      }
    }
  }
  return found;
}

/**
 * Takes the next matching planned fault step for a request classification.
 * Exported for unit testing.
 */
export function takePlannedFault(planQueue, routeKind) {
  for (let i = 0; i < planQueue.length; i++) {
    const step = planQueue[i];
    if (step.times === 0) continue;
    if (step.routes === "ingest" && routeKind !== "ingest") continue;
    if (step.times > 0) step.times -= 1;
    if (step.times === 0) planQueue.splice(i, 1);
    return { ...step };
  }
  return null;
}

function makeServer(handler, onError) {
  return createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      onError(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
}

async function listenPort0(srv) {
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind ephemeral TCP port");
  return addr.port;
}

export async function runWebRecorder(options = {}) {
  const allEntries = discoverWebSenders();
  const selectedEntries = options.protocolFilter
    ? allEntries.filter((e) => e.manifest.protocol === options.protocolFilter)
    : allEntries;
  if (selectedEntries.length === 0) {
    throw new Error(
      `No web-playwright manifest matched "${options.protocolFilter ?? "*"}" (available: ${allEntries.map((e) => e.manifest.protocol).join(", ")})`,
    );
  }

  const mode = options.mode ?? "payloads";
  const outDir = options.outDir ?? mkdtempSync(join(tmpdir(), "hapsu-web-record-"));
  const selectedProfiles = options.profiles
    ? ALL_PROFILES.filter(([name]) => options.profiles.includes(name))
    : ALL_PROFILES;

  // Preload static JS assets declared by manifests + shared client.js.
  const files = new Map();
  files.set("/client.js", await readFile(new URL("./client.js", import.meta.url)));
  for (const entry of selectedEntries) {
    for (const [urlPath, relFile] of Object.entries(entry.driver.assets)) {
      if (!files.has(urlPath)) {
        files.set(urlPath, await readFile(new URL(relFile, import.meta.url)));
      }
    }
  }

  let site = "";
  let referringSite = "";
  let capture = "";
  let allowed = new Set();
  let activeManifest = null;
  let activeDriver = null;
  let activeScenario = "";
  let activeRecording = null;
  let activeFaultPlan = [];
  let fatal = null;

  const allowedKeysBase = new Set(allCredentialValues(credentials));

  const pages = makeServer(
    (req, res) => {
      const url = new URL(req.url ?? "/", site);
      if (files.has(url.pathname)) {
        res.writeHead(200, { "content-type": "text/javascript" }).end(files.get(url.pathname));
        return;
      }
      if (url.pathname === "/favicon.ico") return res.writeHead(204).end();
      if (
        ![
          "/automatic",
          "/direct",
          "/campaign",
          "/source",
          "/landing",
          "/second",
          "/fault",
        ].includes(url.pathname)
      ) {
        return res.writeHead(404).end();
      }
      const scriptTags = (activeDriver?.scriptTags ?? [])
        .map((src) => `<script src="${src}"></script>`)
        .join("");
      res
        .writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": `default-src 'none'; script-src 'self'; connect-src ${capture}; img-src 'self'; base-uri 'none'; form-action 'none'`,
        })
        .end(
          `<!doctype html><title>Fixture ${url.pathname}</title>
    <a id="arrival" href="${site}/landing">Visit synthetic site</a>
    <a id="next" href="/second">Second page</a>
    ${scriptTags}<script src="/client.js"></script>`,
        );
    },
    (err) => {
      fatal = err;
    },
  );

  const collector = makeServer(
    async (req, res) => {
      const manifest = activeManifest;
      const url = new URL(req.url ?? "/", capture);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const method = (req.method ?? "GET").toUpperCase();
      const headers = Object.fromEntries(
        RELEVANT_HEADERS.filter((k) => req.headers[k] !== undefined).map((k) => [
          k,
          Array.isArray(req.headers[k]) ? req.headers[k].join(", ") : String(req.headers[k]),
        ]),
      );

      const rawReq = {
        method,
        path: url.pathname,
        query: url.search.slice(1),
        headers,
        body: raw.length > 0 ? new Uint8Array(raw) : null,
      };
      const classification = manifest.wire.classify(rawReq);
      const decoded = await manifest.wire.decode(rawReq);
      const wireEvents =
        classification.kind === "ingest" ? manifest.wire.events(decoded, rawReq) : [];

      // Fail-closed key check (§6.1): refuse any key not listed in manifest fakeKeys / credentials.
      const allowedKeys = new Set([...allowedKeysBase, ...Object.values(manifest.wire.fakeKeys)]);
      const foundKeys = manifest.wire.findKeys(decoded, rawReq);
      const unknownKeys = foundKeys.filter((k) => !allowedKeys.has(k));
      if (unknownKeys.length > 0) {
        fatal = new Error(
          `Refused non-fake key in web recording for ${manifest.protocol} on ${method} ${url.pathname}`,
        );
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "refused_non_fake_key" }));
        return;
      }

      const corsOrigin = req.headers.origin || site;
      const corsHeaders = {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          req.headers["access-control-request-headers"] || "Content-Type, Authorization",
      };

      const planned = takePlannedFault(activeFaultPlan, classification.kind);
      let status;
      let respBody;
      let respHeaders = { ...corsHeaders, "content-type": "application/json" };
      let answeredBy = "stub";

      if (planned?.action === "drop") {
        answeredBy = "drop";
        status = 0;
        respBody = null;
      } else if (planned) {
        answeredBy = "plan";
        status = planned.status ?? 503;
        if (planned.retryAfter !== undefined) {
          respHeaders["retry-after"] = String(planned.retryAfter);
        }
        respBody = planned.body ?? { error: ERROR_CODE_FOR_STATUS[status] ?? "error" };
      } else {
        const stub = findStubResponse(manifest.wire, method, url.pathname);
        if (stub) {
          status = stub.status;
          respBody = stub.body;
          if (stub.headers) {
            respHeaders = { ...respHeaders, ...stub.headers };
          }
        } else {
          status = 404;
          respBody = { error: "stub_unknown_route" };
        }
      }

      activeRecording?.requests.push({
        scenario: activeScenario,
        received_at: new Date().toISOString(),
        t_ms: Date.now() - (activeRecording.started_ms ?? Date.now()),
        route_kind: classification.kind,
        method,
        path: url.pathname,
        query: url.search.slice(1),
        headers,
        raw_body_base64: raw.toString("base64"),
        body_text: decoded.text,
        decoded: decoded.json,
        wire_events: wireEvents,
        answered_by: answeredBy,
        response: { status, headers: respHeaders, body: respBody },
      });

      if (answeredBy === "drop") {
        req.socket.destroy();
        return;
      }

      for (const [k, v] of Object.entries(respHeaders)) {
        res.setHeader(k, v);
      }
      res.writeHead(status);
      if (status === 204) {
        res.end();
      } else {
        res.end(typeof respBody === "string" ? respBody : JSON.stringify(respBody));
      }
    },
    (err) => {
      fatal = err;
    },
  );

  const guard = makeServer(
    (_req, res) => {
      fatal = new Error("Blocked a non-local HTTP request");
      res.writeHead(403).end();
    },
    (err) => {
      fatal = err;
    },
  );
  guard.on("connect", (_req, socket) => {
    fatal = new Error("Blocked a non-local HTTPS request");
    socket.destroy();
  });

  async function runVariant(browser, profile, device, entry, variant) {
    activeManifest = entry.manifest;
    activeDriver = entry.driver;
    activeFaultPlan = [];
    const key = entry.manifest.wire.fakeKeys[entry.sender.id];
    if (!key) {
      throw new Error(`Missing fakeKey for ${entry.manifest.protocol}/${entry.sender.id}`);
    }

    const sdkPkg = entry.sender.package ?? entry.manifest.protocol;
    activeRecording = {
      started_ms: Date.now(),
      recorded: {
        sdk: sdkPkg,
        version: pins.devDependencies?.[sdkPkg] ?? entry.sender.version,
        mode: variant.id,
        profile,
        device,
        engine: browser.browserType().name(),
        browser_version: browser.version(),
      },
      pages: {},
      requests: [],
      calls: [],
    };

    const init = {
      protocol: entry.manifest.protocol,
      capture,
      key,
      batching: variant.batching,
    };
    const arrivals = ["direct", "campaign", "cross-origin"];
    if (variant.automaticArrival) arrivals.unshift("automatic");

    let stepNum = 0;
    for (const arrival of arrivals) {
      const ctx = await browser.newContext({
        ...devices[device],
        locale: "en-US",
        timezoneId: "UTC",
        serviceWorkers: "block",
      });
      ctx.on("request", (req) => {
        if (!allowed.has(new URL(req.url()).origin)) fatal = new Error("External browser request");
      });
      await ctx.exposeBinding("reportBlockedRequest", (_source, uri) => {
        fatal = new Error(`Blocked browser request: ${uri}`);
      });
      await ctx.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) =>
          window.reportBlockedRequest(e.blockedURI),
        );
      });
      const page = await ctx.newPage();
      page.on("pageerror", (error) => {
        fatal = error;
      });

      async function checkpoint(label, action, expectedKind, expectedName = null) {
        activeScenario = label;
        const index = activeRecording.requests.length;
        await action();
        activeRecording.pages[label] = await page.evaluate(() => ({
          url: location.href,
          referrer: document.referrer,
          title: document.title,
        }));
        for (let i = 0; i < 200; i++) {
          if (fatal) throw fatal;
          const matching = activeRecording.requests
            .slice(index)
            .flatMap((r) => r.wire_events ?? [])
            .some(
              (ev) =>
                ev.kind === expectedKind && (expectedName === null || ev.name === expectedName),
            );
          if (matching) return;
          await delay(50);
        }
        throw new Error(
          `Missing ${expectedKind}${expectedName ? `(${expectedName})` : ""} at ${variant.id} / ${profile} / ${label}: ${activeRecording.requests.slice(index).map((r) => r.path)}`,
        );
      }

      async function pageview(name, marker) {
        await page.evaluate(
          async ([n, m]) => {
            await window.actions.page(n, m);
          },
          [name ?? null, marker ?? null],
        );
      }
      async function start(name, marker) {
        await page.waitForFunction(() => typeof window.startRecorder === "function");
        await page.evaluate((opts) => window.startRecorder(opts), {
          ...init,
          automatic: arrival === "automatic",
        });
        if (arrival !== "automatic") await pageview(name, marker);
      }

      try {
        const arrivalMarker = `${variant.id}-${profile}#${++stepNum}`;
        await checkpoint(
          arrival,
          async () => {
            if (arrival === "cross-origin") {
              await page.goto(`${referringSite}/source`);
              await page.locator("#arrival").click();
              await page.waitForURL(`${site}/landing`);
            } else {
              await page.goto(`${site}/${arrival}${arrival === "campaign" ? CAMPAIGN_QUERY : ""}`);
            }
            await start(undefined, arrival === "automatic" ? undefined : arrivalMarker);
          },
          "page",
        );
        if (arrival !== "automatic") {
          activeRecording.calls.push({ marker: arrivalMarker, kind: "page" });
        }
        if (arrival === "campaign") {
          await checkpoint(
            "campaign-identify",
            () =>
              page.evaluate(async () => {
                await window.actions.identify();
              }),
            "identify",
          );
          activeRecording.calls.push({
            kind: "identify",
            user: "synthetic-web-user",
            edge: true,
          });
        }
        if (arrival !== "cross-origin") continue;

        const spaMarker = `${variant.id}-${profile}#${++stepNum}`;
        await checkpoint(
          "spa",
          async () => {
            await page.evaluate(() => {
              history.pushState({}, "", "/spa?step=2#details");
              document.title = "Fixture SPA";
            });
            await pageview("Synthetic SPA", spaMarker);
          },
          "page",
        );
        activeRecording.calls.push({ marker: spaMarker, kind: "page" });

        for (const [label, call, value, kind, expectedName, withMarker, user, edge] of [
          [
            "anonymous-track",
            "track",
            "Synthetic Anonymous",
            "track",
            "Synthetic Anonymous",
            true,
            undefined,
            false,
          ],
          ["identify", "identify", null, "identify", null, false, "synthetic-web-user", true],
          ["group", "group", null, "group", null, false, undefined, false],
          [
            "identified-track",
            "track",
            "Synthetic Identified",
            "track",
            "Synthetic Identified",
            true,
            "synthetic-web-user",
            false,
          ],
        ]) {
          const marker = withMarker ? `${variant.id}-${profile}#${++stepNum}` : undefined;
          await checkpoint(
            label,
            () =>
              page.evaluate(
                async ([c, v, m]) => {
                  await window.actions[c](v, m);
                },
                [call, value, marker ?? null],
              ),
            kind,
            expectedName,
          );
          activeRecording.calls.push({
            ...(marker ? { marker } : {}),
            kind,
            ...(expectedName ? { name: expectedName } : {}),
            ...(user ? { user } : {}),
            ...(edge ? { edge: true } : {}),
          });
        }

        const sameSiteMarker = `${variant.id}-${profile}#${++stepNum}`;
        await checkpoint(
          "same-site",
          async () => {
            await page.locator("#next").click();
            await page.waitForURL(`${site}/second`);
            await start(undefined, sameSiteMarker);
          },
          "page",
        );
        activeRecording.calls.push({ marker: sameSiteMarker, kind: "page" });
        assert.equal(new URL(activeRecording.pages["same-site"].referrer).pathname, "/spa");
      } finally {
        await ctx.close();
      }
      if (fatal) throw fatal;
    }

    assert.equal(new URL(activeRecording.pages["cross-origin"].referrer).hostname, "localhost");
    return activeRecording;
  }

  /** Measures browser SDK retry behavior for planned fault statuses (§8, H2b). */
  async function runFaultProbes(browser, entry, variant) {
    activeManifest = entry.manifest;
    activeDriver = entry.driver;
    const key = entry.manifest.wire.fakeKeys[entry.sender.id];
    const faultCases = [
      { id: `${variant.id}-400`, status: 400, times: -1 },
      { id: `${variant.id}-401`, status: 401, times: -1 },
      { id: `${variant.id}-413`, status: 413, times: -1 },
      { id: `${variant.id}-429`, status: 429, times: -1 },
      { id: `${variant.id}-429-ra`, status: 429, retryAfter: 2, times: -1 },
      { id: `${variant.id}-503`, status: 503, times: -1 },
      { id: `${variant.id}-drop`, action: "drop", status: 0, times: -1 },
    ];
    const scenarios = [];
    for (const fc of faultCases) {
      activeScenario = fc.id;
      activeRecording = { started_ms: Date.now(), requests: [] };
      activeFaultPlan = [
        {
          ...(fc.action === "drop" ? { action: "drop" } : { status: fc.status }),
          ...(fc.retryAfter !== undefined ? { retryAfter: fc.retryAfter } : {}),
          times: fc.times,
          routes: "ingest",
        },
      ];
      const ctx = await browser.newContext({
        ...devices["Desktop Chrome"],
        locale: "en-US",
        timezoneId: "UTC",
        serviceWorkers: "block",
      });
      const page = await ctx.newPage();
      try {
        await page.goto(`${site}/fault`);
        await page.waitForFunction(() => typeof window.startRecorder === "function");
        await page.evaluate((opts) => window.startRecorder(opts), {
          protocol: entry.manifest.protocol,
          capture,
          key,
          batching: variant.batching,
          automatic: false,
        });
        await page.evaluate(async (label) => {
          await window.actions.track(`Fault ${label}`);
        }, fc.id);
        await delay(5000);
      } finally {
        await ctx.close();
      }
      const ingestReqs = activeRecording.requests.filter((r) => r.route_kind === "ingest");
      const times = ingestReqs.map((r) => r.t_ms / 1000);
      const delays = times.slice(1).map((t, i) => Number((t - times[i]).toFixed(2)));
      scenarios.push({
        id: fc.id,
        protocol: entry.manifest.protocol,
        variant: variant.id,
        status: fc.status,
        retry_after: fc.retryAfter ?? null,
        action: fc.action ?? "answer",
        attempts: ingestReqs.length,
        statuses: ingestReqs.map((r) => r.response.status),
        delays_s: delays,
      });
    }
    return scenarios;
  }

  const recordings = [];
  const faultScenarios = [];
  try {
    const pagesPort = await listenPort0(pages);
    const collectorPort = await listenPort0(collector);
    const guardPort = await listenPort0(guard);
    site = `http://127.0.0.1:${pagesPort}`;
    referringSite = `http://localhost:${pagesPort}`;
    capture = `http://127.0.0.1:${collectorPort}`;
    allowed = new Set([site, referringSite, capture]);

    for (const [profile, engine, device] of selectedProfiles) {
      const browser = await engine.launch({
        proxy: { server: `http://127.0.0.1:${guardPort}`, bypass: "localhost,127.0.0.1" },
      });
      try {
        for (const entry of selectedEntries) {
          for (const variant of entry.driver.variants) {
            const data = await runVariant(browser, profile, device, entry, variant);
            recordings.push({ entry, variant, profile, data });
            console.log(
              `${variant.id} ${device} ${browser.version()} — ${data.requests.length} requests`,
            );
            if (mode === "faults" && profile === "desktop") {
              const faults = await runFaultProbes(browser, entry, variant);
              faultScenarios.push(...faults);
            }
          }
        }
      } finally {
        await browser.close();
      }
    }
    if (fatal) throw fatal;

    // Write Format 2 fixtures + calls.json + legacy-compatible web JSONs into scratch outDir.
    const legacyOutDir = options.writeCommitted ? COMMITTED_WEB_OUTPUT : join(outDir, "legacy-web");
    await mkdir(legacyOutDir, { recursive: true });

    const summaries = [];
    const unknownRequests = [];
    for (const { entry, variant, profile, data } of recordings) {
      const legacyFile = `${variant.id}-${profile}.json`;
      const legacyPayload = {
        recorded: data.recorded,
        pages: data.pages,
        requests: data.requests.map((r) => ({
          scenario: r.scenario,
          method: r.method,
          path: r.path,
          query: r.query,
          headers: r.headers,
          raw_body_base64: r.raw_body_base64,
          decoded: r.decoded,
        })),
      };
      await writeFile(
        join(legacyOutDir, legacyFile),
        `${JSON.stringify(legacyPayload, null, 2)}\n`,
      );

      // Write Format 2 files per request + sibling .calls.json in scratch dir.
      const f2Dir = join(
        outDir,
        "fixtures",
        entry.manifest.protocol,
        entry.sender.id,
        entry.sender.version,
        "recorded",
      );
      await mkdir(f2Dir, { recursive: true });
      const scenarioSlug = `${variant.id}-${profile}`;
      for (let i = 0; i < data.requests.length; i++) {
        const r = data.requests[i];
        if (r.route_kind === "unknown") {
          unknownRequests.push(`${entry.manifest.protocol}:${r.method} ${r.path}`);
        }
        const f2 = {
          format: 2,
          scenario: scenarioSlug,
          seq: i + 1,
          origin: "recorded",
          upstream: "stub",
          sender: {
            id: entry.sender.id,
            package: entry.sender.package,
            version: data.recorded.version,
            device: `${data.recorded.device} (${data.recorded.engine} ${data.recorded.browser_version})`,
          },
          received_at: r.received_at,
          client_ip: "192.0.2.10",
          request: {
            method: r.method,
            path: r.path,
            query: r.query,
            headers: r.headers,
            body_base64: r.raw_body_base64 ?? bytesToBase64(new Uint8Array(0)),
            body_text: r.body_text,
          },
          response: r.response,
        };
        await writeFile(
          join(f2Dir, `${scenarioSlug}-${String(i + 1).padStart(2, "0")}.json`),
          `${JSON.stringify(f2, null, 2)}\n`,
        );
      }
      await writeFile(
        join(f2Dir, `${scenarioSlug}.calls.json`),
        `${JSON.stringify({ calls: data.calls }, null, 2)}\n`,
      );

      const routes = {};
      for (const req of data.requests) {
        const route = `${req.method} ${req.path}`;
        routes[route] = (routes[route] ?? 0) + 1;
      }
      summaries.push({
        fixture: legacyFile,
        ...data.recorded,
        requests: data.requests.length,
        routes,
        events: data.requests.flatMap((r) => r.wire_events ?? []).length,
        scenarios_with_events: new Set(
          data.requests.filter((r) => (r.wire_events?.length ?? 0) > 0).map((r) => r.scenario),
        ).size,
      });
    }

    const retryTable = {};
    for (const f of faultScenarios) {
      const key =
        f.action === "drop" ? "drop" : `${f.status}${f.retry_after ? "+Retry-After" : ""}`;
      retryTable[`${f.variant}:${key}`] = {
        attempts: f.attempts,
        statuses: f.statuses,
        delays_s: f.delays_s,
      };
    }

    const report = {
      verdict: "PASS",
      mode,
      happy_path: { recordings: summaries },
      aux_calls: {},
      unknown_requests: unknownRequests,
      retry_table: retryTable,
      fault_scenarios: faultScenarios,
      differences_from_responses_ts: [],
      coverage: {
        protocols: [...new Set(selectedEntries.map((e) => e.manifest.protocol))],
        profiles: selectedProfiles.map(([p]) => p),
        recordings: summaries.length,
        fault_scenarios: faultScenarios.length,
      },
      recordings: summaries,
    };

    const reportPath = options.writeCommitted
      ? join(RECORDER_DIR, "report.json")
      : join(outDir, "report.json");
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`web-recorder: wrote ${summaries.length} recording(s) to ${outDir}`);
    return { outDir, reportPath, report };
  } finally {
    for (const srv of [pages, collector, guard]) srv.close();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const parsed = parseWebRecorderArgs(process.argv.slice(2));
  await runWebRecorder(parsed);
}
