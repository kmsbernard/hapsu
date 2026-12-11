/**
 * Manifest-driven Playwright web SDK recorder (H2b, design §8).
 *
 *   node --experimental-strip-types harness/recorders/web/record.mjs
 *        [--protocol P] [--mode payloads|faults] [--profiles desktop,iphone,android]
 *        [--out DIR] [--write-committed]
 *
 * Zero hardcoded protocol names, keys, ports, or stub responses:
 * - Discovers every `web-playwright` sender with `webDriver` from `@hapsu/harness/protocols`.
 * - Binds port 0 for the synthetic page server, collector, and external-network guard so
 *   concurrent runs on one machine never collide.
 * - Delegates collection to the unified `createRecorderProxy` (`harness/cli/recorder-proxy.ts`),
 *   which enforces fail-closed keys, manifest classification/decoding, CORS headers, planned
 *   faults, and stub responses.
 * - Supports planned fault statuses (400, 401, 413, 429, 429+Retry-After, 503, drop) for
 *   browser SDK retry tables (`--mode faults`).
 * - Writes Format 2 fixtures, `*.calls.json`, and a unified report into `--out` (default: per-run
 *   temp scratch dir; pass `--write-committed` to write Format 2 fixtures under `fixtures/`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, devices, webkit } from "playwright";
import { createRecorderProxy } from "../../../harness/cli/recorder-proxy.ts";
import { allCredentialValues, bytesToBase64 } from "../../../harness/core/index.ts";
import credentials from "../../../harness/credentials.json" with { type: "json" };
import {
  discoverWebSenders,
  parseWebRecorderArgs,
  reconcileWebJourneyFiles,
  takePlannedFault,
} from "./helpers.mjs";
import pins from "./package.json" with { type: "json" };

export { discoverWebSenders, parseWebRecorderArgs, reconcileWebJourneyFiles, takePlannedFault };

const RECORDER_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(RECORDER_DIR, "../../..");
const COMMITTED_FIXTURES_ROOT = resolve(REPO_ROOT, "fixtures");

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
  const assetsBaseDir = options.assetsRoot ? resolve(options.assetsRoot) : RECORDER_DIR;
  const files = new Map();
  files.set("/client.js", await readFile(new URL("./client.js", import.meta.url)));
  for (const entry of selectedEntries) {
    for (const [urlPath, relFile] of Object.entries(entry.driver.assets)) {
      if (!files.has(urlPath)) {
        files.set(urlPath, await readFile(resolve(assetsBaseDir, relFile)));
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
  let fatal = null;
  let collectorProxy = null;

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
    collectorProxy.setManifests([entry.manifest]);
    collectorProxy.setPlan([]);
    const key = entry.manifest.wire.fakeKeys[entry.sender.id];
    if (!key) {
      throw new Error(`Missing fakeKey for ${entry.manifest.protocol}/${entry.sender.id}`);
    }

    const sdkPkg = entry.sender.package ?? entry.manifest.protocol;
    const effectiveVersion =
      options.sdkVersion ?? pins.devDependencies?.[sdkPkg] ?? entry.sender.version;
    activeRecording = {
      started_ms: Date.now(),
      recorded: {
        sdk: sdkPkg,
        version: effectiveVersion,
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
        if (arrival === "direct" && (await page.evaluate(() => Boolean(window.actions.alias)))) {
          const alias = "synthetic-web-alias";
          const previousId = "synthetic-web-original";
          await checkpoint(
            "direct-alias",
            () => page.evaluate(([a, p]) => window.actions.alias(a, p), [alias, previousId]),
            "alias",
          );
          activeRecording.calls.push({
            kind: "alias",
            user: previousId,
            previousId,
            properties: { alias },
          });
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
        if (await page.evaluate(() => Boolean(window.actions.trackBeforePageHide))) {
          const name = "Synthetic Page Hide";
          const marker = `${variant.id}-${profile}#${++stepNum}`;
          const first = activeRecording.requests.length;
          await checkpoint(
            "page-hide",
            async () => {
              await page.evaluate(
                async ([n, m]) => {
                  const sendBeacon = navigator.sendBeacon.bind(navigator);
                  navigator.sendBeacon = (url, data) => {
                    const queued = sendBeacon(url, data);
                    if (queued) sessionStorage.setItem("hapsu:queued-beacon", String(url));
                    return queued;
                  };
                  await window.actions.trackBeforePageHide(n, m);
                  location.assign("/direct");
                },
                [name, marker],
              );
              await page.waitForURL(`${site}/direct`);
            },
            "track",
            name,
          );
          assert.ok(
            activeRecording.requests
              .slice(first)
              .some(
                (r) =>
                  r.headers["content-type"]?.startsWith("text/plain") &&
                  r.wire_events.some((e) => e.name === name),
              ),
            "missing page-hide beacon with a text/plain body",
          );
          const queuedUrl = await page.evaluate(() =>
            sessionStorage.getItem("hapsu:queued-beacon"),
          );
          assert.equal(new URL(queuedUrl).origin, capture);
          activeRecording.calls.push({ marker, kind: "track", name, user: "synthetic-web-user" });
        }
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
    collectorProxy.setManifests([entry.manifest]);
    const key = entry.manifest.wire.fakeKeys[entry.sender.id];
    const faultCases = [
      {
        id: `${variant.id}-200-status-0`,
        caseKey: "200-status-0",
        status: 200,
        body: { status: 0, error: "invalid token" },
        times: -1,
      },
      { id: `${variant.id}-400`, status: 400, times: -1 },
      { id: `${variant.id}-401`, status: 401, times: -1 },
      { id: `${variant.id}-413`, status: 413, times: -1 },
      ...(variant.batching
        ? [
            {
              id: `${variant.id}-413-batch`,
              caseKey: "413-batch",
              status: 413,
              events: 2,
              times: -1,
            },
          ]
        : []),
      { id: `${variant.id}-429`, status: 429, times: -1 },
      { id: `${variant.id}-429-ra`, status: 429, retryAfter: 2, times: -1 },
      { id: `${variant.id}-503`, status: 503, times: -1 },
      { id: `${variant.id}-drop`, action: "drop", status: 0, times: -1 },
    ];
    const scenarios = [];
    const plans = faultCases.flatMap((fc) => [fc, { ...fc, id: `${fc.id}-first-only`, times: 1 }]);
    for (const fc of plans) {
      activeScenario = fc.id;
      activeRecording = { started_ms: Date.now(), requests: [] };
      const plannedBody = fc.body ?? { error: ERROR_CODE_FOR_STATUS[fc.status] ?? "error" };
      collectorProxy.setPlan([
        {
          ...(fc.action === "drop" ? { action: "drop" } : { status: fc.status }),
          ...(fc.retryAfter !== undefined
            ? { headers: { "retry-after": String(fc.retryAfter) } }
            : {}),
          body: plannedBody,
          times: fc.times,
          routes: "ingest",
        },
      ]);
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
        await page.evaluate(
          async ([label, count]) => {
            for (let i = 0; i < count; i++) {
              await window.actions.track(count > 1 ? `Fault ${label} #${i + 1}` : `Fault ${label}`);
            }
          },
          [fc.id, fc.events ?? 1],
        );
        await delay(5000);
      } finally {
        await ctx.close();
      }
      const ingestReqs = activeRecording.requests.filter((r) => r.route_kind === "ingest");
      assert.equal(
        ingestReqs[0]?.response.status,
        fc.status,
        `Missing fault response for ${fc.id}`,
      );
      const times = ingestReqs.map((r) => r.t_ms / 1000);
      const delays = times.slice(1).map((t, i) => Number((t - times[i]).toFixed(2)));
      scenarios.push({
        id: fc.id,
        ...(fc.caseKey ? { case_key: fc.caseKey } : {}),
        protocol: entry.manifest.protocol,
        variant: variant.id,
        planned_attempts: fc.times,
        status: fc.status,
        ...(fc.body !== undefined ? { planned_body: fc.body } : {}),
        ...(fc.events !== undefined ? { planned_events: fc.events } : {}),
        retry_after: fc.retryAfter ?? null,
        action: fc.action ?? "answer",
        attempts: ingestReqs.length,
        statuses: ingestReqs.map((r) => r.response.status),
        ...(fc.events !== undefined
          ? { event_counts: ingestReqs.map((r) => (r.wire_events ?? []).length) }
          : {}),
        delays_s: delays,
      });
    }
    return scenarios;
  }

  const recordings = [];
  const faultScenarios = [];
  try {
    const pagesPort = await listenPort0(pages);
    const guardPort = await listenPort0(guard);
    site = `http://127.0.0.1:${pagesPort}`;
    referringSite = `http://localhost:${pagesPort}`;
    collectorProxy = await createRecorderProxy({
      manifests: selectedEntries[0] ? [selectedEntries[0].manifest] : [],
      upstream: "stub",
      extraAllowedKeys: allCredentialValues(credentials),
      responseHeaders: (req) => ({
        "access-control-allow-origin": req.headers.origin || site,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          req.headers["access-control-request-headers"] || "Content-Type, Authorization",
      }),
      onRefusedKey: ({ method, path, protocol }) => {
        fatal = new Error(
          `Refused non-fake key in web recording for ${protocol ?? activeManifest?.protocol ?? "unknown"} on ${method} ${path}`,
        );
      },
      onError: (err) => {
        fatal = err;
      },
      onExchange: (ex) => {
        const headers = Object.fromEntries(
          RELEVANT_HEADERS.filter((k) => ex.rawHeaders[k] !== undefined).map((k) => [
            k,
            ex.rawHeaders[k],
          ]),
        );
        activeRecording?.requests.push({
          scenario: activeScenario,
          received_at: new Date(ex.startedAt).toISOString(),
          t_ms: ex.startedAt - (activeRecording.started_ms ?? ex.startedAt),
          route_kind: ex.routeKind,
          method: ex.method,
          path: ex.path,
          query: ex.query,
          headers,
          raw_body_base64: ex.rawBody.toString("base64"),
          body_text: ex.decoded.text,
          decoded: ex.decoded.json,
          wire_events: ex.wireEvents,
          answered_by: ex.answeredBy,
          response: {
            status: ex.status,
            headers: ex.responseHeaders,
            body: ex.responseBody,
          },
        });
      },
    });
    capture = collectorProxy.url;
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

    // Write Format 2 fixtures + calls.json + meta.json into scratch outDir (or committed fixtures/).
    const fixturesRoot = options.writeCommitted
      ? COMMITTED_FIXTURES_ROOT
      : join(outDir, "fixtures");

    const summaries = [];
    const unknownRequests = [];
    const allWrittenFiles = [];
    const allStaleRows = [];
    for (const { entry, variant, profile, data } of recordings) {
      const f2Dir = join(
        fixturesRoot,
        entry.manifest.protocol,
        entry.sender.id,
        options.sdkVersion ?? entry.sender.version,
        "recorded",
      );
      await mkdir(f2Dir, { recursive: true });
      const scenarioSlug = `${variant.id}-${profile}`;
      const journeyFiles = {};
      const checkpoints = {};
      for (let i = 0; i < data.requests.length; i++) {
        const r = data.requests[i];
        const seqPadded = String(i + 1).padStart(2, "0");
        checkpoints[seqPadded] = r.scenario;
        const isUnknown = r.route_kind === "unknown";
        if (isUnknown) {
          unknownRequests.push(`${entry.manifest.protocol}:${r.method} ${r.path}`);
        }
        // Fail-closed redaction for unknown routes (N3, N24): drop authorization, query & body.
        const savedHeaders = isUnknown
          ? Object.fromEntries(
              Object.entries(r.headers).filter(([k]) => k.toLowerCase() !== "authorization"),
            )
          : r.headers;
        const f2 = {
          format: 2,
          scenario: scenarioSlug,
          seq: i + 1,
          origin: "recorded",
          upstream: "stub",
          sender: isUnknown
            ? { id: "unknown", version: "0.0.0" }
            : {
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
            query: isUnknown ? "" : r.query,
            headers: savedHeaders,
            body_base64: isUnknown ? "" : (r.raw_body_base64 ?? bytesToBase64(new Uint8Array(0))),
            body_text: isUnknown ? null : r.body_text,
          },
          response: r.response,
        };
        journeyFiles[`${scenarioSlug}-${seqPadded}.json`] = `${JSON.stringify(f2, null, 2)}\n`;
      }
      journeyFiles[`${scenarioSlug}.calls.json`] =
        `${JSON.stringify({ calls: data.calls }, null, 2)}\n`;
      journeyFiles[`${scenarioSlug}.meta.json`] = `${JSON.stringify(
        {
          mode: variant.id,
          profile,
          sdk: data.recorded.sdk,
          version: data.recorded.version,
          pages: data.pages,
          checkpoints,
        },
        null,
        2,
      )}\n`;

      const reconciled = await reconcileWebJourneyFiles(f2Dir, scenarioSlug, journeyFiles);
      allWrittenFiles.push(...reconciled.writtenFiles);
      allStaleRows.push(...reconciled.staleRowsFiles);

      const routes = {};
      for (const req of data.requests) {
        const route = `${req.method} ${req.path}`;
        routes[route] = (routes[route] ?? 0) + 1;
      }
      summaries.push({
        scenario: scenarioSlug,
        ...data.recorded,
        requests: data.requests.length,
        routes,
        events: data.requests.flatMap((r) => r.wire_events ?? []).length,
        scenarios_with_events: new Set(
          data.requests.filter((r) => (r.wire_events?.length ?? 0) > 0).map((r) => r.scenario),
        ).size,
      });
    }

    if (allStaleRows.length > 0) {
      console.warn(
        `web-recorder: ${allStaleRows.length} stale golden .rows.json file(s) remain after shorter recording (review & update via \`pnpm harness rows update\`):\n${allStaleRows.map((p) => `  - ${p}`).join("\n")}`,
      );
    }

    // Format ONLY the files written by this run (never mutate unrelated committed fixtures).
    const biomeBin = join(REPO_ROOT, "node_modules", ".bin", "biome");
    if (allWrittenFiles.length > 0 && existsSync(biomeBin)) {
      spawnSync(biomeBin, ["format", "--write", ...allWrittenFiles], { stdio: "ignore" });
    }

    const retryTable = {};
    for (const f of faultScenarios) {
      const key =
        f.case_key ??
        (f.action === "drop" ? "drop" : `${f.status}${f.retry_after ? "+Retry-After" : ""}`);
      retryTable[`${f.variant}:${key}${f.planned_attempts === 1 ? ":first-only" : ""}`] = {
        attempts: f.attempts,
        statuses: f.statuses,
        delays_s: f.delays_s,
        ...(f.event_counts ? { event_counts: f.event_counts } : {}),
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
    try {
      await collectorProxy?.close();
    } finally {
      for (const srv of [pages, guard]) srv.close();
    }
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const parsed = parseWebRecorderArgs(process.argv.slice(2));
  await runWebRecorder(parsed);
}
