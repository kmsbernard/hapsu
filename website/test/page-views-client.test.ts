// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://kmsbernard.github.io/hapsu/start/quick-start/?utm_source=test#install"}
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configFromElement,
  countPageView,
  localStorageUsable,
  posthogOptions,
  TOOLBAR_PARAMS_KEY,
  trackingRefused,
} from "../src/page-views/client.ts";
import type { PageViewConfig } from "../src/page-views/config.ts";
import { trackEvents } from "../src/page-views/events.ts";

const CONFIG: PageViewConfig = { ingestUrl: "https://ingest.example.com", writeKey: "hk_example" };
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** Keys posthog-js writes only to test that local or session storage works, and removes at once. */
const STORAGE_PROBES = ["__mplssupport__", "__support__", "test"];

interface Sent {
  readonly url: string;
  readonly body: unknown;
}

/** The real cookie accessor, for seeding and clearing the jar outside the watched setter. */
const COOKIE = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
function cookieNames(): string[] {
  const jar = String(COOKIE?.get?.call(document) ?? "");
  return jar ? jar.split(";").map((part) => part.split("=")[0]?.trim() ?? "") : [];
}
function clearCookies() {
  for (const name of cookieNames()) {
    for (const domain of ["", "; domain=.kmsbernard.github.io"])
      COOKIE?.set?.call(document, `${name}=; Max-Age=0; path=/${domain}`);
  }
}

/** Makes localStorage writes fail as a full origin quota does, while `quota.full` is true. */
interface QuotaSwitch {
  full: boolean;
}

/** Every way the page could talk to the network or leave state in the browser, recorded. */
function watchBrowser(quota: QuotaSwitch = { full: false }) {
  const sent: Sent[] = [];
  const scripts: string[] = [];
  const storageWrites: string[] = [];
  const cookieWrites: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input instanceof Request ? input.url : input), body: init?.body });
      return new Response(JSON.stringify({ status: 1 }), { status: 200 });
    }),
  );
  vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(function (
    this: XMLHttpRequest,
    _method: string,
    url: string | URL,
  ) {
    sent.push({ url: String(url), body: "xhr" });
  });
  vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  Object.defineProperty(navigator, "sendBeacon", {
    configurable: true,
    value: vi.fn((url: string, body: unknown) => {
      sent.push({ url, body });
      return true;
    }),
  });
  const append = Node.prototype.appendChild;
  vi.spyOn(Node.prototype, "appendChild").mockImplementation(function <T extends Node>(
    this: Node,
    node: T,
  ): T {
    if (node instanceof HTMLScriptElement) scripts.push(node.src);
    return append.call(this, node) as T;
  });
  // localStorage and sessionStorage share Storage.prototype: spy on it once.
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    storageWrites.push(String(key));
    if (quota.full && this === window.localStorage)
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    setItem.call(this, String(key), String(value));
  });
  // Every cookie setter call, probes included, goes through here.
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => COOKIE?.get?.call(document) ?? "",
    set: (value: string) => {
      cookieWrites.push(value);
      COOKIE?.set?.call(document, value);
    },
  });
  return { sent, scripts, storageWrites, cookieWrites };
}

/** Decodes a posthog-js request body into its events, whatever compression it used. */
async function eventsOf(body: unknown): Promise<Record<string, unknown>[]> {
  let text: string;
  const bytes =
    body instanceof Blob
      ? new Uint8Array(await body.arrayBuffer())
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : body instanceof Uint8Array
          ? body
          : null;
  if (bytes) {
    const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    text = gzip ? gunzipSync(bytes).toString("utf8") : new TextDecoder().decode(bytes);
  } else {
    text = String(body);
    const form = new URLSearchParams(text).get("data");
    if (form) text = atob(form);
  }
  // posthog-js 1.458 posts {"api_key", "batch": [...], "sent_at"} to /e/, which Hapsu accepts.
  const parsed = JSON.parse(text) as { batch?: unknown } | unknown[];
  const events = Array.isArray(parsed) ? parsed : (parsed.batch ?? [parsed]);
  return events as Record<string, unknown>[];
}

async function freshPosthog() {
  vi.resetModules();
  return import("posthog-js/dist/module.no-external");
}

/** Lets timers and microtasks run, as a page would during its first seconds. */
async function settle(ms = 4000) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: CHROME_UA });
  Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: null });
  Object.defineProperty(navigator, "globalPrivacyControl", {
    configurable: true,
    value: undefined,
  });
  localStorage.clear();
  sessionStorage.clear();
  clearCookies();
  window.location.hash = "install";
  Object.defineProperty(document, "referrer", {
    configurable: true,
    value: "https://news.example.org/some/post",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "cookie");
});

describe("Do Not Track and Global Privacy Control", () => {
  it.each([
    [{ navigator: { doNotTrack: "1" } }, true],
    [{ navigator: { doNotTrack: "yes" } }, true],
    [{ navigator: {}, window: { doNotTrack: "1" } }, true],
    [{ navigator: { msDoNotTrack: "1" } }, true],
    [{ navigator: { globalPrivacyControl: true } }, true],
    [{ navigator: { doNotTrack: "0", globalPrivacyControl: false } }, false],
    [{ navigator: { doNotTrack: "unspecified" } }, false],
    [{ navigator: {} }, false],
  ])("trackingRefused(%j) is %s", (signals, refused) => {
    expect(trackingRefused(signals)).toBe(refused);
  });

  it.each([{ doNotTrack: "1" }, { globalPrivacyControl: true }])(
    "loads no SDK, sends nothing, writes nothing and forgets an earlier visit with %j",
    async (signals) => {
      // What an earlier visit, before the signal was turned on, left behind.
      localStorage.setItem(`ph_${CONFIG.writeKey}_posthog`, '{"distinct_id":"earlier"}');
      sessionStorage.setItem(`ph_${CONFIG.writeKey}_window_id`, '"w"');
      sessionStorage.setItem(`ph_${CONFIG.writeKey}_posthog`, "{}");
      localStorage.setItem("starlight-theme", "dark");
      localStorage.setItem("ph_other_key_posthog", "{}");
      const browser = watchBrowser();
      const load = vi.fn(freshPosthog);
      const counted = await countPageView(CONFIG, { navigator: signals, window, load });
      await settle();
      expect(counted).toBe(false);
      expect(load).not.toHaveBeenCalled();
      expect(browser.sent).toEqual([]);
      expect(browser.scripts).toEqual([]);
      expect(browser.cookieWrites).toEqual([]);
      expect(browser.storageWrites).toEqual([]);
      // Only this site's SDK entries go; the theme and another key's entries stay.
      expect(Object.keys(localStorage).sort()).toEqual(["ph_other_key_posthog", "starlight-theme"]);
      expect(sessionStorage.length).toBe(0);
    },
  );

  it("is also honoured by the SDK itself (respect_dnt), should the guard be bypassed", async () => {
    Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: true });
    const browser = watchBrowser();
    const { default: posthog } = await freshPosthog();
    posthog.init(CONFIG.writeKey, posthogOptions(CONFIG));
    await settle();
    expect(browser.sent).toEqual([]);
  });
});

/** A page load in the same browser: fresh SDK module, same storage and cookie jar. */
async function pageLoad(signals: Partial<PrivacyNavigator> = {}) {
  const browser = watchBrowser();
  const load = vi.fn(freshPosthog);
  const counted = await countPageView(CONFIG, {
    navigator: { ...pick(navigator), ...signals },
    window,
    load,
  });
  await settle();
  return { browser, counted, load };
}

/** Ends a page load's watch, as navigating away would. */
function leavePage() {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "cookie");
}

type PrivacyNavigator = { doNotTrack?: string | null; globalPrivacyControl?: boolean };
function pick(nav: Navigator): PrivacyNavigator {
  return {
    doNotTrack: nav.doNotTrack,
    globalPrivacyControl: Reflect.get(nav, "globalPrivacyControl"),
  };
}

/** A toolbar authorization link, as PostHog's app opens it, carrying this site's write key. */
function toolbarHash(token: string): string {
  return `__posthog=${encodeURIComponent(btoa(JSON.stringify({ action: "ph_authorize", token, desiredHash: "#install" })))}`;
}

describe("one page view per page load", () => {
  it("sends exactly one $pageview, to the ingest host only, sets no cookie, and keeps its state under ph_<key>_ only", async () => {
    const { browser, counted } = await pageLoad();
    // A visitor who stays a while, scrolls, clicks, types and leaves causes nothing more.
    document.body.innerHTML = '<a href="#x" id="link">link</a><input id="field">';
    document.getElementById("link")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    document.getElementById("field")?.dispatchEvent(new Event("change", { bubbles: true }));
    window.dispatchEvent(new Event("scroll"));
    await settle(10_000);
    window.dispatchEvent(new Event("pagehide"));
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();

    expect(counted).toBe(true);
    expect(browser.scripts).toEqual([]);
    expect(browser.sent.map((s) => new URL(s.url).origin + new URL(s.url).pathname)).toEqual([
      `${CONFIG.ingestUrl}/e/`,
    ]);
    const [request] = browser.sent;
    const events = await eventsOf(request?.body);
    expect(events.map((e) => e.event)).toEqual(["$pageview"]);
    const event = events[0] as { properties: Record<string, unknown> };
    expect(event.properties.token).toBe(CONFIG.writeKey);
    expect(event.properties.$current_url).toBe(
      "https://kmsbernard.github.io/hapsu/start/quick-start/?utm_source=test#install",
    );
    expect(event.properties.$referrer).toBe("https://news.example.org/some/post");
    // Anonymous: nothing is identified and no person profile is processed.
    expect(event.properties.$is_identified).toBe(false);
    expect(event.properties.$process_person_profile).toBe(false);
    expect(event.properties.$ip).toBeUndefined();
    // No cookie at all, not even the SDK's short-lived domain probe.
    expect(browser.cookieWrites).toEqual([]);
    expect(document.cookie).toBe("");
    // Besides support probes it removes at once, the SDK writes only its own ph_<key>_ keys.
    const prefix = `ph_${CONFIG.writeKey}_`;
    expect(new Set(browser.storageWrites.filter((key) => !key.startsWith(prefix)))).toEqual(
      new Set(STORAGE_PROBES),
    );
    expect(Object.keys(localStorage)).toEqual([`${prefix}posthog`]);
    expect(Object.keys(sessionStorage).every((key) => key.startsWith(prefix))).toBe(true);
    const stored = JSON.parse(localStorage.getItem(`${prefix}posthog`) ?? "{}");
    expect(stored.distinct_id).toBe(event.properties.distinct_id);
    expect(stored.$user_state).toBe("anonymous");
  });

  it("keeps one distinct_id across page loads in the same browser, one $pageview each", async () => {
    const ids: unknown[] = [];
    for (let load = 0; load < 2; load += 1) {
      const { browser } = await pageLoad();
      const events = await eventsOf(browser.sent[0]?.body);
      expect(browser.sent).toHaveLength(1);
      expect(events.map((e) => e.event)).toEqual(["$pageview"]);
      ids.push((events[0] as { properties: Record<string, unknown> }).properties.distinct_id);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBe(ids[0]);
  });

  it("gives a browser without the stored ID (cleared storage, another browser) a new one", async () => {
    const first = await pageLoad();
    const [a] = await eventsOf(first.browser.sent[0]?.body);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    const second = await pageLoad();
    const [b] = await eventsOf(second.browser.sent[0]?.body);
    const id = (e: unknown) =>
      (e as { properties: Record<string, unknown> }).properties.distinct_id;
    expect(id(b)).not.toBe(id(a));
  });
});

describe("configuration in the page", () => {
  it("is read from the footer element, and absent without it", () => {
    const element = document.createElement("p");
    element.setAttribute("data-ingest-url", CONFIG.ingestUrl);
    element.setAttribute("data-write-key", CONFIG.writeKey);
    expect(configFromElement(element)).toEqual(CONFIG);
    expect(configFromElement(null)).toBeNull();
    expect(configFromElement(document.createElement("p"))).toBeNull();
  });

  it("points the SDK at the ingest host and keeps its state in localStorage only", () => {
    expect(posthogOptions(CONFIG)).toMatchObject({
      api_host: CONFIG.ingestUrl,
      persistence: "localStorage",
      autocapture: false,
      capture_pageview: true,
      capture_pageleave: false,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
      advanced_disable_flags: true,
      respect_dnt: true,
    });
  });
});

describe("no cookie when localStorage is not usable (posthog-js falls back to a cookie)", () => {
  const PREFIX = `ph_${CONFIG.writeKey}_`;

  it("checks localStorage with the SDK's own probe, which it removes at once", () => {
    const browser = watchBrowser();
    expect(localStorageUsable()).toBe(true);
    expect(browser.storageWrites).toEqual(["__mplssupport__"]);
    expect(localStorage.length).toBe(0);
    expect(
      localStorageUsable(() => {
        throw new DOMException("denied", "SecurityError");
      }),
    ).toBe(false);
  });

  it("control: the real SDK, started without the check, writes cookies when the quota is full", async () => {
    const browser = watchBrowser({ full: true });
    const { default: posthog } = await freshPosthog();
    posthog.init(CONFIG.writeKey, posthogOptions(CONFIG));
    await settle();
    // Support and domain probes, then the visitor cookie on .kmsbernard.github.io for a year.
    expect(browser.cookieWrites.some((c) => c.startsWith("__ph_cookie_support_"))).toBe(true);
    expect(browser.cookieWrites.some((c) => c.startsWith(`${PREFIX}posthog=`))).toBe(true);
    expect(cookieNames()).toContain(`${PREFIX}posthog`);
  });

  it.each([
    ["the origin's quota is used up", "quota"],
    ["localStorage is blocked", "blocked"],
  ])("does not download or start the SDK and writes no cookie when %s", async (_, failure) => {
    const browser = watchBrowser({ full: failure === "quota" });
    if (failure === "blocked")
      vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      });
    const load = vi.fn(freshPosthog);
    const counted = await countPageView(CONFIG, {
      navigator,
      window,
      load,
      localStorage: () => window.localStorage,
    });
    await settle();
    expect(counted).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(browser.cookieWrites).toEqual([]);
    expect(cookieNames()).toEqual([]);
    expect(browser.sent).toEqual([]);
    expect(browser.scripts).toEqual([]);
  });

  it("checks again after the download, so storage filling up meanwhile still starts nothing", async () => {
    const quota = { full: false };
    const browser = watchBrowser(quota);
    let started = false;
    const load = vi.fn(async () => {
      const module = await freshPosthog();
      const posthog = module.default;
      vi.spyOn(posthog, "init").mockImplementation(() => {
        started = true;
        return posthog;
      });
      quota.full = true;
      return module;
    });
    const counted = await countPageView(CONFIG, { navigator, window, load });
    await settle();
    expect(load).toHaveBeenCalledOnce();
    expect(counted).toBe(false);
    expect(started).toBe(false);
    expect(browser.cookieWrites).toEqual([]);
    expect(browser.sent).toEqual([]);
  });
});

describe("Do Not Track and Global Privacy Control remove what an earlier visit left", () => {
  const PREFIX = `ph_${CONFIG.writeKey}_`;

  it.each([{ doNotTrack: "1" }, { globalPrivacyControl: true }])(
    "removes a ph_<key>_posthog cookie, on .kmsbernard.github.io and host-only, with %j",
    async (signals) => {
      // A cookie the SDK set in its fallback (see the control above), and a host-only copy.
      COOKIE?.set?.call(document, `${PREFIX}posthog=%7B%7D; path=/; domain=.kmsbernard.github.io`);
      COOKIE?.set?.call(document, `${PREFIX}posthog_host=%7B%7D; path=/`);
      COOKIE?.set?.call(document, "other_cookie=1; path=/");
      const { browser, counted, load } = await pageLoad(signals);
      expect(counted).toBe(false);
      expect(load).not.toHaveBeenCalled();
      expect(browser.sent).toEqual([]);
      expect(cookieNames()).toEqual(["other_cookie"]);
      // Only deletions, and only of this key's cookies.
      expect(
        browser.cookieWrites.every((c) => c.startsWith(PREFIX) && c.includes("Max-Age=0")),
      ).toBe(true);
      leavePage();
    },
  );

  it.each([{ doNotTrack: "1" }, { globalPrivacyControl: true }])(
    "removes the toolbar entry the real SDK stored from an authorization link, with %j",
    async (signals) => {
      // An ordinary visit opened through a toolbar authorization link.
      window.location.hash = toolbarHash(CONFIG.writeKey);
      const first = await pageLoad();
      expect(first.counted).toBe(true);
      leavePage();
      const stored = JSON.parse(localStorage.getItem(TOOLBAR_PARAMS_KEY) ?? "null");
      expect(stored).toMatchObject({ token: CONFIG.writeKey, action: "ph_authorize" });
      expect(Object.keys(stored).sort()).toEqual(
        expect.arrayContaining(["action", "apiURL", "token"]),
      );
      // Another Pages site's toolbar entry on the shared origin would carry its own key.
      // The next visit has the signal on.
      window.location.hash = "install";
      const second = await pageLoad(signals);
      expect(second.counted).toBe(false);
      expect(second.load).not.toHaveBeenCalled();
      expect(second.browser.sent).toEqual([]);
      expect(localStorage.getItem(TOOLBAR_PARAMS_KEY)).toBeNull();
      expect(Object.keys(localStorage).filter((k) => k.startsWith(PREFIX))).toEqual([]);
      expect(Object.keys(sessionStorage).filter((k) => k.startsWith(PREFIX))).toEqual([]);
      leavePage();
    },
  );

  it("leaves a toolbar entry that carries another write key", async () => {
    const other = JSON.stringify({ token: "hk_other_site", action: "ph_authorize", apiURL: "x" });
    localStorage.setItem(TOOLBAR_PARAMS_KEY, other);
    const { counted } = await pageLoad({ doNotTrack: "1" });
    expect(counted).toBe(false);
    expect(localStorage.getItem(TOOLBAR_PARAMS_KEY)).toBe(other);
    leavePage();
  });
});

// Last in the file: the listeners trackEvents adds stay on the document.
describe("named events (issue #273)", () => {
  it("are sent through the started SDK, to the ingest host only, after the one $pageview", async () => {
    const browser = watchBrowser();
    const counted = await countPageView(CONFIG, {
      navigator: pick(navigator),
      window,
      load: freshPosthog,
      onStart: (posthog) => trackEvents(posthog, document, "/hapsu/"),
    });
    await settle();
    document.body.innerHTML = '<a href="https://github.com/kmsbernard/hapsu" id="out">GitHub</a>';
    const out = document.getElementById("out");
    out?.addEventListener("click", (event) => event.preventDefault());
    out?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    // The SDK compresses the body before it sends, which takes real time, not timer time.
    await vi.waitFor(() => expect(browser.sent).toHaveLength(2));
    await settle();

    expect(counted).toBe(true);
    expect(browser.sent.map((s) => new URL(s.url).origin)).toEqual([
      CONFIG.ingestUrl,
      CONFIG.ingestUrl,
    ]);
    const events = [
      ...(await eventsOf(browser.sent[0]?.body)),
      ...(await eventsOf(browser.sent[1]?.body)),
    ] as { event: string; properties: Record<string, unknown> }[];
    expect(events.map((e) => e.event)).toEqual(["$pageview", "outbound_link_click"]);
    const [pageview, click] = events;
    expect(click?.properties).toMatchObject({
      page_path: "/hapsu/start/quick-start/",
      link_host: "github.com",
      link_path: "/kmsbernard/hapsu",
      link_text: "GitHub",
    });
    expect(click?.properties.distinct_id).toBe(pageview?.properties.distinct_id);
    expect(browser.cookieWrites).toEqual([]);
    leavePage();
  });
});
