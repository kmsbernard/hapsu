import type { Format2FixtureFile } from "@hapsu/harness/core";
import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { expect } from "vitest";
import pyAlias from "../../../../../fixtures/posthog/python/7.91.4/recorded/alias-1.json";
import pyCaptureException from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_exception-1.json";
import pyCaptureGroupsSession from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_groups_session-1.json";
import pyCaptureGzip from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_gzip-1.json";
import pyCapturePersonless from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_personless-1.json";
import pySendFlags1 from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_send_feature_flags-1.json";
import pySendFlags2 from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_send_feature_flags-2.json";
import pyCapture from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture-1.json";
import pyFeatureEnabled1 from "../../../../../fixtures/posthog/python/7.91.4/recorded/feature_enabled-1.json";
import pyFeatureEnabled2 from "../../../../../fixtures/posthog/python/7.91.4/recorded/feature_enabled-2.json";
import pyGroupIdentify from "../../../../../fixtures/posthog/python/7.91.4/recorded/group_identify-1.json";
import pyIdentifyManual from "../../../../../fixtures/posthog/python/7.91.4/recorded/identify_manual-1.json";
import pyLocalEval1 from "../../../../../fixtures/posthog/python/7.91.4/recorded/local_evaluation-1.json";
import pyLocalEval2 from "../../../../../fixtures/posthog/python/7.91.4/recorded/local_evaluation-2.json";
import pyLocalEval3 from "../../../../../fixtures/posthog/python/7.91.4/recorded/local_evaluation-3.json";
import pySetOnce from "../../../../../fixtures/posthog/python/7.91.4/recorded/set_once-1.json";
import pySet from "../../../../../fixtures/posthog/python/7.91.4/recorded/set-1.json";
import rnAndroid from "../../../../../fixtures/posthog/rn-android/4.87.3/constructed/android-1.json";
import rnAnonymousSession from "../../../../../fixtures/posthog/rn-ios/4.87.3/constructed/anonymous_session-1.json";
import rnFlags from "../../../../../fixtures/posthog/rn-ios/4.87.3/constructed/flags-1.json";
import rnIdentify from "../../../../../fixtures/posthog/rn-ios/4.87.3/constructed/identify-1.json";
import rnMisc from "../../../../../fixtures/posthog/rn-ios/4.87.3/constructed/misc-1.json";
import rnReidentify from "../../../../../fixtures/posthog/rn-ios/4.87.3/constructed/reidentify-1.json";
import rnRemoteConfig from "../../../../../fixtures/posthog/rn-ios/4.87.3/constructed/remote_config-1.json";
import type { NormalizeResult, RequestInfo } from "../../../src/adapters/types.ts";
import { DEFAULT_LIMITS } from "../../../src/pipeline/limits.ts";
import { checkRow } from "../../../src/pipeline/validate.ts";

/** One recorded or constructed Format 2 request fixture. */
export type Fixture = Format2FixtureFile;

export const PYTHON_FIXTURES = {
  alias: pyAlias as Fixture,
  capture: pyCapture as Fixture,
  captureException: pyCaptureException as Fixture,
  captureGroupsSession: pyCaptureGroupsSession as Fixture,
  captureGzip: pyCaptureGzip as Fixture,
  capturePersonless: pyCapturePersonless as Fixture,
  sendFeatureFlagsFlags: pySendFlags1 as Fixture,
  sendFeatureFlagsBatch: pySendFlags2 as Fixture,
  featureEnabledFlags: pyFeatureEnabled1 as Fixture,
  featureEnabledBatch: pyFeatureEnabled2 as Fixture,
  groupIdentify: pyGroupIdentify as Fixture,
  identifyManual: pyIdentifyManual as Fixture,
  localEvaluationDefinitions: pyLocalEval1 as Fixture,
  localEvaluationFlags: pyLocalEval2 as Fixture,
  localEvaluationBatch: pyLocalEval3 as Fixture,
  set: pySet as Fixture,
  setOnce: pySetOnce as Fixture,
} satisfies Record<string, Fixture>;

export const RN_FIXTURES = {
  android: rnAndroid as Fixture,
  anonymousSession: rnAnonymousSession as Fixture,
  flags: rnFlags as Fixture,
  identify: rnIdentify as Fixture,
  misc: rnMisc as Fixture,
  reidentify: rnReidentify as Fixture,
  remoteConfig: rnRemoteConfig as Fixture,
} satisfies Record<string, Fixture>;

export function requestOf(fixture: Fixture): RequestInfo {
  return {
    method: fixture.request.method,
    path: fixture.request.path,
    query: new URLSearchParams(fixture.request.query),
    headers: new Headers(fixture.request.headers),
  };
}

export function bodyBytes(fixture: Fixture): Uint8Array {
  return new TextEncoder().encode(fixture.request.body_text ?? "");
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
