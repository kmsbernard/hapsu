/**
 * Sends one page view per page load to the docs site's Hapsu instance (issue #250), through
 * the unmodified PostHog web SDK (`posthog-js`).
 *
 * The SDK is imported as its no-external build (`posthog-js/dist/module.no-external`, which
 * PostHog documents as "No external code loading possible"): the extensions it would otherwise
 * download at run time (session recording, surveys, exception capture, toolbar) cannot load.
 * The options below switch every capture feature off as well. (The smaller slim bundle is
 * marked experimental by PostHog, so it is not used.)
 *
 * `persistence: 'memory'` keeps the distinct ID and the session in page memory: no cookie,
 * no localStorage, no sessionStorage. Every page load therefore gets a fresh random ID that
 * no later page load can be linked to.
 *
 * Do Not Track and Global Privacy Control are honoured twice: here, before the SDK is loaded
 * (with either signal on, its code is never downloaded), and by the SDK's own `respect_dnt`.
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

/** posthog-js options: one $pageview on load, nothing else, nothing stored in the browser. */
export function posthogOptions(config: PageViewConfig): Partial<PostHogConfig> {
  return {
    api_host: config.ingestUrl,
    // Identity and session live in page memory only.
    persistence: "memory",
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
  /** Loads the SDK; the default downloads its chunk only when it is needed. */
  readonly load?: () => Promise<PostHogModule>;
}

/**
 * Starts the SDK, which sends this page load's page view. Resolves to false, without loading
 * the SDK, when the browser refuses tracking.
 */
export async function countPageView(
  config: PageViewConfig,
  options: CountOptions,
): Promise<boolean> {
  if (trackingRefused(options)) return false;
  const load = options.load ?? (() => import("posthog-js/dist/module.no-external"));
  const { default: posthog } = await load();
  posthog.init(config.writeKey, posthogOptions(config));
  return true;
}

/** Reads the configuration the footer wrote into the page. */
export function configFromElement(element: Element | null): PageViewConfig | null {
  const ingestUrl = element?.getAttribute("data-ingest-url");
  const writeKey = element?.getAttribute("data-write-key");
  return ingestUrl && writeKey ? { ingestUrl, writeKey } : null;
}
