import { normalizeOsName, type Platform } from "@hapsu/core";

/**
 * How an event's sender is treated (brief 6.2 common rule 1, decision #19):
 *
 * - `server`: strict allowlist only (`SERVER_LIBRARIES`). Never inferred for unlisted libraries
 *   and never overridden to client by payload fields. `platform = 'server'`, device columns NULL,
 *   no `request.cf` geo, and `observed` identity edges (brief 6.3 send condition ②).
 * - `client`: explicit client SDK allowlist (`CLIENT_LIBRARIES`), `analytics-kotlin` guarded by
 *   Android `context.os.name`, or unlisted-library mobile-payload fallback (iOS/iPadOS/Android OS
 *   + non-empty string `context.device.model` or `context.device.id`, never User-Agent). Device
 *   columns from `context`, `request.cf` geo applied. When classified via the mobile-payload
 *   fallback, `inferred = true` so the adapter stamps `context.hapsu.sender_inferred = true`.
 * - `unknown`: `analytics-kotlin` without Android OS (e.g. JVM server) or an unlisted/absent
 *   library without mobile device proof. Device columns from `context`, but no geo and no
 *   `observed` edges, because the sender may well be a server.
 */
export type SenderKind = "server" | "client" | "unknown";

export interface SenderClass {
  readonly kind: SenderKind;
  /** Platform implied by the library alone; null means "derive it from `context.os.name`". */
  readonly platform: Platform | null;
  /** True when `kind === "client"` was inferred via the mobile-payload fallback. */
  readonly inferred: boolean;
}

export interface SenderSignals {
  /** Raw or normalized OS name from `context.os.name`, if any. */
  readonly osName?: string | null;
  /** True when `context.device.model` or `context.device.id` is a non-empty string. */
  readonly hasDeviceIdentity?: boolean;
}

// Segment server libraries. Strict allowlist; names as written to context.library.name, lowercased.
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

/**
 * Classifies an event's sender from its (already cleaned) `context.library.name` and explicit
 * payload signals (never HTTP User-Agent headers).
 */
export function classifyLibrary(libraryName: string | null, signals?: SenderSignals): SenderClass {
  const name = libraryName?.trim().toLowerCase() ?? "";
  if (SERVER_LIBRARIES.has(name)) {
    return { kind: "server", platform: "server", inferred: false };
  }
  const platform = CLIENT_LIBRARIES.get(name);
  if (platform !== undefined) {
    return { kind: "client", platform, inferred: false };
  }
  const os = normalizeOsName(signals?.osName);
  // Dual-use SDK (Android mobile + JVM server): client ONLY when context.os.name is Android;
  // otherwise unknown (never inferred client, never server).
  if (name === "analytics-kotlin") {
    return os === "android"
      ? { kind: "client", platform: "android", inferred: false }
      : { kind: "unknown", platform: null, inferred: false };
  }
  // Unlisted library fallback: infer client ONLY when payload proves a mobile device
  // (iOS/iPadOS/Android OS + non-empty string device.model or device.id).
  const mobilePlatform = platformFromOsName(os);
  if (mobilePlatform !== "unknown" && signals?.hasDeviceIdentity === true) {
    return { kind: "client", platform: mobilePlatform, inferred: true };
  }
  return { kind: "unknown", platform: null, inferred: false };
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
