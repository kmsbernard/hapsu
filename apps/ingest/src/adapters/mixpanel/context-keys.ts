/**
 * Mixpanel `/track` property keys moved (not copied) from `properties` into `context`, and the
 * Segment context path each lands on, matching `packages/schema/tables/events.json` `paths` and
 * brief §6.3 ("Mixpanel Mapping Table" → `context` row).
 *
 * Only documented paths move; keys without a path in `events.json` (`$browser`, `$carrier`,
 * `$brand`, `$wifi`, `$radio`, `$initial_referrer`, `$referring_domain`, etc.) stay in `properties`.
 */
export const CONTEXT_KEY_PATHS: readonly (readonly [key: string, path: readonly string[]])[] = [
  // OS (`$os_version` is stringified when numeric before being moved; see normalize.ts)
  ["$os", ["os", "name"]],
  ["$os_version", ["os", "version"]],
  // App
  ["$app_version_string", ["app", "version"]],
  ["$app_build_number", ["app", "build"]],
  // Device (`$device_id` is also included in `about` for `h1:` hashing)
  ["$device_id", ["device", "id"]],
  ["$manufacturer", ["device", "manufacturer"]],
  ["$model", ["device", "model"]],
  // Screen
  ["$screen_width", ["screen", "width"]],
  ["$screen_height", ["screen", "height"]],
  // Library
  ["mp_lib", ["library", "name"]],
  ["$lib_version", ["library", "version"]],
];

/**
 * Page and campaign keys on `/track` moved into `context` and kept in the `h1:` hash input
 * `about` under their wire names (brief §6.3: two page views at one instant with different URLs
 * or campaigns are distinct events).
 */
export const EVENT_CONTEXT_KEY_PATHS: readonly (readonly [key: string, path: readonly string[]])[] =
  [
    // Page
    ["$current_url", ["page", "url"]],
    ["current_url_path", ["page", "path"]],
    ["current_url_search", ["page", "search"]],
    ["$referrer", ["page", "referrer"]],
    // Campaign
    ["utm_source", ["campaign", "source"]],
    ["utm_medium", ["campaign", "medium"]],
    ["utm_campaign", ["campaign", "name"]],
    ["utm_term", ["campaign", "term"]],
    ["utm_content", ["campaign", "content"]],
  ];

/** `$mp_web_page_view`: `current_page_title` moves to `context.page.title`. */
export const PAGE_TITLE_PATH: readonly string[] = ["page", "title"];
/** `/engage`: `$device_id` moves to `context.device.id`. */
export const DEVICE_ID_PATH: readonly string[] = ["device", "id"];
/** `/groups`: `$group_id` moves to `context.groupId`. */
export const GROUP_ID_PATH: readonly string[] = ["groupId"];
/** `/groups`: `$group_key` moves to `context.hapsu.group_type`. */
export const GROUP_TYPE_PATH: readonly string[] = ["hapsu", "group_type"];
/** Where an IP address is stored when `PRIVACY_COLLECT_IP` is enabled. */
export const IP_PATH: readonly string[] = ["ip"];
/** Context path of Hapsu's network-location enrichment (client senders without `ip=0`). */
export const GEO_PATH: readonly string[] = ["hapsu", "geo"];

/** Marker for "no referrer"; not a URL, so not moved to `context.page.referrer`. */
export const DIRECT_REFERRER = "$direct";

/**
 * Mixpanel URL keys stripped of query strings and fragments when `PRIVACY_STRIP_URL_QUERY` is on
 * (brief §6.3: `$current_url`, `$referrer`, `$initial_referrer` across `properties`, `context.page`,
 * and `$set` / `$set_once` of a profile update).
 */
export const PAGE_URL_KEYS: readonly string[] = ["$current_url", "$referrer", "$initial_referrer"];

/** Mixpanel query-string key removed when `PRIVACY_STRIP_URL_QUERY` is on. */
export const PAGE_SEARCH_KEYS: readonly string[] = ["current_url_search"];

/** IP keys dropped from `properties` / `traits` regardless of privacy settings. */
export const IP_KEYS: readonly string[] = ["ip", "$ip"];
