import { describe, expect, it } from "vitest";
import {
  detectMixpanelResentRecords,
  mixpanelRecordCorrelationKey,
} from "../protocols/mixpanel/resent.ts";
import resentEvidence from "../protocols/mixpanel/results/resent-verification.json" with {
  type: "json",
};

describe("Mixpanel resent-record detection (issue #124, brief amendment 15 §5)", () => {
  it("detects unchanged resent records across the recorded RN JS mode and Web SDK captures", () => {
    for (const capture of resentEvidence.captures) {
      const items = capture.attempts.map((a) => ({
        requestIndex: a.attempt,
        path: a.path,
        record: a.record as Record<string, unknown>,
      }));
      const detected = detectMixpanelResentRecords(items);
      expect(detected, capture.id).toHaveLength(1);
      expect(detected[0]?.unchanged, `${capture.id} unchanged`).toBe(true);
      expect(detected[0]?.requestIndices, capture.id).toEqual([1, 2]);
      expect(detected[0]?.endpoint, capture.id).toBe("/track");
      expect(detected[0]?.keyKind, capture.id).toBe(
        capture.sender === "rn-js" ? "mp_event_id" : "insert_id",
      );
    }
  });

  it("flags a mutated resent record as unchanged: false when correlated by $insert_id or $mp_event_id", () => {
    const rnBase = resentEvidence.captures[0]?.attempts[0]?.record as
      | Record<string, unknown>
      | undefined;
    if (!rnBase) throw new Error("missing rn-js resent capture");
    const rnMutated = {
      ...rnBase,
      properties: { ...(rnBase.properties as Record<string, unknown>), time: 1796822999999 },
    };
    const rnRes = detectMixpanelResentRecords([
      { requestIndex: 1, path: "/track/", record: rnBase },
      { requestIndex: 2, path: "/track/", record: rnMutated },
    ]);
    expect(rnRes).toHaveLength(1);
    expect(rnRes[0]?.keyKind).toBe("mp_event_id");
    expect(rnRes[0]?.unchanged).toBe(false);

    const webBase = resentEvidence.captures[1]?.attempts[0]?.record as
      | Record<string, unknown>
      | undefined;
    if (!webBase) throw new Error("missing web resent capture");
    const webMutated = {
      ...webBase,
      properties: { ...(webBase.properties as Record<string, unknown>), amount: 100 },
    };
    const webRes = detectMixpanelResentRecords([
      { requestIndex: 1, path: "/track/", record: webBase },
      { requestIndex: 2, path: "/track/", record: webMutated },
    ]);
    expect(webRes).toHaveLength(1);
    expect(webRes[0]?.keyKind).toBe("insert_id");
    expect(webRes[0]?.unchanged).toBe(false);
  });

  it("falls back to canonical record identity for /engage records without $insert_id or $mp_metadata", () => {
    const engage = { $distinct_id: "u1", $set: { plan: "pro" } };
    expect(mixpanelRecordCorrelationKey(engage).keyKind).toBe("canonical");
    const res = detectMixpanelResentRecords([
      { requestIndex: 1, path: "/engage/", record: engage },
      { requestIndex: 2, path: "/engage", record: { $set: { plan: "pro" }, $distinct_id: "u1" } },
    ]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      endpoint: "/engage",
      keyKind: "canonical",
      requestIndices: [1, 2],
      unchanged: true,
    });
  });
});
