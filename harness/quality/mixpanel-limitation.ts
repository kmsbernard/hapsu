/**
 * Exact causal model of Mixpanel's §6.3 wire limitations for `KNOWN_GAP` verification.
 *
 * The primary quality oracle ALWAYS uses independent simulation ground truth (`action.at` and
 * true call counts). The helpers here are used ONLY to check whether a disagreement with that
 * primary oracle is strictly attributable to one of Mixpanel's two documented wire limitations:
 *   1. Mixpanel sends no wire `sent_at`, so skewed client clocks follow §6.3 Row 2
 *      (`[sendAt - 30d, sendAt + 5m]` clamp to `received_at`, else skewed client time).
 *   2. Web 2.87.0 `/engage/` and `/groups/` omit both `$insert_id` and `$time`, so they receive
 *      `time_basis = received` and random `r1:` IDs (and retried Web batches store extra `r1:`
 *      rows matching the exact delivered retry schedule).
 */
import type { Action, DeliveryBatch, Scenario } from "./types.ts";

const MAX_PAST_SKEW_MS = 30 * 86_400_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export interface PredictedActionTime {
  readonly occurredAt: number;
  readonly timeBasis: "client" | "received" | "reset_future" | "reset_past";
}

export interface ExpectedWebUntimedRecord {
  readonly eventKind: "identify" | "group";
  readonly distinctId: string;
  readonly sendAt: number;
  readonly retry: boolean;
  readonly personId: string;
  readonly actionMid: string;
}

/** First non-retry `sendAt` for each action `mid` from delivered batches. */
export function firstSendAtByMid(batches: readonly DeliveryBatch[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const batch of batches) {
    if (batch.retry) continue;
    for (const action of batch.actions) {
      if (!map.has(action.mid)) map.set(action.mid, batch.sendAt);
    }
  }
  return map;
}

/**
 * True when an action's primary stored row (the one mapped by `midOf` in `rowsByAction`)
 * comes from an untimed Mixpanel Web `/engage` record (`group` membership `$set`).
 * Web `track`, `page`, and `identify` primary rows go to `/track` and carry `time`.
 */
export function isMixpanelUntimedPrimaryAction(action: Action): boolean {
  return action.device.type === "web" && action.kind === "group";
}

/**
 * Exact predicted `(occurred_at, time_basis)` for a Mixpanel action's primary stored row under
 * §6.3 (no wire `sent_at`, untimed Web `/engage`).
 */
export function predictedMixpanelActionTime(
  action: Action,
  firstSendAt: number | undefined,
): PredictedActionTime {
  if (isMixpanelUntimedPrimaryAction(action)) {
    return { occurredAt: firstSendAt ?? action.at, timeBasis: "received" };
  }
  const reported = action.at + action.device.clockSkewMs;
  if (firstSendAt !== undefined) {
    if (reported > firstSendAt + MAX_FUTURE_SKEW_MS) {
      return { occurredAt: firstSendAt, timeBasis: "reset_future" };
    }
    if (reported < firstSendAt - MAX_PAST_SKEW_MS) {
      return { occurredAt: firstSendAt, timeBasis: "reset_past" };
    }
  }
  return { occurredAt: reported, timeBasis: "client" };
}

/**
 * Exact list of untimed Mixpanel Web `/engage` and `/groups` records delivered across `batches`
 * (both initial and retry deliveries). Each record omits `$insert_id` and `$time` and therefore
 * produces one distinct `r1:` row with `time_basis = received` and `platform = unknown`.
 */
export function expectedMixpanelWebUntimedDeliveries(
  batches: readonly DeliveryBatch[],
): ExpectedWebUntimedRecord[] {
  const out: ExpectedWebUntimedRecord[] = [];
  for (const batch of batches) {
    if (batch.device.type !== "web") continue;
    for (const action of batch.actions) {
      const personDistinctId = action.userId ?? `$device:${action.anonymousId as string}`;
      if (action.kind === "identify" && Object.keys(action.traits).length > 0) {
        out.push({
          eventKind: "identify",
          distinctId: personDistinctId,
          sendAt: batch.sendAt,
          retry: batch.retry,
          personId: action.personId,
          actionMid: action.mid,
        });
      } else if (action.kind === "group") {
        out.push({
          eventKind: "identify",
          distinctId: personDistinctId,
          sendAt: batch.sendAt,
          retry: batch.retry,
          personId: action.personId,
          actionMid: action.mid,
        });
        if (Object.keys(action.traits).length > 0 && action.groupId) {
          out.push({
            eventKind: "group",
            distinctId: `$group:${JSON.stringify(["company", action.groupId])}`,
            sendAt: batch.sendAt,
            retry: batch.retry,
            personId: action.personId,
            actionMid: action.mid,
          });
        }
      }
    }
  }
  return out;
}

/** Actions whose predicted Mixpanel `occurred_at` falls inside `[startMs, endMs)`. */
export function actionsInMixpanelScope(
  scenario: Scenario,
  sendAtByMid: ReadonlyMap<string, number>,
): Action[] {
  const { startMs, endMs } = scenario;
  return scenario.actions.filter((a) => {
    const t = predictedMixpanelActionTime(a, sendAtByMid.get(a.mid)).occurredAt;
    return t >= startMs && t < endMs;
  });
}
