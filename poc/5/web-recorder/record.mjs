import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { chromium, devices, webkit } from "playwright";
import pins from "./package.json" with { type: "json" };

const site = "http://127.0.0.1:18765";
const referringSite = "http://localhost:18765";
const capture = "http://127.0.0.1:18766";
const allowed = new Set([site, referringSite, capture]);
const query =
  "?utm_source=example-source&utm_medium=example-medium&utm_campaign=example-name&utm_term=example-term&utm_content=example-content&extra=keep#fragment";
const modes = ["posthog", "posthog-batching", "segment", "segment-batching"];
const profiles = [
  ["desktop", chromium, "Desktop Chrome"],
  ["iphone", webkit, "iPhone 15"],
  ["android", chromium, "Pixel 7"],
];
const settings = { integrations: { "Segment.io": {} } };
const config = {
  supportedCompression: ["gzip", "gzip-js"],
  hasFeatureFlags: false,
  sessionRecording: false,
  surveys: false,
};
const output = new URL("../../../apps/ingest/test/fixtures/recorded-web/", import.meta.url);
const assets = {
  "/client.js": "./client.js",
  "/posthog.mjs": "./node_modules/posthog-js/dist/module.mjs",
  "/segment.js": "./node_modules/@segment/analytics-next/dist/umd/index.js",
};
const keys = {
  posthog: "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00",
  segment: "FAKE_WRITE_KEY_rn",
};
const files = new Map();
for (const [path, file] of Object.entries(assets)) {
  files.set(path, await readFile(new URL(file, import.meta.url)));
}

let recording;
let scenario;
let protocol;
let fatal;
function server(handler) {
  return createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      fatal = error;
      res.writeHead(500).end();
    });
  });
}

const pages = server((req, res) => {
  const url = new URL(req.url, site);
  if (files.has(url.pathname)) {
    res.writeHead(200, { "content-type": "text/javascript" }).end(files.get(url.pathname));
    return;
  }
  if (url.pathname === "/favicon.ico") return res.writeHead(204).end();
  if (
    !["/automatic", "/direct", "/campaign", "/source", "/landing", "/second"].includes(url.pathname)
  )
    return res.writeHead(404).end();
  const script = protocol === "segment" ? '<script src="/segment.js"></script>' : "";
  res
    .writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'self'; connect-src ${capture}; img-src 'self'; base-uri 'none'; form-action 'none'`,
    })
    .end(
      `<!doctype html><title>Fixture ${url.pathname}</title>
    <a id="arrival" href="${site}/landing">Visit synthetic site</a>
    <a id="next" href="/second">Second page</a>
    ${script}<script src="/client.js"></script>`,
    );
});

function decode(raw, url) {
  if (raw.length === 0) return null;
  if (raw[0] === 0x1f && raw[1] === 0x8b) return JSON.parse(gunzipSync(raw));
  const text = raw.toString("utf8");
  if (text.startsWith("data=")) {
    return JSON.parse(Buffer.from(new URLSearchParams(text).get("data"), "base64"));
  }
  if (url.searchParams.get("compression") === "base64")
    return JSON.parse(Buffer.from(text, "base64"));
  return JSON.parse(text);
}
const relevantHeaders = [
  "content-type",
  "content-encoding",
  "authorization",
  "origin",
  "referer",
  "access-control-request-method",
  "access-control-request-headers",
  "x-retry-count",
];
const collector = server(async (req, res) => {
  const url = new URL(req.url, capture);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  recording.requests.push({
    scenario,
    method: req.method,
    path: url.pathname,
    query: url.search.slice(1),
    headers: Object.fromEntries(
      relevantHeaders.filter((k) => req.headers[k] !== undefined).map((k) => [k, req.headers[k]]),
    ),
    raw_body_base64: raw.toString("base64"),
    decoded: decode(raw, url),
  });
  res.setHeader("Access-Control-Allow-Origin", site);
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    req.headers["access-control-request-headers"] || "Content-Type, Authorization",
  );
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (url.pathname.endsWith("/settings")) return res.end(JSON.stringify(settings));
  if (url.pathname.endsWith("/config")) return res.end(JSON.stringify(config));
  if (url.pathname.startsWith("/flags")) return res.end(JSON.stringify({ flags: {}, ...config }));
  res.end(JSON.stringify(protocol === "posthog" ? { status: 1 } : { success: true }));
});

function events(request) {
  if (request.method !== "POST" || request.path.startsWith("/flags")) return [];
  const data = request.decoded;
  return Array.isArray(data) ? data : (data?.batch ?? [data]);
}

async function run(browser, profile, device, mode) {
  protocol = mode.startsWith("segment") ? "segment" : "posthog";
  const sdk = protocol === "posthog" ? "posthog-js" : "@segment/analytics-next";
  recording = {
    recorded: {
      sdk,
      version: pins.devDependencies[sdk],
      mode,
      profile,
      device,
      engine: browser.browserType().name(),
      browser_version: browser.version(),
    },
    pages: {},
    requests: [],
  };
  const init = { protocol, capture, key: keys[protocol], batching: mode.endsWith("-batching") };
  const arrivals = ["direct", "campaign", "cross-origin"];
  if (mode === "posthog") arrivals.unshift("automatic");
  for (const arrival of arrivals) {
    const ctx = await browser.newContext({
      ...devices[device],
      locale: "en-US",
      timezoneId: "UTC",
      serviceWorkers: "block",
    });
    // Request interception can silently answer CORS preflights. Observe passively; CSP
    // and the rejecting loopback proxy enforce the network boundary before transmission.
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
    async function checkpoint(label, action, expected) {
      scenario = label;
      const index = recording.requests.length;
      await action();
      recording.pages[label] = await page.evaluate(() => ({
        url: location.href,
        referrer: document.referrer,
        title: document.title,
      }));
      for (let i = 0; i < 200; i++) {
        if (fatal) throw fatal;
        if (
          recording.requests
            .slice(index)
            .flatMap(events)
            .some((e) => (e.event ?? e.type) === expected)
        )
          return;
        await delay(50);
      }
      throw new Error(
        `Missing ${expected} at ${mode} / ${profile} / ${label}: ${recording.requests.slice(index).map((r) => r.path)}`,
      );
    }
    const pageEvent = protocol === "posthog" ? "$pageview" : "page";
    async function pageview(name) {
      await page.evaluate(async (name) => {
        await window.actions.page(name);
      }, name);
    }
    async function start(name) {
      await page.waitForFunction(() => typeof window.startRecorder === "function");
      await page.evaluate((options) => window.startRecorder(options), {
        ...init,
        automatic: arrival === "automatic",
      });
      if (arrival !== "automatic") await pageview(name);
    }
    try {
      await checkpoint(
        arrival,
        async () => {
          if (arrival === "cross-origin") {
            await page.goto(`${referringSite}/source`);
            await page.locator("#arrival").click();
            await page.waitForURL(`${site}/landing`);
          } else {
            await page.goto(`${site}/${arrival}${arrival === "campaign" ? query : ""}`);
          }
          await start();
        },
        pageEvent,
      );
      if (arrival === "campaign") {
        await checkpoint(
          "campaign-identify",
          () =>
            page.evaluate(async () => {
              await window.actions.identify();
            }),
          protocol === "posthog" ? "$identify" : "identify",
        );
      }
      if (arrival !== "cross-origin") continue;
      await checkpoint(
        "spa",
        async () => {
          await page.evaluate(() => {
            history.pushState({}, "", "/spa?step=2#details");
            document.title = "Fixture SPA";
          });
          await pageview("Synthetic SPA");
        },
        pageEvent,
      );
      for (const [label, call, value, event] of [
        ["anonymous-track", "track", "Synthetic Anonymous", "Synthetic Anonymous"],
        ["identify", "identify", null, protocol === "posthog" ? "$identify" : "identify"],
        ["group", "group", null, protocol === "posthog" ? "$groupidentify" : "group"],
        ["identified-track", "track", "Synthetic Identified", "Synthetic Identified"],
      ]) {
        await checkpoint(
          label,
          () =>
            page.evaluate(
              async ([call, value]) => {
                await window.actions[call](value);
              },
              [call, value],
            ),
          event,
        );
      }
      await checkpoint(
        "same-site",
        async () => {
          await page.locator("#next").click();
          await page.waitForURL(`${site}/second`);
          await start();
        },
        pageEvent,
      );
      assert.equal(new URL(recording.pages["same-site"].referrer).pathname, "/spa");
    } finally {
      await ctx.close();
    }
    if (fatal) throw fatal;
  }
  assert.equal(new URL(recording.pages["cross-origin"].referrer).hostname, "localhost");
  return recording;
}

const guard = server((_req, res) => {
  fatal = new Error("Blocked a non-local HTTP request");
  res.writeHead(403).end();
});
guard.on("connect", (_req, socket) => {
  fatal = new Error("Blocked a non-local HTTPS request");
  socket.destroy();
});

function summarize([fixture, { recorded, requests }]) {
  const routes = {};
  for (const req of requests) {
    const route = `${req.method} ${req.path}`;
    routes[route] = (routes[route] ?? 0) + 1;
  }
  return {
    fixture,
    ...recorded,
    requests: requests.length,
    routes,
    events: requests.flatMap(events).length,
    scenarios_with_events: new Set(
      requests.filter((req) => events(req).length).map((req) => req.scenario),
    ).size,
  };
}

const results = [];
try {
  for (const [srv, port] of [
    [pages, 18765],
    [collector, 18766],
    [guard, 18767],
  ]) {
    srv.listen(port, "127.0.0.1");
    await once(srv, "listening");
  }
  for (const [profile, engine, device] of profiles) {
    const browser = await engine.launch({
      proxy: { server: "http://127.0.0.1:18767", bypass: "localhost,127.0.0.1" },
    });
    try {
      for (const mode of modes) {
        const data = await run(browser, profile, device, mode);
        results.push([`${mode}-${profile}.json`, data]);
        console.log(`${mode} ${device} ${browser.version()} — ${data.requests.length} requests`);
      }
    } finally {
      await browser.close();
    }
  }
  if (fatal) throw fatal;
  await mkdir(output, { recursive: true });
  for (const [name, data] of results)
    await writeFile(new URL(name, output), `${JSON.stringify(data, null, 2)}\n`);
  const report = {
    verdict: "all_browser_recordings_completed",
    transport_and_mapping_verdicts: "report.md",
    recordings: results.map(summarize),
  };
  await writeFile(
    new URL("./report.json", import.meta.url),
    `${JSON.stringify(report, null, 2)}\n`,
  );
} finally {
  for (const srv of [pages, collector, guard]) srv.close();
}
