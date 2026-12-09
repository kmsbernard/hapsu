// Pure recorder URL resolution helper shared between `app/src/config.ts` and offline unit tests.
// Kept free of React Native / Expo native imports so Vitest can exercise the exact precedence
// logic on Linux and macOS without a simulator.

export interface RecorderUrlEnv {
  readonly EXPO_PUBLIC_HAPSU_RECORDER?: string | undefined;
  readonly EXPO_PUBLIC_HAPSU_RECORDER_PORT?: string | undefined;
  readonly EXPO_PUBLIC_HAPSU_RECORDER_FORCE?: string | undefined;
  readonly EXPO_PUBLIC_HAPSU_UNATTENDED?: string | undefined;
}

export interface ResolveRecorderUrlDeps {
  readonly env: RecorderUrlEnv;
  readonly getSavedUrl: () => Promise<string | null>;
  readonly clearSavedUrl?: (() => Promise<void>) | undefined;
  readonly platformOs: string;
  readonly isDevice: boolean;
  readonly metroHost: () => string | null;
}

/**
 * Resolves the recorder base URL.
 *
 * When `EXPO_PUBLIC_HAPSU_RECORDER_FORCE=1` or `EXPO_PUBLIC_HAPSU_UNATTENDED=1` is set
 * (unattended scratch recordings), the local stub URL is strictly authoritative: any stale
 * AsyncStorage `hapsu.recorderUrl` override is ignored (and cleared when storage is writable)
 * before SDK clients initialize.
 *
 * In interactive manual mode (neither flag set), precedence remains:
 * saved in app -> `EXPO_PUBLIC_HAPSU_RECORDER` -> Android emulator `10.0.2.2` ->
 * Metro host (physical device) -> loopback.
 */
export async function resolveRecorderUrlWithDeps(
  deps: ResolveRecorderUrlDeps,
): Promise<{ url: string; source: string }> {
  const defaultPort = deps.env.EXPO_PUBLIC_HAPSU_RECORDER_PORT ?? "8787";
  const envUrl = deps.env.EXPO_PUBLIC_HAPSU_RECORDER?.trim();
  const forceAuthoritative =
    deps.env.EXPO_PUBLIC_HAPSU_RECORDER_FORCE === "1" ||
    deps.env.EXPO_PUBLIC_HAPSU_UNATTENDED === "1";

  if (forceAuthoritative) {
    try {
      await deps.clearSavedUrl?.();
    } catch {
      // Storage unavailable: still ignore any saved override and use the local stub URL.
    }
    if (envUrl) {
      return {
        url: envUrl.replace(/\/$/, ""),
        source: "EXPO_PUBLIC_HAPSU_RECORDER (forced)",
      };
    }
    const host = deps.platformOs === "android" && !deps.isDevice ? "10.0.2.2" : "127.0.0.1";
    return {
      url: `http://${host}:${defaultPort}`,
      source: "loopback (forced)",
    };
  }

  try {
    const saved = await deps.getSavedUrl();
    if (saved) return { url: saved, source: "saved in app" };
  } catch {
    // Storage unavailable: fall through.
  }
  if (envUrl) return { url: envUrl.replace(/\/$/, ""), source: "EXPO_PUBLIC_HAPSU_RECORDER" };
  if (deps.platformOs === "android" && !deps.isDevice) {
    return { url: `http://10.0.2.2:${defaultPort}`, source: "Android emulator" };
  }
  const host = deps.metroHost();
  if (host && host !== "localhost" && host !== "127.0.0.1") {
    return { url: `http://${host}:${defaultPort}`, source: "Metro host" };
  }
  const loopback = deps.platformOs === "android" ? "localhost" : "127.0.0.1";
  return { url: `http://${loopback}:${defaultPort}`, source: "loopback" };
}
