import type { Platform } from "@hapsu/core";

/**
 * How an event's sender is treated, decided from `context.library.name` (brief 6.2 common
 * rule 1: client SDK requests are told apart by Segment `context.library`).
 *
 * - `server`: `platform = 'server'`, device columns NULL, no `request.cf` geo, and
 *   `observed` identity edges (brief 6.3 send condition ②).
 * - `client`: device columns from `context`, `request.cf` geo applied.
 * - `unknown` (no library or one not listed here, e.g. a direct HTTP API call): device columns
 *   from `context`, but no geo and no `observed` edges, because the sender may well be a
 *   server and geo would then be the data center's country.
 */
export type SenderKind = "server" | "client" | "unknown";

export interface SenderClass {
  readonly kind: SenderKind;
  /** Platform implied by the library alone; null means "derive it from `context.os.name`". */
  readonly platform: Platform | null;
}

// Segment server libraries. Names as the SDKs write them to context.library.name, lowercased.
const SERVER_LIBRARIES: ReadonlySet<string> = new Set([
  "analytics-python",
  "analytics-node",
  "@segment/analytics-node",
  "analytics-go",
  "analytics-ruby",
  "analytics-java",
  "analytics-php",
  "analytics.net",
]);

// Segment client libraries and the platform each implies (null: from context.os.name).
const CLIENT_LIBRARIES: ReadonlyMap<string, Platform | null> = new Map<string, Platform | null>([
  ["analytics-react-native", null],
  ["analytics-swift", null],
  ["analytics-ios", "ios"],
  ["analytics-android", "android"],
  ["analytics.js", "web"],
  ["analytics-next", "web"],
]);

/** Classifies an event's sender from its (already cleaned) `context.library.name`. */
export function classifyLibrary(libraryName: string | null): SenderClass {
  const name = libraryName?.trim().toLowerCase() ?? "";
  if (SERVER_LIBRARIES.has(name)) return { kind: "server", platform: "server" };
  const platform = CLIENT_LIBRARIES.get(name);
  if (platform !== undefined) return { kind: "client", platform };
  return { kind: "unknown", platform: null };
}

/**
 * Platform from a device OS name. iPadOS (what `UIDevice.systemName` reports on iPads, which
 * the React Native SDK forwards as `context.os.name`) counts as `ios`.
 */
export function platformFromOsName(osName: string | null): Platform {
  switch (osName) {
    case "ios":
    case "ipados":
      return "ios";
    case "android":
      return "android";
    default:
      return "unknown";
  }
}
