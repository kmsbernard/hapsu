import type { Format2FixtureFile } from "@hapsu/harness/core";
import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { expect } from "vitest";
import pyAiBatch from "../../../../../fixtures/posthog/python/7.91.4/recorded/ai-batch-all-call-types-plain-01.json";
import pyAllCallTypes from "../../../../../fixtures/posthog/python/7.91.4/recorded/all-call-types-01.json";
import pyBatchAllTypes from "../../../../../fixtures/posthog/python/7.91.4/recorded/batch-all-call-types-plain-01.json";
import pyCaptureGzip from "../../../../../fixtures/posthog/python/7.91.4/recorded/capture_gzip-1.json";
import pyLocalEval1 from "../../../../../fixtures/posthog/python/7.91.4/recorded/local_evaluation-1.json";
import pyLocalEvalBatch from "../../../../../fixtures/posthog/python/7.91.4/recorded/local-evaluation-batch-01.json";
import pyLocalEvalFlags from "../../../../../fixtures/posthog/python/7.91.4/recorded/local-evaluation-flags-01.json";
import pyRemoteConfig from "../../../../../fixtures/posthog/python/7.91.4/recorded/remote_config.json";
import pyRemoteEvalBatch from "../../../../../fixtures/posthog/python/7.91.4/recorded/remote-evaluation-batch-01.json";
import pyRemoteEvalFlags from "../../../../../fixtures/posthog/python/7.91.4/recorded/remote-evaluation-flags-01.json";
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
  allCallTypes: pyAllCallTypes as Fixture,
  batchAllTypes: pyBatchAllTypes as Fixture,
  aiBatch: pyAiBatch as Fixture,
  captureGzip: pyCaptureGzip as Fixture,
  remoteEvaluationFlags: pyRemoteEvalFlags as Fixture,
  remoteEvaluationBatch: pyRemoteEvalBatch as Fixture,
  localEvaluationDefinitions: pyLocalEval1 as Fixture,
  localEvaluationFlags: pyLocalEvalFlags as Fixture,
  localEvaluationBatch: pyLocalEvalBatch as Fixture,
  remoteConfig: pyRemoteConfig as Fixture,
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
