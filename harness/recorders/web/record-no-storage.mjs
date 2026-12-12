/**
 * No-storage and consent-exempt web SDK recorder (#252).
 *
 *   node --experimental-strip-types harness/recorders/web/record-no-storage.mjs [--out DIR] [--write-committed]
 *
 * Drives each web SDK, in Desktop Chrome, in a configuration that keeps no identity in the browser:
 * mixpanel-browser `consent_mode: 'exempt'` before and after `opt_in_tracking()`, mixpanel-browser
 * `disable_persistence: true`, @segment/analytics-next `disableClientPersistence: true`, and
 * posthog-js (the `posthog-js-current` alias) `persistence: 'memory'`. Each scenario reloads the
 * page to show what a returning visitor sends. Every request goes to the loopback stub collector
 * from `createRecorderProxy`; any other network request fails the run, as in record.mjs. Writes one
 * Format 2 fixture per request plus `<scenario>.meta.json` (step per request, SDK identity state and
 * browser storage after each step, and console warnings) under
 * `fixtures/<protocol>/web/<version>/recorded-no-storage/` with `--write-committed`, else a scratch
 * directory.
 */
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, devices } from "playwright";
import { createRecorderProxy } from "../../../harness/cli/recorder-proxy.ts";
import { allCredentialValues } from "../../../harness/core/index.ts";
import credentials from "../../../harness/credentials.json" with { type: "json" };
import { discoverWebSenders } from "./helpers.mjs";
import pins from "./package.json" with { type: "json" };

const RECORDER_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(RECORDER_DIR, "../../..");
const DEVICE = "Desktop Chrome";
const RELEVANT_HEADERS = ["content-type", "content-encoding", "origin", "referer", "user-agent"];

const PACKAGES = {
  mixpanel: ["mixpanel-browser", "mixpanel-browser"],
  segment: ["@segment/analytics-next", "@segment/analytics-next"],
  posthog: ["posthog-js", "posthog-js-current"],
};
function pinnedVersion(protocol) {
  const pin = pins.devDependencies[PACKAGES[protocol][1]];
  return pin.slice(pin.lastIndexOf("@") + 1);
}

/** Each scenario starts a fresh browser context. A step is one action on the page. */
const SCENARIOS = [
  {
    id: "mixpanel-exempt",
    protocol: "mixpanel",
    mode: "exempt",
    steps: [
      { label: "load" },
      { label: "click", click: "#cta" },
      { label: "scroll", scroll: true },
      { label: "spa-navigation", navigate: "/nostorage/next" },
      { label: "custom-track", call: ["track", ["Synthetic Exempt Custom", "exempt#1"]] },
      { label: "reload", reload: true },
      { label: "reload-again", reload: true },
      { label: "opt-in", call: ["optIn", []] },
      { label: "track-after-opt-in", call: ["track", ["Synthetic Opted In", "exempt#2"]] },
      { label: "reload-after-opt-in", reload: true },
    ],
  },
  {
    id: "mixpanel-no-persistence",
    protocol: "mixpanel",
    mode: "no-persistence",
    steps: [
      { label: "load" },
      { label: "track", call: ["track", ["Synthetic No Persistence", "mp-np#1"]] },
      { label: "reload", reload: true },
      { label: "track-after-reload", call: ["track", ["Synthetic No Persistence", "mp-np#2"]] },
    ],
  },
  {
    id: "segment-no-persistence",
    protocol: "segment",
    mode: "no-persistence",
    steps: [
      { label: "load", call: ["page", ["seg-np#1"]] },
      { label: "track", call: ["track", ["Synthetic No Persistence", "seg-np#2"]] },
      { label: "reload", reload: true, call: ["page", ["seg-np#3"]] },
      { label: "track-after-reload", call: ["track", ["Synthetic No Persistence", "seg-np#4"]] },
    ],
  },
  {
    id: "posthog-memory",
    protocol: "posthog",
    mode: "memory",
    steps: [
      { label: "load", call: ["page", ["ph-mem#1"]] },
      { label: "track", call: ["track", ["Synthetic Memory", "ph-mem#2"]] },
      { label: "reload", reload: true, call: ["page", ["ph-mem#3"]] },
      { label: "track-after-reload", call: ["track", ["Synthetic Memory", "ph-mem#4"]] },
    ],
  },
];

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

export async function runNoStorageRecorder({ outDir = null, writeCommitted = false } = {}) {
  const entries = Object.fromEntries(
    discoverWebSenders()
      .filter((e) => Object.hasOwn(PACKAGES, e.manifest.protocol))
      .map((e) => [e.manifest.protocol, e]),
  );
  const files = new Map([
    ["/no-storage-client.js", await readFile(join(RECORDER_DIR, "no-storage-client.js"))],
    [
      "/posthog-current.mjs",
      await readFile(join(RECORDER_DIR, "node_modules/posthog-js-current/dist/module.mjs")),
    ],
  ]);
  for (const entry of Object.values(entries)) {
    for (const [urlPath, relFile] of Object.entries(entry.driver.assets)) {
      files.set(urlPath, await readFile(resolve(RECORDER_DIR, relFile)));
    }
  }

  let site = "";
  let capture = "";
  let allowed = new Set();
  let fatal = null;
  let active = null;
  const onError = (err) => {
    fatal = err;
  };

  const pages = makeServer((req, res) => {
    const url = new URL(req.url ?? "/", site);
    if (files.has(url.pathname)) {
      res.writeHead(200, { "content-type": "text/javascript" }).end(files.get(url.pathname));
      return;
    }
    if (url.pathname === "/favicon.ico") return res.writeHead(204).end();
    if (url.pathname === "/tall.css") {
      res.writeHead(200, { "content-type": "text/css" }).end("#tall { height: 4000px; }");
      return;
    }
    if (!url.pathname.startsWith("/nostorage")) return res.writeHead(404).end();
    const scripts = (active?.entry.driver.scriptTags ?? [])
      .map((src) => `<script src="${src}"></script>`)
      .join("");
    res
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'self'; connect-src ${capture}; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'`,
      })
      .end(
        `<!doctype html><title>Fixture /nostorage</title><link rel="stylesheet" href="/tall.css"><button id="cta">Synthetic button</button><div id="tall"></div>${scripts}<script src="/no-storage-client.js"></script>`,
      );
  }, onError);
  const guard = makeServer((_req, res) => {
    fatal = new Error("Blocked a non-local HTTP request");
    res.writeHead(403).end();
  }, onError);
  guard.on("connect", (_req, socket) => {
    fatal = new Error("Blocked a non-local HTTPS request");
    socket.destroy();
  });

  const proxy = await createRecorderProxy({
    manifests: Object.values(entries).map((e) => e.manifest),
    upstream: "stub",
    extraAllowedKeys: allCredentialValues(credentials),
    responseHeaders: (req) => ({
      "access-control-allow-origin": req.headers.origin || site,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers":
        req.headers["access-control-request-headers"] || "Content-Type, Authorization",
    }),
    onRefusedKey: ({ method, path }) => {
      fatal = new Error(`Refused non-fake key on ${method} ${path}`);
    },
    onError,
    onExchange: (ex) => {
      if (!active) return;
      active.requests.push({
        step: active.step,
        received_at: new Date(ex.startedAt).toISOString(),
        method: ex.method,
        path: ex.path,
        query: ex.query,
        headers: Object.fromEntries(
          RELEVANT_HEADERS.filter((k) => ex.rawHeaders[k] !== undefined).map((k) => [
            k,
            ex.rawHeaders[k],
          ]),
        ),
        body_base64: ex.rawBody.toString("base64"),
        body_text: ex.decoded.text,
        response: { status: ex.status, headers: ex.responseHeaders, body: ex.responseBody },
      });
    },
  });

  const recordings = [];
  let browser = null;
  try {
    site = `http://127.0.0.1:${await listenPort0(pages)}`;
    const guardPort = await listenPort0(guard);
    capture = proxy.url;
    allowed = new Set([site, capture]);
    browser = await chromium.launch({
      proxy: { server: `http://127.0.0.1:${guardPort}`, bypass: "localhost,127.0.0.1" },
    });

    for (const scenario of SCENARIOS) {
      const entry = entries[scenario.protocol];
      if (!entry) throw new Error(`No web sender for ${scenario.protocol}`);
      proxy.setManifests([entry.manifest]);
      active = { scenario: scenario.id, entry, step: "start", requests: [], states: {} };
      const key = entry.manifest.wire.fakeKeys[entry.sender.id];
      const ctx = await browser.newContext({
        ...devices[DEVICE],
        locale: "en-US",
        timezoneId: "UTC",
        serviceWorkers: "block",
      });
      ctx.on("request", (req) => {
        if (!allowed.has(new URL(req.url()).origin)) fatal = new Error("External browser request");
      });
      const page = await ctx.newPage();
      const consoleLines = [];
      page.on("console", (msg) => {
        if (msg.type() === "warning" || msg.type() === "error") {
          consoleLines.push({ step: active.step, type: msg.type(), text: msg.text() });
        }
      });
      page.on("pageerror", onError);
      /** Waits until no request has arrived for `quietMs`. */
      const settle = async (quietMs = 1500) => {
        let count = active.requests.length;
        let quietSince = Date.now();
        while (Date.now() - quietSince < quietMs) {
          if (fatal) throw fatal;
          await delay(50);
          if (active.requests.length !== count) {
            count = active.requests.length;
            quietSince = Date.now();
          }
        }
      };
      const start = async () => {
        await page.waitForFunction(() => typeof window.startNoStorage === "function");
        await page.evaluate((o) => window.startNoStorage(o), {
          protocol: scenario.protocol,
          capture,
          key,
          mode: scenario.mode,
        });
      };
      const snapshot = () =>
        page.evaluate(() => ({
          sdk: window.sdk.state(),
          local_storage_keys: Object.keys(localStorage).sort(),
          session_storage_keys: Object.keys(sessionStorage).sort(),
          cookie_names: document.cookie
            .split(";")
            .map((c) => c.split("=")[0].trim())
            .filter(Boolean)
            .sort(),
        }));
      try {
        for (const step of scenario.steps) {
          active.step = step.label;
          if (step.label === "load") {
            await page.goto(`${site}/nostorage`);
            await start();
          }
          if (step.reload) {
            await page.reload();
            await start();
          }
          if (step.click) await page.click(step.click);
          if (step.scroll) {
            await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
            await delay(300);
            await page.evaluate(() => window.dispatchEvent(new Event("scrollend")));
          }
          if (step.navigate) {
            await page.evaluate((p) => history.pushState({}, "", p), step.navigate);
          }
          if (step.call) {
            const [fn, args] = step.call;
            await page.evaluate(([f, a]) => window.sdk[f](...a), [fn, args]);
          }
          await settle();
          active.states[step.label] = await snapshot();
        }
      } finally {
        await ctx.close();
      }
      if (fatal) throw fatal;
      recordings.push({
        ...active,
        version: pinnedVersion(scenario.protocol),
        sdk: PACKAGES[scenario.protocol][0],
        mode: scenario.mode,
        console: consoleLines,
        browser_version: browser.version(),
      });
      console.log(`${scenario.id}: ${active.requests.length} requests`);
    }
  } finally {
    await browser?.close();
    await proxy.close();
    for (const srv of [pages, guard]) srv.close();
  }

  const root = writeCommitted
    ? join(REPO_ROOT, "fixtures")
    : join(outDir ?? mkdtempSync(join(tmpdir(), "hapsu-no-storage-")), "fixtures");
  const written = [];
  const cleaned = new Set();
  // Hapsu today rejects a Mixpanel event with no distinct_id, no $user_id, no
  // $identified_id and no $device_id (`mixpanel.missing_distinct_id`, spec
  // 6.2). `consent_mode: 'exempt'` sends exactly that shape before consent
  // (#252), so those fixtures declare the rejection; the replay then checks it.
  function expectedMixpanelRejections(protocol, bodyText) {
    if (protocol !== "mixpanel" || typeof bodyText !== "string") return [];
    const data = new URLSearchParams(bodyText).get("data");
    if (!data) return [];
    const parsed = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    const events = Array.isArray(parsed) ? parsed : [parsed];
    return events
      .filter((e) => {
        const p = e?.properties ?? {};
        const noId = [p.distinct_id, p.$user_id, p.$identified_id, p.$device_id].every(
          (v) => v === undefined || v === null || v === "",
        );
        // `$mp_exempt: true` events with every ID field absent are stored under `$mp_exempt` (#252).
        if (noId && p.$mp_exempt === true) return false;
        return noId;
      })
      .map(() => "mixpanel.missing_distinct_id");
  }
  for (const rec of recordings) {
    const protocol = rec.entry.manifest.protocol;
    const dir = join(root, protocol, rec.entry.sender.id, rec.version, "recorded-no-storage");
    await mkdir(dir, { recursive: true });
    if (!cleaned.has(dir)) {
      cleaned.add(dir);
      for (const name of await readdir(dir)) {
        if (name.endsWith(".json") && !name.endsWith(".rows.json")) await rm(join(dir, name));
      }
    }
    const steps = {};
    for (const [i, r] of rec.requests.entries()) {
      const seq = String(i + 1).padStart(2, "0");
      steps[seq] = r.step;
      const f2 = {
        format: 2,
        scenario: rec.scenario,
        seq: i + 1,
        origin: "recorded",
        upstream: "stub",
        sender: {
          id: rec.entry.sender.id,
          package: rec.sdk,
          version: rec.version,
          device: `${DEVICE} (chromium ${rec.browser_version})`,
        },
        received_at: r.received_at,
        client_ip: "192.0.2.10",
        request: {
          method: r.method,
          path: r.path,
          query: r.query,
          headers: r.headers,
          body_base64: r.body_base64,
          body_text: r.body_text,
        },
        response: r.response,
      };
      const rejected = expectedMixpanelRejections(protocol, r.body_text);
      if (rejected.length > 0) f2.expect = { rejected };
      const file = join(dir, `${rec.scenario}-${seq}.json`);
      await writeFile(file, `${JSON.stringify(f2, null, 2)}\n`);
      written.push(file);
    }
    const meta = join(dir, `${rec.scenario}.meta.json`);
    await writeFile(
      meta,
      `${JSON.stringify(
        {
          sdk: rec.sdk,
          version: rec.version,
          mode: rec.mode,
          device: DEVICE,
          steps,
          states: rec.states,
          console: rec.console,
        },
        null,
        2,
      )}\n`,
    );
    written.push(meta);
  }
  const biome = join(REPO_ROOT, "node_modules", ".bin", "biome");
  if (existsSync(biome)) spawnSync(biome, ["format", "--write", ...written], { stdio: "ignore" });
  console.log(`record-no-storage: wrote ${written.length} files under ${root}`);
  return { root, recordings };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  await runNoStorageRecorder({
    outDir: outIndex === -1 ? null : resolve(args[outIndex + 1]),
    writeCommitted: args.includes("--write-committed"),
  });
}
