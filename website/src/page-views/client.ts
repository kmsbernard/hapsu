/**
 * Sends one page view per page load to the docs site's Hapsu instance (issue #250), through
 * the unmodified PostHog web SDK (`posthog-js`).
 *
 * The SDK is imported as its no-external build (`posthog-js/dist/module.no-external`, which
 * PostHog documents as "No external code loading possible"): the extensions it would otherwise
 * download at run time (session recording, surveys, exception capture, toolbar) cannot load.
 * The options below switch every automatic capture feature off as well; the only other events
 * are the named ones in `events.ts`, captured explicitly (issue #273). (The smaller slim bundle is
 * marked experimental by PostHog, so it is not used.)
 *
 * `persistence: 'localStorage'` keeps one anonymous random distinct ID per browser in
 * localStorage, so a returning browser counts as the same visitor. The SDK's default cookie
 * would be scoped to `.kmsbernard.github.io` with path `/`, and so be sent to every GitHub
 * Pages site of the account (issue #250). posthog-js 1.458.9 still falls back to that cookie
 * when its localStorage probe fails (storage disabled, or the origin's quota used up, which
 * another Pages site of the account can do), so the site runs the same probe first and does
 * not start the SDK at all when localStorage is not usable: no cookie, ever. There is no
 * `identify` call: the ID is never tied to a person.
 *
 * Do Not Track and Global Privacy Control are honoured before the SDK is loaded: with either
 * signal on, what the SDK stored for this write key on an earlier visit is removed (see
 * `forgetVisitor`) and its code is never downloaded. The SDK's own `respect_dnt` is on as well.
 */
import type { PostHogConfig } from "posthog-js/dist/module.no-external";
import type { PageViewConfig } from "./config.ts";

export interface PrivacySignals {
  readonly navigator: {
    readonly doNotTrack?: string | null;
    readonly globalPrivacyControl?: boolean;
    readonly msDoNotTrack?: string | null;
  };
  /** The page's window; old Internet Explorer and Safari put `doNotTrack` here. */
  readonly window?: object;
}

/** True when the browser asks not to be tracked: Do Not Track or Global Privacy Control. */
export function trackingRefused({ navigator, window }: PrivacySignals): boolean {
  if (navigator.globalPrivacyControl === true) return true;
  const dnt = [
    navigator.doNotTrack,
    window && Reflect.get(window, "doNotTrack"),
    navigator.msDoNotTrack,
  ];
  // "1" in current browsers, "yes" in old Firefox.
  return dnt.some((value) => value === "1" || value === "yes");
}

/**
 * posthog-js options: one $pageview on load, and otherwise only the events the site captures by
 * name (src/page-views/events.ts); state in localStorage only.
 */
export function posthogOptions(config: PageViewConfig): Partial<PostHogConfig> {
  return {
    api_host: config.ingestUrl,
    // One anonymous ID per browser, in localStorage only: no cookie.
    persistence: "localStorage",
    // Exactly one page view, when the page loads; no page leave events.
    capture_pageview: true,
    capture_pageleave: false,
    // Send it now rather than in the next batch, so a short visit is counted too.
    request_batching: false,
    // Nothing captured from the page itself.
    autocapture: false,
    rageclick: false,
    capture_dead_clicks: false,
    capture_heatmaps: false,
    capture_performance: false,
    capture_exceptions: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_product_tours: true,
    disable_conversations: true,
    disable_web_experiments: true,
    // No feature flag or remote config request, and no script loaded from anywhere.
    advanced_disable_flags: true,
    disable_external_dependency_loading: true,
    respect_dnt: true,
  };
}

type PostHogModule = typeof import("posthog-js/dist/module.no-external");

export interface CountOptions extends PrivacySignals {
  /** Where the SDK keeps its state; cleared under Do Not Track or Global Privacy Control. */
  readonly storages?: readonly Storage[];
  /** The page's document and host name, for the cookie cleanup; default the real ones. */
  readonly document?: Pick<Document, "cookie">;
  readonly hostname?: string;
  /** The localStorage the SDK would use; default the page's. */
  readonly localStorage?: () => Storage;
  /** Loads the SDK; the default downloads its chunk only when it is needed. */
  readonly load?: () => Promise<PostHogModule>;
  /** Called with the started SDK, to add the named click and search events (issue #273). */
  readonly onStart?: (posthog: PostHogModule["default"]) => void;
}

/** Prefix of every storage key and cookie posthog-js keeps for this write key. */
export function storagePrefix(writeKey: string): string {
  return `ph_${writeKey}_`;
}

/**
 * The localStorage key the SDK's toolbar writes when a page is opened with a `#__posthog=`
 * authorization link. It holds `token`, `action` and `apiURL`, and the toolbar writes it only
 * when the link's token is the SDK's own write key.
 */
export const TOOLBAR_PARAMS_KEY = "_postHogToolbarParams";

/**
 * The SDK's own localStorage probe (posthog-js `localStore._is_supported`): the same key and
 * the same JSON-encoded value, so it succeeds exactly when the SDK's would. It is removed at
 * once and adds no key the SDK does not write anyway.
 */
const PROBE_KEY = "__mplssupport__";
const PROBE_VALUE = JSON.stringify("xyz");

/**
 * True when localStorage can be written and read back. When it cannot, posthog-js would fall
 * back to a cookie on `.kmsbernard.github.io`, so the site does not start the SDK.
 */
export function localStorageUsable(getStorage: () => Storage = () => localStorage): boolean {
  try {
    const storage = getStorage();
    storage.setItem(PROBE_KEY, PROBE_VALUE);
    const ok = storage.getItem(PROBE_KEY) === PROBE_VALUE;
    storage.removeItem(PROBE_KEY);
    return ok;
  } catch {
    return false;
  }
}

/** The toolbar entry belongs to this site when it carries this site's write key. */
function isOurToolbarEntry(value: string | null, writeKey: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value ?? "null");
    return (
      typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "token") === writeKey
    );
  } catch {
    return false;
  }
}

export interface VisitorState {
  readonly storages: readonly Storage[];
  /** The page's document, for cookies the SDK may have set in an older or fallback mode. */
  readonly document?: Pick<Document, "cookie">;
  /** The page's host name, for the cookie domain the SDK would have used. */
  readonly hostname?: string;
}

/**
 * Removes what the SDK stored for this write key on an earlier visit:
 * - every `ph_<key>_` entry in the given storages;
 * - the toolbar's `_postHogToolbarParams`, but only when it carries this write key (the origin
 *   is shared by every Pages site of the account, and another site's entry is not ours);
 * - any `ph_<key>_` cookie, host-only and on `.<hostname>`, path `/` (the SDK sets none in
 *   this setup; this removes one left by a fallback or an older setup). Nothing is written
 *   to `document.cookie` when no such cookie exists.
 */
export function forgetVisitor(writeKey: string, state: VisitorState): void {
  const prefix = storagePrefix(writeKey);
  for (const storage of state.storages) {
    try {
      const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
      for (const key of keys) {
        if (key?.startsWith(prefix)) storage.removeItem(key);
        else if (key === TOOLBAR_PARAMS_KEY && isOurToolbarEntry(storage.getItem(key), writeKey))
          storage.removeItem(key);
      }
    } catch {
      // Storage the page cannot reach holds nothing it could remove.
    }
  }
  const { document: doc, hostname } = state;
  if (!doc) return;
  try {
    const names = doc.cookie
      .split(";")
      .map((part) => part.split("=")[0]?.trim() ?? "")
      .filter((name) => name.startsWith(prefix));
    for (const name of new Set(names)) {
      const expired = `${name}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`;
      doc.cookie = expired;
      if (hostname) doc.cookie = `${expired}; Domain=.${hostname}`;
    }
  } catch {
    // A document without cookies holds none of ours.
  }
}

/**
 * Starts the SDK, which sends this page load's page view, and resolves to true. Resolves to
 * false without starting it when the browser refuses tracking (after removing what an earlier
 * visit stored) or when localStorage is not usable (checked before the download and again
 * just before `init`, so the SDK can never fall back to a cookie).
 */
export async function countPageView(
  config: PageViewConfig,
  options: CountOptions,
): Promise<boolean> {
  if (trackingRefused(options)) {
    forgetVisitor(config.writeKey, {
      storages: options.storages ?? pageStorages(),
      document: options.document ?? globalThis.document,
      hostname: options.hostname ?? globalThis.location?.hostname,
    });
    return false;
  }
  if (!localStorageUsable(options.localStorage)) return false;
  const load = options.load ?? (() => import("posthog-js/dist/module.no-external"));
  const { default: posthog } = await load();
  // Checked again with no await before init: the download may have taken a while.
  if (!localStorageUsable(options.localStorage)) return false;
  posthog.init(config.writeKey, posthogOptions(config));
  options.onStart?.(posthog);
  return true;
}

/** localStorage and sessionStorage, leaving out whichever the page cannot reach. */
function pageStorages(): Storage[] {
  const storages: Storage[] = [];
  for (const get of [() => localStorage, () => sessionStorage]) {
    try {
      storages.push(get());
    } catch {
      // Blocked storage holds nothing of ours.
    }
  }
  return storages;
}

/** Reads the configuration the footer wrote into the page. */
export function configFromElement(element: Element | null): PageViewConfig | null {
  const ingestUrl = element?.getAttribute("data-ingest-url");
  const writeKey = element?.getAttribute("data-write-key");
  return ingestUrl && writeKey ? { ingestUrl, writeKey } : null;
}
