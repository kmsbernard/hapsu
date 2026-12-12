/**
 * PostHog `cookieless_mode` recorder (#252).
 *
 *   node --experimental-strip-types harness/recorders/web/record-cookieless.mjs [--out DIR] [--write-committed]
 *
 * Drives the current posthog-js (the `posthog-js-current` alias pinned in package.json) in
 * Desktop Chrome with `cookieless_mode: "always"` and `"on_reject"` (consent pending, after
 * `opt_in_capturing()`, after `opt_out_capturing()`, and switching between them). Every request
 * goes to the loopback stub collector from `createRecorderProxy`; any other network request fails
 * the run, as in record.mjs. Writes one Format 2 fixture per request plus `<scenario>.meta.json`
 * (step per request, SDK identity state and browser storage after each step) under
 * `fixtures/posthog/web/<version>/recorded-cookieless/` with `--write-committed`, else a scratch
 * directory. No calls.json: the scenarios exercise consent, not the call-fact journey.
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
const PIN = pins.devDependencies["posthog-js-current"];
const VERSION = PIN.slice(PIN.lastIndexOf("@") + 1);
const DEVICE = "Desktop Chrome";
const RELEVANT_HEADERS = ["content-type", "content-encoding", "origin", "referer", "user-agent"];

/** Each scenario starts a fresh browser context. Steps are [label, window.ph call, args]. */
const SCENARIOS = [
  {
    id: "cookieless-always",
    mode: "always",
    steps: [
      ["pageview", "page", ["always#1"]],
      ["track", "track", ["Synthetic Cookieless", "always#2"]],
      ["identify", "identify", []],
      ["track-after-identify", "track", ["Synthetic After Identify", "always#3"]],
      ["alias", "alias", []],
      ["opt-in-ignored", "optIn", []],
      ["track-after-opt-in", "track", ["Synthetic After Opt In", "always#4"]],
    ],
  },
  {
    id: "cookieless-on-reject-pending",
    mode: "on_reject",
    steps: [
      ["pageview", "page", ["pending#1"]],
      ["track", "track", ["Synthetic Pending", "pending#2"]],
    ],
  },
  {
    id: "cookieless-on-reject-opt-in",
    mode: "on_reject",
    steps: [
      ["opt-in", "optIn", []],
      ["pageview", "page", ["opt-in#1"]],
      ["track", "track", ["Synthetic Opted In", "opt-in#2"]],
      ["identify", "identify", []],
      ["track-after-identify", "track", ["Synthetic After Identify", "opt-in#3"]],
    ],
  },
  {
    id: "cookieless-on-reject-opt-out",
    mode: "on_reject",
    steps: [
      ["opt-out", "optOut", []],
      ["pageview", "page", ["opt-out#1"]],
      ["track", "track", ["Synthetic Opted Out", "opt-out#2"]],
      ["identify", "identify", []],
      ["track-after-identify", "track", ["Synthetic After Identify", "opt-out#3"]],
    ],
  },
  {
    id: "cookieless-on-reject-switch",
    mode: "on_reject",
    steps: [
      ["opt-in", "optIn", []],
      ["pageview-opted-in", "page", ["switch#1"]],
      ["opt-out", "optOut", []],
      ["pageview-opted-out", "page", ["switch#2"]],
      ["opt-in-again", "optIn", []],
      ["pageview-opted-in-again", "page", ["switch#3"]],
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

export async function runCookielessRecorder({ outDir = null, writeCommitted = false } = {}) {
  const entry = discoverWebSenders().find((e) => e.manifest.protocol === "posthog");
  if (!entry) throw new Error("No posthog web-playwright sender in the manifests");
  const key = entry.manifest.wire.fakeKeys[entry.sender.id];
  const files = new Map([
    ["/cookieless-client.js", await readFile(join(RECORDER_DIR, "cookieless-client.js"))],
    [
      "/posthog-current.mjs",
      await readFile(join(RECORDER_DIR, "node_modules/posthog-js-current/dist/module.mjs")),
    ],
  ]);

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
    if (url.pathname !== "/cookieless") return res.writeHead(404).end();
    res
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'self'; connect-src ${capture}; img-src 'self'; base-uri 'none'; form-action 'none'`,
      })
      .end(
        `<!doctype html><title>Fixture /cookieless</title><script src="/cookieless-client.js"></script>`,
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
    manifests: [entry.manifest],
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
        route_kind: ex.routeKind,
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
      active = { scenario: scenario.id, step: "init", requests: [], states: {} };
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
      /** Waits until no request has arrived for `quietMs` (the SDK flushes every 250 ms). */
      const settle = async (quietMs = 1200) => {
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
      const snapshot = () =>
        page.evaluate(() => ({
          sdk: window.ph.state(),
          local_storage_keys: Object.keys(localStorage).sort(),
          session_storage_keys: Object.keys(sessionStorage).sort(),
          cookie_names: document.cookie
            .split(";")
            .map((c) => c.split("=")[0].trim())
            .filter(Boolean)
            .sort(),
        }));
      try {
        await page.goto(`${site}/cookieless`);
        await page.waitForFunction(() => typeof window.startCookieless === "function");
        await page.evaluate((o) => window.startCookieless(o), {
          capture,
          key,
          cookielessMode: scenario.mode,
        });
        await settle();
        active.states.init = await snapshot();
        for (const [label, call, args] of scenario.steps) {
          active.step = label;
          await page.evaluate(([c, a]) => window.ph[c](...a), [call, args]);
          await settle();
          active.states[label] = await snapshot();
        }
      } finally {
        await ctx.close();
      }
      if (fatal) throw fatal;
      recordings.push({
        ...active,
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
    : join(outDir ?? mkdtempSync(join(tmpdir(), "hapsu-cookieless-")), "fixtures");
  const dir = join(root, "posthog", entry.sender.id, VERSION, "recorded-cookieless");
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    if (name.endsWith(".json") && !name.endsWith(".rows.json")) await rm(join(dir, name));
  }
  const written = [];
  for (const rec of recordings) {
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
          id: entry.sender.id,
          package: "posthog-js",
          version: VERSION,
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
      const file = join(dir, `${rec.scenario}-${seq}.json`);
      await writeFile(file, `${JSON.stringify(f2, null, 2)}\n`);
      written.push(file);
    }
    const meta = join(dir, `${rec.scenario}.meta.json`);
    await writeFile(
      meta,
      `${JSON.stringify(
        {
          sdk: "posthog-js",
          version: VERSION,
          cookieless_mode: rec.mode,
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
  console.log(`record-cookieless: wrote ${written.length} files to ${dir}`);
  return { dir, recordings };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  await runCookielessRecorder({
    outDir: outIndex === -1 ? null : resolve(args[outIndex + 1]),
    writeCommitted: args.includes("--write-committed"),
  });
}
