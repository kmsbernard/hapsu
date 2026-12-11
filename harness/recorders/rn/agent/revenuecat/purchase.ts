#!/usr/bin/env -S node --experimental-strip-types
/// <reference path="./playwright.d.ts" />

// Make one Test Store purchase through @revenuecat/purchases-js (Web SDK 1.15.0+)
// in a local Playwright page. Credentials come from credentials.env only.
// --dry-run prints the planned SDK calls with the API key redacted and launches nothing.

import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Browser, BrowserPage, chromium as ChromiumType } from "playwright";
import {
  blocked,
  CREDENTIAL_NAMES,
  evaluateApproval,
  lines,
  loadState,
  MIN_PURCHASES_JS,
  matchSuccessButton,
  purchasePlanText,
  redactText,
  resolveStateDir,
  type ScriptResult,
  SDK_PACKAGE,
  safeAppUserId,
  secretValues,
  versionAtLeast,
} from "./lib.ts";

export interface PurchaseIo {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly randomHex: () => string;
  readonly launch?: ((headless: boolean) => Promise<Browser>) | undefined;
}

interface PageArg {
  readonly apiKey: string;
  readonly appUserId: string;
  readonly packageId?: string;
}

interface PageSummary {
  readonly ok: boolean;
  readonly reason?: string;
  readonly packageId?: string;
  readonly entitlementCount?: number;
}

function pageHtml(entryPath: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>hapsu test store</title>
<body>
<script type="module">
import { Purchases } from ${JSON.stringify(entryPath)};
window.__hapsuPurchases = Purchases;
window.__hapsuBuy = async (arg) => {
  const sdk = window.__hapsuPurchases;
  if (!sdk) return { ok: false, reason: "sdk missing" };
  const purchases = sdk.configure({ apiKey: arg.apiKey, appUserId: arg.appUserId });
  const offerings = await purchases.getOfferings();
  const packages = (offerings && offerings.current && offerings.current.availablePackages) || [];
  let pkg = packages[0];
  if (arg.packageId) pkg = packages.find((item) => item && item.identifier === arg.packageId);
  if (!pkg) return { ok: false, reason: "no_package" };
  const result = await purchases.purchase({ rcPackage: pkg });
  const active = (result && result.customerInfo && result.customerInfo.entitlements && result.customerInfo.entitlements.active) || {};
  return { ok: true, packageId: pkg.identifier || "", entitlementCount: Object.keys(active).length };
};
window.__hapsuReady = true;
</${"script"}>
</body>
`;
}

function browserEntry(packageJsonPath: string): string | undefined {
  const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    version?: unknown;
    module?: unknown;
    exports?: unknown;
  };
  const version = typeof parsed.version === "string" ? parsed.version : "";
  if (!versionAtLeast(version, MIN_PURCHASES_JS)) return undefined;
  const exportsField = parsed.exports;
  if (typeof exportsField === "string") return exportsField;
  if (typeof exportsField === "object" && exportsField !== null) {
    const dot = (exportsField as { "."?: unknown })["."];
    if (typeof dot === "string") return dot;
    if (typeof dot === "object" && dot !== null) {
      const record = dot as { import?: unknown; browser?: unknown; default?: unknown };
      for (const key of ["import", "browser", "default"] as const) {
        const value = record[key];
        if (typeof value === "string") return value;
      }
    }
  }
  return typeof parsed.module === "string" ? parsed.module : undefined;
}

function safeEntry(entry: string | undefined): string | undefined {
  if (!entry || entry.includes("..") || path.isAbsolute(entry)) return undefined;
  return entry.replace(/^\.\//, "");
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("no port"));
    });
  });
}

function startServer(
  sdkDir: string,
  entry: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const root = path.resolve(sdkDir);
  const html = pageHtml(`/sdk/${entry.replace(/^\.\//, "")}`);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (!url.pathname.startsWith("/sdk/")) {
      res.writeHead(404);
      res.end();
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(url.pathname.slice("/sdk/".length));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const relative = path.normalize(decoded);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      res.writeHead(400);
      res.end();
      return;
    }
    const file = path.join(root, relative);
    if (!file.startsWith(root + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    createReadStream(file).pipe(res);
  });
  return listen(server).then((port) => ({
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  }));
}

export async function callBuy(arg: PageArg): Promise<PageSummary> {
  const fn = (globalThis as { __hapsuBuy?: (value: PageArg) => Promise<PageSummary> }).__hapsuBuy;
  if (!fn) return { ok: false, reason: "sdk missing" };
  return fn(arg);
}

async function waitForSdk(page: BrowserPage): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    const ready = await page.evaluate(() =>
      Boolean((globalThis as { __hapsuReady?: boolean }).__hapsuReady),
    );
    if (ready) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

type ClickOutcome =
  | { readonly kind: "summary"; readonly summary: PageSummary }
  | { readonly kind: "click"; readonly ok: true; readonly label: string }
  | { readonly kind: "click"; readonly ok: false; readonly names: string };

async function clickWhenReady(
  page: BrowserPage,
  pending: Promise<PageSummary>,
): Promise<ClickOutcome> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const tick = await Promise.race([
      pending.then((summary) => ({ kind: "summary" as const, summary })),
      new Promise<{ kind: "tick" }>((resolve) => setTimeout(() => resolve({ kind: "tick" }), 250)),
    ]);
    if (tick.kind === "summary") return tick;
    if (frameIsCardForm(page)) return { kind: "click", ok: false, names: "card checkout frame" };
    let names: string[] = [];
    try {
      names = await page.getByRole("button").allInnerTexts();
    } catch {
      names = [];
    }
    const label = matchSuccessButton(names);
    if (label) {
      await page.getByRole("button", { name: label, exact: true }).click({ timeout: 5000 });
      return { kind: "click", ok: true, label };
    }
  }
  let names: string[] = [];
  try {
    names = await page.getByRole("button").allInnerTexts();
  } catch {
    names = [];
  }
  return {
    kind: "click",
    ok: false,
    names: names
      .map((name) => name.replace(/\s+/g, " ").trim())
      .slice(0, 12)
      .join(" | "),
  };
}

function frameIsCardForm(page: BrowserPage): boolean {
  return page.frames().some((frame) => {
    const url = frame.url().toLowerCase();
    return (
      url.includes("stripe.com") || url.includes("paddle.com") || url.includes("js.stripe.com")
    );
  });
}

function silencePlaywrightDebug(): void {
  const debug = process.env.DEBUG;
  if (!debug?.includes("pw:")) return;
  const kept = debug
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("pw:") && part !== "pw");
  if (kept.length === 0) delete process.env.DEBUG;
  else process.env.DEBUG = kept.join(",");
}

async function runLive(input: {
  readonly sdkDir: string;
  readonly apiKey: string;
  readonly appUserId: string;
  readonly packageId: string | undefined;
  readonly headed: boolean;
  readonly secrets: readonly string[];
  readonly launch: (headless: boolean) => Promise<Browser>;
}): Promise<ScriptResult> {
  silencePlaywrightDebug();
  const packageJson = path.join(input.sdkDir, "package.json");
  if (!existsSync(packageJson)) {
    return blocked(
      "BLOCKED_APPROVAL",
      `${SDK_PACKAGE} is not installed at ${input.sdkDir}. Installing it is a tool install for the PM. Minimum version ${MIN_PURCHASES_JS}. This script does not install it.`,
      { action: "test_store_purchase" },
    );
  }
  let entry: string | undefined;
  try {
    entry = browserEntry(packageJson);
  } catch {
    return blocked("BLOCKED_ENV", "could not read the purchases-js package.json", {
      action: "test_store_purchase",
    });
  }
  const relativeEntry = safeEntry(entry);
  if (!relativeEntry) {
    return blocked(
      "BLOCKED_ENV",
      `purchases-js is older than ${MIN_PURCHASES_JS} or has no browser entry`,
      { action: "test_store_purchase" },
    );
  }
  const server = await startServer(input.sdkDir, relativeEntry);
  let browser: Browser | undefined;
  try {
    browser = await input.launch(!input.headed);
    const page = await browser.newPage();
    await page.goto(server.url);
    const ready = await waitForSdk(page);
    if (!ready)
      return blocked("BLOCKED_ENV", "purchases-js did not load in the page", {
        action: "test_store_purchase",
      });
    if (frameIsCardForm(page)) {
      return blocked(
        "BLOCKED_NEEDS_HUMAN",
        "page loaded a card checkout frame; Test Store was not confirmed",
        {
          action: "test_store_purchase",
        },
      );
    }
    const pageArg: PageArg = {
      apiKey: input.apiKey,
      appUserId: input.appUserId,
      ...(input.packageId !== undefined ? { packageId: input.packageId } : {}),
    };
    const pending = page.evaluate(callBuy, pageArg);
    const clicked = await clickWhenReady(page, pending);
    if (clicked.kind === "summary") {
      if (!clicked.summary.ok) {
        return blocked(
          "BLOCKED_ENV",
          redactText(clicked.summary.reason ?? "purchase failed", input.secrets),
          {
            action: "test_store_purchase",
          },
        );
      }
      return {
        exitCode: 0,
        stdout: lines({
          status: "ok",
          action: "test_store_purchase",
          app_user_id: input.appUserId,
          package: clicked.summary.packageId ?? "",
          entitlement_count: clicked.summary.entitlementCount ?? 0,
          button: "<none>",
          network: "browser",
        }),
      };
    }
    if (!clicked.ok) {
      pending.catch(() => undefined);
      return blocked(
        "BLOCKED_NEEDS_HUMAN",
        `no documented Test Store success button. visible buttons: ${redactText(clicked.names, input.secrets) || "<none>"}`,
        { action: "test_store_purchase" },
      );
    }
    const summary = await pending;
    if (!summary.ok) {
      return blocked(
        "BLOCKED_ENV",
        redactText(summary.reason ?? "purchase failed", input.secrets),
        {
          action: "test_store_purchase",
          button: clicked.label,
        },
      );
    }
    return {
      exitCode: 0,
      stdout: lines({
        status: "ok",
        action: "test_store_purchase",
        app_user_id: input.appUserId,
        package: summary.packageId ?? "",
        entitlement_count: summary.entitlementCount ?? 0,
        button: clicked.label,
        network: "browser",
      }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "purchase failed";
    const errCode =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    const missingPlaywrightPackage =
      errCode === "ERR_MODULE_NOT_FOUND" ||
      message.includes("Cannot find package 'playwright'") ||
      message.includes("Cannot find module 'playwright'");
    if (missingPlaywrightPackage) {
      return blocked(
        "BLOCKED_APPROVAL",
        "Playwright package is not installed. Installing it is a tool install for the PM. This script does not install it.",
        { action: "test_store_purchase" },
      );
    }
    const missingBrowser =
      message.includes("executable doesn't exist") ||
      message.includes("browserType.launch") ||
      message.includes("Please run the following command");
    if (missingBrowser) {
      return blocked(
        "BLOCKED_APPROVAL",
        "Playwright's browser is not installed. Installing it is a tool install for the PM. This script does not download it.",
        { action: "test_store_purchase" },
      );
    }
    return blocked("BLOCKED_ENV", redactText(message, input.secrets).slice(0, 300), {
      action: "test_store_purchase",
    });
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close();
  }
}

export async function runPurchase(argv: readonly string[], io: PurchaseIo): Promise<ScriptResult> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        "dry-run": { type: "boolean", default: false },
        "state-dir": { type: "string" },
        "sdk-dir": { type: "string" },
        "app-user-id": { type: "string" },
        package: { type: "string" },
        headed: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "bad arguments";
    return blocked("BLOCKED_ENV", message);
  }
  if (parsed.values.help) {
    return {
      exitCode: 0,
      stdout: `usage: purchase.ts [--dry-run] [--state-dir DIR] [--sdk-dir DIR] [--app-user-id ID] [--package ID] [--headed]\n`,
    };
  }
  if (parsed.positionals.length > 0)
    return blocked("BLOCKED_ENV", "purchase.ts takes no positional arguments");
  const stateFlag = argString(parsed.values["state-dir"]);
  const stateDir = resolveStateDir({
    ...(stateFlag !== undefined ? { flag: stateFlag } : {}),
    env: io.env,
    home: io.home,
  });
  const loaded = loadState(stateDir);
  if ("error" in loaded)
    return blocked(loaded.status, loaded.error, { action: "test_store_purchase" });
  const verdict = evaluateApproval(loaded.approvalsRaw, "test_store_purchase");
  const appUser = safeAppUserId(argString(parsed.values["app-user-id"]), io.randomHex);
  if (typeof appUser !== "string")
    return blocked("BLOCKED_ENV", appUser.detail, { action: "test_store_purchase" });
  const packageId = argString(parsed.values.package);
  if (parsed.values["dry-run"]) {
    const stdout = purchasePlanText({
      appUserId: appUser,
      packageId,
      approval: verdict.ok ? "ok" : "missing",
      projectAuthorized: loaded.projectAuth.ok ? "yes" : "no",
    });
    if (!verdict.ok)
      return {
        exitCode: 2,
        stdout: `${stdout}${lines({ blocked: "BLOCKED_APPROVAL", detail: verdict.detail })}`,
      };
    return { exitCode: 0, stdout };
  }
  if (!verdict.ok)
    return blocked("BLOCKED_APPROVAL", verdict.detail, { action: "test_store_purchase" });
  if (!loaded.credentials.exists)
    return blocked("BLOCKED_CREDENTIALS", "credentials.env is missing", {
      action: "test_store_purchase",
    });
  if (!loaded.credentials.privateOk) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      loaded.credentials.error ?? "credentials.env is not mode 0600",
      {
        action: "test_store_purchase",
      },
    );
  }
  if (!loaded.projectAuth.ok) {
    return blocked(loaded.projectAuth.status, loaded.projectAuth.detail, {
      action: "test_store_purchase",
    });
  }
  const apiKey = loaded.credentials.values[CREDENTIAL_NAMES.testStoreApiKey];
  if (!apiKey)
    return blocked("BLOCKED_CREDENTIALS", `${CREDENTIAL_NAMES.testStoreApiKey} is missing`, {
      action: "test_store_purchase",
    });
  const sdkDir =
    argString(parsed.values["sdk-dir"]) ??
    path.join(stateDir, "revenuecat-purchase", "node_modules", SDK_PACKAGE);
  const launch =
    io.launch ??
    (async (headless: boolean) => {
      const chromium = await loadChromium(playwrightSearchDirs(sdkDir, stateDir));
      return chromium.launch({ headless });
    });
  return runLive({
    sdkDir,
    apiKey,
    appUserId: appUser,
    packageId,
    headed: argBool(parsed.values.headed),
    secrets: secretValues(loaded.credentials.values),
    launch,
  });
}

/**
 * Directories Playwright is resolved from, in order: the SDK directory (Node walks up to the
 * enclosing `node_modules`), then the state-dir install root `$STATE_DIR/revenuecat-purchase/`.
 * The repo itself does not depend on Playwright, so a bare `import("playwright")` from this
 * file only works when a copy happens to be on the repo's resolution path.
 */
export function playwrightSearchDirs(sdkDir: string, stateDir: string): string[] {
  const dirs = [path.resolve(sdkDir), path.resolve(stateDir, "revenuecat-purchase")];
  return [...new Set(dirs)];
}

/**
 * Resolves `playwright` from the first search directory that has it, through `createRequire`
 * anchored at that directory. Falls back to a bare `import("playwright")`. The returned module's
 * `chromium` is what the live path launches. Exported for tests; it never launches a browser.
 */
export async function loadChromium(
  searchDirs: readonly string[],
  bareImport: () => Promise<{ chromium: typeof ChromiumType }> = () => import("playwright"),
): Promise<typeof ChromiumType> {
  for (const dir of searchDirs) {
    const req = createRequire(path.join(dir, "package.json"));
    let resolved: string;
    try {
      resolved = req.resolve("playwright");
    } catch {
      continue;
    }
    const mod = req(resolved) as { chromium?: typeof ChromiumType };
    if (mod.chromium) return mod.chromium;
  }
  const mod = await bareImport();
  return mod.chromium;
}

function argString(value: string | boolean | (string | boolean)[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function argBool(value: string | boolean | (string | boolean)[] | undefined): boolean {
  return value === true;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  const result = await runPurchase(process.argv.slice(2), {
    env: process.env,
    home: homedir(),
    randomHex: () => randomBytes(4).toString("hex"),
  });
  process.stdout.write(result.stdout);
  process.exit(result.exitCode);
}
