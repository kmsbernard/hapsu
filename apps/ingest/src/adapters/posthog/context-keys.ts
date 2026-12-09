/**
 * PostHog `$` property keys moved (not copied) from `properties` into `context`, and the Segment
 * context path each lands on, so both protocols share one `context` dialect (brief 6.3, mapping
 * table `context` row: `$os*`, `$app_*`, `$device_*`, `$locale`, `$timezone`, `$screen_*`, `$lib*`).
 *
 * The list is explicit: a key of those families that is not listed here stays in `properties`.
 * Order matters when two keys share a path: the first key present claims it, and a later key
 * whose path is already taken stays in `properties`, so nothing is lost.
 *
 * `$screen_name` is not here: it becomes the `view_name` column on `$screen` events and
 * `context.hapsu.current_view_name` on every other event (see normalize.ts).
 *
 * Paths under `hapsu` hold values Hapsu defines; the rest of `context` is Segment's spec.
 */
export const CONTEXT_KEY_PATHS: readonly (readonly [key: string, path: readonly string[]])[] = [
  // OS. posthog-react-native sends $os_name; posthog-python and posthog-js send $os.
  ["$os_name", ["os", "name"]],
  ["$os", ["os", "name"]],
  ["$os_version", ["os", "version"]],
  // Linux distribution from posthog-python. Segment has no field; kept under os.
  ["$os_distro", ["os", "distro"]],
  // App
  ["$app_name", ["app", "name"]],
  ["$app_version", ["app", "version"]],
  ["$app_build", ["app", "build"]],
  ["$app_namespace", ["app", "namespace"]],
  // The app's UI language (posthog-react-native). Segment has no field; kept under app.
  ["$app_language", ["app", "language"]],
  // Device
  ["$device_id", ["device", "id"]],
  // PostHog's device class ("Mobile", ...). Segment's device.type holds the platform ("ios"),
  // a different vocabulary, so the value gets its own path.
  ["$device_type", ["hapsu", "device_class"]],
  ["$device_manufacturer", ["device", "manufacturer"]],
  ["$device_model", ["device", "model"]],
  ["$device_name", ["device", "name"]],
  // Locale
  ["$locale", ["locale"]],
  ["$timezone", ["timezone"]],
  // Screen
  ["$screen_width", ["screen", "width"]],
  ["$screen_height", ["screen", "height"]],
  ["$screen_density", ["screen", "density"]],
  // Browser User-Agent string (posthog-js). Dropped instead when the deployment turns
  // User-Agent collection off.
  ["$raw_user_agent", ["userAgent"]],
  // Library
  ["$lib", ["library", "name"]],
  ["$lib_version", ["library", "version"]],
];

/**
 * Keys that say what the event was about (which page, which campaign, which groups), moved to
 * `context` like the ones above. Unlike those, they stay part of the `h1:` event ID input:
 * two page views at the same instant that differ only by URL are two events.
 */
export const EVENT_CONTEXT_KEY_PATHS: readonly (readonly [key: string, path: readonly string[]])[] =
  [
    // Page (posthog-js)
    ["$current_url", ["page", "url"]],
    ["$pathname", ["page", "path"]],
    ["$referrer", ["page", "referrer"]],
    // Campaign (posthog-js reads these from the URL's query string)
    ["utm_source", ["campaign", "source"]],
    ["utm_medium", ["campaign", "medium"]],
    ["utm_campaign", ["campaign", "name"]],
    ["utm_term", ["campaign", "term"]],
    ["utm_content", ["campaign", "content"]],
    // Group membership of the event: { <group type>: <group key> }.
    ["$groups", ["hapsu", "groups"]],
  ];

/** `$pageview`: the document title, sent un-prefixed as `title`. */
export const PAGE_TITLE_PATH: readonly string[] = ["page", "title"];

/** Where an IP address is stored when the deployment collects one. Segment's own path. */
export const IP_PATH: readonly string[] = ["ip"];

/**
 * Privacy settings name the posthog-js fields they cover and the containers the SDK puts them
 * in. Nothing else is inspected: an app's own property called `url` or `ip` is the app's.
 *
 * Containers: `properties`, the `$set` and `$set_once` objects inside it (posthog-js repeats
 * current and first-touch values there), and `traits` (which is `$set`, moved).
 */
/** The page and referrer URLs and paths posthog-js writes in those containers. */
export const PAGE_URL_KEYS: readonly string[] = [
  "$current_url",
  "$referrer",
  "$pathname",
  "$initial_current_url",
  "$initial_referrer",
  "$initial_pathname",
  "$session_entry_url",
  "$session_entry_referrer",
  "$session_entry_pathname",
  "$prev_pageview_pathname",
];
/** The IP key. Never kept in those containers, whatever the settings are. */
export const IP_KEYS: readonly string[] = ["$ip"];
/** The User-Agent keys, removed from those containers when User-Agent collection is off. */
export const USER_AGENT_KEYS: readonly string[] = ["$raw_user_agent", "$initial_raw_user_agent"];

/**
 * `$web_vitals` events: each `$web_vitals_<metric>_event` object repeats the page URL under
 * these two keys. Other URLs inside a metric (`attribution.url`) name a resource, not the
 * page, and are outside what the setting promises.
 */
export const WEB_VITALS_EVENT = "$web_vitals";
export const WEB_VITALS_METRIC_KEY = /^\$web_vitals_.+_event$/;
export const WEB_VITALS_PAGE_URL_KEYS: readonly string[] = ["$current_url", "navigationURL"];

/** `$$heatmap` events: `$heatmap_data` is an object keyed by the full page URL. */
export const HEATMAP_EVENT = "$$heatmap";
export const HEATMAP_DATA_KEY = "$heatmap_data";

/** PostHog's marker for "no referrer". Not a URL, so it is not moved to `context.page`. */
export const DIRECT_REFERRER = "$direct";

/** Context path of the current screen name on events other than `$screen`. */
export const CURRENT_VIEW_NAME_PATH: readonly string[] = ["hapsu", "current_view_name"];
/** Context path of Hapsu's network-location enrichment. */
export const GEO_PATH: readonly string[] = ["hapsu", "geo"];
/** Context path marking that an unlisted sender was inferred as client via mobile payload signals. */
export const SENDER_INFERRED_PATH: readonly string[] = ["hapsu", "sender_inferred"];
/** `$groupidentify`: the group being described. Same path as Segment's `groupId`. */
export const GROUP_ID_PATH: readonly string[] = ["groupId"];
/** `$groupidentify`: the type of the group being described. Segment groups are untyped. */
export const GROUP_TYPE_PATH: readonly string[] = ["hapsu", "group_type"];
