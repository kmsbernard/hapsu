import { normalizeOsName, type Platform } from "@hapsu/core";

/**
 * Mixpanel sender classification from `properties.mp_lib` (brief §6.2 "Mixpanel Adapter" →
 * "Sender class", amendment 13).
 *
 * - `server`: strict allowlist only (`SERVER_LIBS`), verified directly from each official
 *   Mixpanel server SDK's source code. Never inferred for unlisted libraries and never overridden
 *   to client by payload fields. `platform = 'server'`, device columns NULL, no Geo, and
 *   `observed` identity edges (brief §6.3).
 * - `client`: explicit client allowlist (`CLIENT_LIBS`), including standalone native apps
 *   (`swift`, `iphone`, `android` per amendment 13) alongside `web` and `react-native`.
 *   Receives Geo unless the request specifies `ip=0`.
 * - `unknown`: any other `mp_lib` value, or none (and always for `/engage` and `/groups`, which
 *   carry no reliable sender marker). Device columns from payload on `/track`, platform from `$os`,
 *   no Geo, no `observed` edges, and no `sender_inferred`.
 */
export type MixpanelSenderKind = "server" | "client" | "unknown";

export interface MixpanelSenderClass {
  readonly kind: MixpanelSenderKind;
  /** Platform implied by `mp_lib` alone; null means derive from `$os`. */
  readonly platform: Platform | null;
}

/**
 * `mp_lib` values of official Mixpanel server SDKs, verified directly from each library's source:
 * - `python`: `mixpanel/mixpanel-python` (`mixpanel/__init__.py`: `"mp_lib": "python"`)
 * - `node`: `mixpanel/mixpanel-node` (`packages/mixpanel/lib/mixpanel-node.js`: `properties.mp_lib = "node"`)
 * - `ruby`: `mixpanel/mixpanel-ruby` (`lib/mixpanel-ruby/events.rb`: `'mp_lib' => 'ruby'`)
 * - `jdk`: `mixpanel/mixpanel-java` (`src/main/java/com/mixpanel/mixpanelapi/MessageBuilder.java`: `propertiesObj.put("mp_lib", "jdk")`)
 * - `go`: `mixpanel/mixpanel-go` (`mixpanel.go`: `goLib = "go"`)
 * - `php`: `mixpanel/mixpanel-php` (`lib/Producers/MixpanelEvents.php`: `"mp_lib" => "php"`)
 */
export const SERVER_LIBS: ReadonlySet<string> = new Set([
  "python",
  "node",
  "ruby",
  "jdk",
  "go",
  "php",
]);

/**
 * `mp_lib` values of Mixpanel client SDKs and the platform each implies (`null`: derive from `$os`).
 * Standalone native apps (`swift`, `iphone`, `android`) are classified as clients (amendment 13).
 */
export const CLIENT_LIBS: ReadonlyMap<string, Platform | null> = new Map<string, Platform | null>([
  ["web", "web"],
  ["react-native", null],
  ["swift", "ios"],
  ["iphone", "ios"],
  ["android", "android"],
]);

/** Platform from a device `$os` name (brief §6.2 & §6.3: `ios`/`ipados` → `ios`, `android` → `android`, else `unknown`). */
export function platformFromOsName(osName: string | null): Platform {
  switch (normalizeOsName(osName)) {
    case "ios":
    case "ipados":
      return "ios";
    case "android":
      return "android";
    default:
      return "unknown";
  }
}

/** Classifies a Mixpanel `/track` event's sender from its cleaned `mp_lib` value. */
export function classifyMixpanelLib(lib: string | null): MixpanelSenderClass {
  const name = lib?.trim().toLowerCase() ?? "";
  if (SERVER_LIBS.has(name)) {
    return { kind: "server", platform: "server" };
  }
  const platform = CLIENT_LIBS.get(name);
  if (platform !== undefined) {
    return { kind: "client", platform };
  }
  return { kind: "unknown", platform: null };
}
