import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { expect } from "vitest";
import pyAlias from "../../../../../fixtures/posthog/python/7.91.4/alias-1.json";
import pyCaptureException from "../../../../../fixtures/posthog/python/7.91.4/capture_exception-1.json";
import pyCaptureGroupsSession from "../../../../../fixtures/posthog/python/7.91.4/capture_groups_session-1.json";
import pyCaptureGzip from "../../../../../fixtures/posthog/python/7.91.4/capture_gzip-1.json";
import pyCapturePersonless from "../../../../../fixtures/posthog/python/7.91.4/capture_personless-1.json";
import pySendFlags1 from "../../../../../fixtures/posthog/python/7.91.4/capture_send_feature_flags-1.json";
import pySendFlags2 from "../../../../../fixtures/posthog/python/7.91.4/capture_send_feature_flags-2.json";
import pyCapture from "../../../../../fixtures/posthog/python/7.91.4/capture-1.json";
import pyFeatureEnabled1 from "../../../../../fixtures/posthog/python/7.91.4/feature_enabled-1.json";
import pyFeatureEnabled2 from "../../../../../fixtures/posthog/python/7.91.4/feature_enabled-2.json";
import pyGroupIdentify from "../../../../../fixtures/posthog/python/7.91.4/group_identify-1.json";
import pyIdentifyManual from "../../../../../fixtures/posthog/python/7.91.4/identify_manual-1.json";
import pyLocalEval1 from "../../../../../fixtures/posthog/python/7.91.4/local_evaluation-1.json";
import pyLocalEval2 from "../../../../../fixtures/posthog/python/7.91.4/local_evaluation-2.json";
import pyLocalEval3 from "../../../../../fixtures/posthog/python/7.91.4/local_evaluation-3.json";
import pySetOnce from "../../../../../fixtures/posthog/python/7.91.4/set_once-1.json";
import pySet from "../../../../../fixtures/posthog/python/7.91.4/set-1.json";
import rnAndroid from "../../../../../fixtures/posthog/react-native/4.87.3/android-1.json";
import rnAnonymousSession from "../../../../../fixtures/posthog/react-native/4.87.3/anonymous_session-1.json";
import rnFlags from "../../../../../fixtures/posthog/react-native/4.87.3/flags-1.json";
import rnIdentify from "../../../../../fixtures/posthog/react-native/4.87.3/identify-1.json";
import rnMisc from "../../../../../fixtures/posthog/react-native/4.87.3/misc-1.json";
import rnReidentify from "../../../../../fixtures/posthog/react-native/4.87.3/reidentify-1.json";
import rnRemoteConfig from "../../../../../fixtures/posthog/react-native/4.87.3/remote_config-1.json";
import type { NormalizeResult, RequestInfo } from "../../../src/adapters/types.ts";
import { DEFAULT_LIMITS } from "../../../src/pipeline/limits.ts";
import { checkRow } from "../../../src/pipeline/validate.ts";

/** One recorded or constructed request (see fixtures/posthog/README.md). */
export interface Fixture {
  readonly scenario: string;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
  readonly raw_body_base64?: string;
}

export const PYTHON_FIXTURES = {
  alias: pyAlias,
  capture: pyCapture,
  captureException: pyCaptureException,
  captureGroupsSession: pyCaptureGroupsSession,
  captureGzip: pyCaptureGzip,
  capturePersonless: pyCapturePersonless,
  sendFeatureFlagsFlags: pySendFlags1,
  sendFeatureFlagsBatch: pySendFlags2,
  featureEnabledFlags: pyFeatureEnabled1,
  featureEnabledBatch: pyFeatureEnabled2,
  groupIdentify: pyGroupIdentify,
  identifyManual: pyIdentifyManual,
  localEvaluationDefinitions: pyLocalEval1,
  localEvaluationFlags: pyLocalEval2,
  localEvaluationBatch: pyLocalEval3,
  set: pySet,
  setOnce: pySetOnce,
} satisfies Record<string, Fixture>;

export const RN_FIXTURES = {
  android: rnAndroid,
  anonymousSession: rnAnonymousSession,
  flags: rnFlags,
  identify: rnIdentify,
  misc: rnMisc,
  reidentify: rnReidentify,
  remoteConfig: rnRemoteConfig,
} satisfies Record<string, Fixture>;

export function requestOf(fixture: Fixture): RequestInfo {
  return {
    method: fixture.method,
    path: fixture.path,
    query: new URLSearchParams(fixture.query),
    headers: new Headers(fixture.headers),
  };
}

export function bodyBytes(fixture: Fixture): Uint8Array {
  return new TextEncoder().encode(fixture.body ?? "");
}

export function requestInfo(
  options: { path?: string; query?: string; headers?: Record<string, string> } = {},
): RequestInfo {
  return {
    method: "POST",
    path: options.path ?? "/batch/",
    query: new URLSearchParams(options.query ?? ""),
    headers: new Headers(options.headers ?? { "content-type": "application/json" }),
  };
}

export function utf8Body(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/** Every produced row must pass the stream validators and the send layer's checkRow. */
export function expectSendable(result: NormalizeResult): void {
  for (const row of result.events) {
    expect(eventsRowSchema.safeParse(row).success, JSON.stringify(row)).toBe(true);
    expect(checkRow("events", row, DEFAULT_LIMITS).ok).toBe(true);
  }
  for (const edge of result.identityEdges) {
    expect(identityEdgesRowSchema.safeParse(edge).success, JSON.stringify(edge)).toBe(true);
    expect(checkRow("identity_edges", edge, DEFAULT_LIMITS).ok).toBe(true);
  }
}
