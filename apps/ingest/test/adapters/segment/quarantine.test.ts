// spec: 6.2.common.4
// Per-event quarantine (brief 6.2 common rules 1 and 4): each bad event is rejected with a
// stable `segment.` reason while the rest of the batch still produces rows.
import { ID_MAX_LENGTH, JSON_MAX_BYTES, JSON_MAX_DEPTH } from "@hapsu/core";
import { describe, expect, it } from "vitest";
import { SEGMENT_REJECT_REASONS } from "../../../src/adapters/segment/index.ts";
import { normalize } from "./helpers.ts";

const ok = { type: "track", event: "OK", anonymousId: "a1" };
const deep = (depth: number): unknown => (depth === 0 ? 1 : { d: deep(depth - 1) });
const large = { blob: "x".repeat(JSON_MAX_BYTES) };

const cases: [reason: string, message: unknown][] = [
  [SEGMENT_REJECT_REASONS.notAnObject, "not an object"],
  [SEGMENT_REJECT_REASONS.notAnObject, [ok]],
  [SEGMENT_REJECT_REASONS.unsupportedType, { ...ok, type: "pageview" }],
  [SEGMENT_REJECT_REASONS.unsupportedType, { ...ok, type: undefined }],
  [SEGMENT_REJECT_REASONS.unsupportedType, { ...ok, type: 7 }],
  [SEGMENT_REJECT_REASONS.missingEventName, { ...ok, event: undefined }],
  [SEGMENT_REJECT_REASONS.missingEventName, { ...ok, event: "" }],
  [SEGMENT_REJECT_REASONS.missingEventName, { ...ok, event: "   " }],
  [SEGMENT_REJECT_REASONS.invalidEventName, { ...ok, event: 12 }],
  [SEGMENT_REJECT_REASONS.missingDistinctId, { ...ok, anonymousId: undefined }],
  [SEGMENT_REJECT_REASONS.missingDistinctId, { ...ok, anonymousId: null, userId: "" }],
  ["segment.invalid_user_id.too_long", { ...ok, userId: "u".repeat(ID_MAX_LENGTH + 1) }],
  ["segment.invalid_user_id.unsafe_integer", { ...ok, userId: 2 ** 53 }],
  ["segment.invalid_user_id.non_integer_number", { ...ok, userId: 1.5 }],
  ["segment.invalid_user_id.not_scalar", { ...ok, userId: { id: 1 } }],
  ["segment.invalid_user_id.not_scalar", { ...ok, userId: ["u1"] }],
  ["segment.invalid_user_id.blank", { ...ok, userId: "  " }],
  ["segment.invalid_user_id.unsupported_type", { ...ok, userId: true }],
  ["segment.invalid_user_id.invalid_characters", { ...ok, userId: "u\u0000" }],
  // An invalid userId is not rescued by a valid anonymousId: that would misattribute the event.
  ["segment.invalid_user_id.too_long", { ...ok, anonymousId: "a1", userId: "u".repeat(201) }],
  ["segment.invalid_anonymous_id.too_long", { ...ok, anonymousId: "a".repeat(201) }],
  ["segment.invalid_anonymous_id.blank", { ...ok, userId: "u1", anonymousId: " " }],
  ["segment.invalid_group_id.not_scalar", { ...ok, type: "group", groupId: { g: 1 } }],
  ["segment.invalid_previous_id.unsafe_integer", { ...ok, type: "alias", previousId: 2 ** 60 }],
  ["segment.properties_too_deep", { ...ok, properties: deep(JSON_MAX_DEPTH + 1) }],
  ["segment.properties_too_large", { ...ok, properties: large }],
  ["segment.context_too_deep", { ...ok, context: deep(JSON_MAX_DEPTH + 1) }],
  ["segment.context_too_large", { ...ok, context: large }],
  ["segment.traits_too_deep", { ...ok, type: "identify", traits: deep(JSON_MAX_DEPTH + 1) }],
  ["segment.traits_too_large", { ...ok, type: "group", traits: large }],
];

describe("quarantine", () => {
  it.each(cases)("%s", async (reason, message) => {
    const result = await normalize([ok, message, ok]);
    expect(result.rejected).toEqual([{ index: 1, reason }]);
    expect(result.events.map((r) => r.event_name)).toEqual(["OK", "OK"]);
    expect(result.discarded).toEqual({});
  });

  it("every reason is protocol-prefixed", () => {
    for (const [reason] of cases) expect(reason).toMatch(/^segment\.[a-z_.]+$/);
  });

  it("a depth just inside the limit is accepted", async () => {
    const result = await normalize([{ ...ok, properties: deep(JSON_MAX_DEPTH) }]);
    expect(result.rejected).toEqual([]);
  });
});
