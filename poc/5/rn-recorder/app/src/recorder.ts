// Client for the recorder's control API (/_rec/ on the same port the SDKs send to). These
// requests are never recorded as SDK traffic.
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { Platform } from "react-native";
import { resolveSdkVersions, type SdkVersions } from "./config";

export interface Step {
  ko: string;
  do?: string;
  /** `hapsu_step` value this step sends. Copied onto the SDK call by `actionArgs`. */
  marker?: string;
  args?: Record<string, unknown>;
  proxy?: "fail" | "recover" | "mark";
  manual?: "background" | "kill_and_relaunch" | "wait";
  wait_s?: number;
  phase?: string;
}

export interface Scenario {
  id: string;
  group: string;
  minutes: number;
  sdks: ("segment" | "posthog" | "mixpanel")[];
  title_ko: string;
  start_ko?: string;
  expect_ko: string;
  retry?: {
    status?: number;
    retry_after?: number;
    drop?: boolean;
    body?: unknown;
    delay_ms?: number;
    times?: number;
    probe_events: number;
    sdk?: string;
  };
  steps: Step[];
}

export interface RecentRequest {
  seq: number;
  t: string;
  sdk: string | null;
  method: string;
  path: string;
  status: number;
  answered_by: string;
  events: number | null;
  names: string[];
  attempt: number;
  bytes: number;
  rows: number | null;
}

export interface Status {
  session: string;
  upstream: string;
  run: {
    id: string;
    scenario: string;
    title_ko: string | null;
    elapsed_s: number;
    step: number;
    steps_total: number;
    phase: string | null;
    requests: number;
    by_status: Record<string, number>;
    by_sdk: Record<string, { requests: number; failed: number; last_status: number | null }>;
    recent: RecentRequest[];
  } | null;
  plan: {
    status?: number;
    times: number;
    sdk?: string;
    protocol?: string;
    action?: string;
    retryAfter?: number;
    delayMs?: number;
    body?: unknown;
  }[];
}

export class RecorderClient {
  constructor(readonly base: string) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}/_rec${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  }

  status(): Promise<Status> {
    return this.call("GET", "/status");
  }

  scenarios(): Promise<{ scenarios: Scenario[] }> {
    return this.call("GET", "/scenarios");
  }

  start(scenario: string): Promise<Status> {
    return this.call("POST", "/start", { scenario });
  }

  stop(): Promise<unknown> {
    return this.call("POST", "/stop");
  }

  step(index: number): Promise<{ index: number; step: Step | null }> {
    return this.call("POST", "/step", { index });
  }

  fail(status: number, times = -1): Promise<unknown> {
    return this.call("POST", "/fail", { status, times });
  }

  recover(): Promise<unknown> {
    return this.call("POST", "/recover");
  }

  mark(label: string, data?: unknown): Promise<unknown> {
    return this.call("POST", "/mark", { label, data });
  }

  appState(state: string): Promise<unknown> {
    return this.call("POST", "/appstate", { state });
  }

  device(
    event: "app_start" | "device",
    runtimeSdkVersions?: Readonly<Partial<SdkVersions>>,
  ): Promise<unknown> {
    const rn = Platform.constants.reactNativeVersion;
    return this.call("POST", "/device", {
      event,
      device: {
        platform: Platform.OS,
        os_version: Device.osVersion ?? String(Platform.Version),
        os_name: Device.osName,
        model: Device.modelName,
        manufacturer: Device.manufacturer,
        is_device: Device.isDevice,
        app_version: Application.nativeApplicationVersion,
        app_build: Application.nativeBuildVersion,
        react_native: `${rn.major}.${rn.minor}.${rn.patch}`,
        expo_sdk: Constants.expoConfig?.sdkVersion ?? null,
        sdk_versions: resolveSdkVersions(runtimeSdkVersions),
        proxy_url: this.base,
      },
    });
  }
}
