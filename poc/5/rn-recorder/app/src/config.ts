import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { NativeModules, Platform } from "react-native";

/** Pinned SDK versions; the self-test checks they match package.json. */
export const SDK_VERSIONS = {
  "@segment/analytics-react-native": "2.24.2",
  "posthog-react-native": "4.87.3",
  "mixpanel-react-native": "4.1.0",
} as const;

/** The fixture keys (fixtures/*\/README.md). The recorder replaces any other key with these. */
export const SEGMENT_WRITE_KEY = "FAKE_WRITE_KEY_rn";
export const POSTHOG_API_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00";
export const MIXPANEL_TOKEN = "FAKE_MIXPANEL_TOKEN_rn0000000001";

const OVERRIDE_KEY = "hapsu.recorderUrl";
const DEFAULT_PORT = process.env.EXPO_PUBLIC_HAPSU_RECORDER_PORT ?? "8787";

/** Host of the Metro server this debug build loaded its bundle from, if known. */
function metroHost(): string | null {
  const hostUri = Constants.expoConfig?.hostUri;
  if (hostUri) return hostUri.split(":")[0] ?? null;
  const sourceCode = (NativeModules as Record<string, unknown>).SourceCode as
    | { getConstants?: () => { scriptURL?: string }; scriptURL?: string }
    | undefined;
  const scriptURL = sourceCode?.getConstants?.().scriptURL ?? sourceCode?.scriptURL;
  if (!scriptURL) return null;
  const match = /^https?:\/\/([^/:]+)/.exec(scriptURL);
  return match?.[1] ?? null;
}

/**
 * Where the recorder is, in order: the URL saved in the app, `EXPO_PUBLIC_HAPSU_RECORDER` at
 * bundle time, 10.0.2.2 on the Android emulator, the Metro host on a device, else loopback
 * (iOS simulator; Android device over USB with `adb reverse`).
 */
export async function resolveRecorderUrl(): Promise<{ url: string; source: string }> {
  try {
    const saved = await AsyncStorage.getItem(OVERRIDE_KEY);
    if (saved) return { url: saved, source: "saved in app" };
  } catch {
    // Storage unavailable: fall through.
  }
  const env = process.env.EXPO_PUBLIC_HAPSU_RECORDER;
  if (env) return { url: env.replace(/\/$/, ""), source: "EXPO_PUBLIC_HAPSU_RECORDER" };
  if (Platform.OS === "android" && !Device.isDevice) {
    return { url: `http://10.0.2.2:${DEFAULT_PORT}`, source: "Android emulator" };
  }
  const host = metroHost();
  if (host && host !== "localhost" && host !== "127.0.0.1") {
    return { url: `http://${host}:${DEFAULT_PORT}`, source: "Metro host" };
  }
  const loopback = Platform.OS === "android" ? "localhost" : "127.0.0.1";
  return { url: `http://${loopback}:${DEFAULT_PORT}`, source: "loopback" };
}

export async function saveRecorderUrl(url: string | null): Promise<void> {
  if (url === null || url.trim() === "") await AsyncStorage.removeItem(OVERRIDE_KEY);
  else await AsyncStorage.setItem(OVERRIDE_KEY, url.trim().replace(/\/$/, ""));
}
