// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://kmsbernard.github.io/hapsu/start/quick-start/?utm_source=test#install"}
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configFromElement,
  countPageView,
  posthogOptions,
  trackingRefused,
} from "../src/page-views/client.ts";
import type { PageViewConfig } from "../src/page-views/config.ts";

const CONFIG: PageViewConfig = { ingestUrl: "https://ingest.example.com", writeKey: "hk_example" };
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** Keys posthog-js writes only to test that localStorage works, and removes immediately. */
const STORAGE_PROBES = ["__mplssupport__", "test"];

interface Sent {
  readonly url: string;
  readonly body: unknown;
}

/** Every way the page could talk to the network or leave state in the browser, recorded. */
function watchBrowser() {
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
  for (const storage of [localStorage, sessionStorage]) {
    const setItem = Object.getPrototypeOf(storage).setItem as Storage["setItem"];
    vi.spyOn(Object.getPrototypeOf(storage), "setItem").mockImplementation(function (
      this: Storage,
      key: unknown,
      value: unknown,
    ) {
      storageWrites.push(String(key));
      setItem.call(this, String(key), String(value));
    });
  }
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => cookie?.get?.call(document) ?? "",
    set: (value: string) => {
      cookieWrites.push(value);
      cookie?.set?.call(document, value);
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
    "loads no SDK and sends nothing with %j",
    async (signals) => {
      const browser = watchBrowser();
      const load = vi.fn(freshPosthog);
      const counted = await countPageView(CONFIG, { navigator: signals, window, load });
      await settle();
      expect(counted).toBe(false);
      expect(load).not.toHaveBeenCalled();
      expect(browser.sent).toEqual([]);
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

describe("one page view per page load", () => {
  it("sends exactly one $pageview, to the ingest host only, and writes no cookie or storage", async () => {
    const browser = watchBrowser();
    const counted = await countPageView(CONFIG, { navigator, window, load: freshPosthog });
    await settle();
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
    // What makes the event carry no persistent identifier: nothing is identified, no person
    // profile is processed, and the ID is a fresh UUID (see the next test).
    expect(event.properties.$is_identified).toBe(false);
    expect(event.properties.$process_person_profile).toBe(false);
    expect(event.properties.$ip).toBeUndefined();
    expect(browser.cookieWrites).toEqual([]);
    expect(document.cookie).toBe("");
    // posthog-js probes whether localStorage works (consent check, toolbar) by writing a
    // constant key and removing it at once. Nothing else is written and nothing stays.
    expect(new Set(browser.storageWrites)).toEqual(new Set(STORAGE_PROBES));
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it("gives every page load a new random distinct_id", async () => {
    const ids: unknown[] = [];
    for (let load = 0; load < 2; load += 1) {
      const browser = watchBrowser();
      await countPageView(CONFIG, { navigator, window, load: freshPosthog });
      await settle();
      const [event] = await eventsOf(browser.sent[0]?.body);
      ids.push((event as { properties: Record<string, unknown> }).properties.distinct_id);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toEqual(expect.any(String));
    expect(ids[0]).not.toBe(ids[1]);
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

  it("points the SDK at the ingest host and keeps everything in memory", () => {
    expect(posthogOptions(CONFIG)).toMatchObject({
      api_host: CONFIG.ingestUrl,
      persistence: "memory",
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
