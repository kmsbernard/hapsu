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
 * `context.current_view_name` on every other event (see normalize.ts).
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
  ["$device_type", ["device", "type"]],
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
  // Library
  ["$lib", ["library", "name"]],
  ["$lib_version", ["library", "version"]],
];

/** Context path of the current screen name on events other than `$screen`. */
export const CURRENT_VIEW_NAME_PATH: readonly string[] = ["current_view_name"];
