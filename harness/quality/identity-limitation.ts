/**
 * Exact causal model of the two identity situations in which the stored rows cannot show who
 * really acted, used for `KNOWN_GAP` verification only (like `mixpanel-limitation.ts`).
 *
 * The primary oracle stays the simulation: `action.personId` is who really acted. This module
 * predicts the person each call's row is attributed to after the standard identity merge
 * (sql-guide Rule 4), so a disagreement with the truth counts as a known gap only when it is
 * exactly what these situations cause:
 *
 *   1. **A phone handed over without an SDK `reset()`.** The SDK still holds the previous
 *      owner's account ID, so whatever the next person does before logging in is sent as the
 *      previous owner's (recorded in the Segment RN 2.24.2 and PostHog RN 4.87.3 identity
 *      journeys). Their login identifies the same anonymous ID again, but the earliest link of
 *      that ID (the owner's) wins; on Mixpanel the login links nothing at all. No protocol can
 *      tell these calls apart from the owner's: the app's missing `reset()` is the cause.
 *   2. **A device linked to its account by the backend alone.** When a web app never calls
 *      `identify` and the backend reports the signup with both the account ID and the browser's
 *      anonymous ID, Segment and Mixpanel store an `observed` edge that merges the browser into
 *      the account. PostHog server capture has no anonymous-ID field (`serverAnonymousId`
 *      false), so on PostHog that browser stays a separate anonymous person.
 *
 * The prediction: a call made with an account ID lands on that account's person; a call made
 * anonymously lands on the person whose call first linked that anonymous ID (a client
 * `identify`, or a backend event carrying both IDs where the protocol has `observed` edges);
 * an anonymous ID nothing links stays its own person. Links on one anonymous ID by different
 * persons are days apart in the scenario, so the earliest by true time is the earliest received.
 */
import type { Action, ProtocolTraits, Scenario } from "./types.ts";

export const NO_RESET_HANDOVER_REASON =
  "documented limitation (docs/guides/sdks.md, reset() on logout): a phone handed over without an SDK reset() sends the next person's calls before their login as the previous account's, so those rows land on the previous account";
export const UNLINKED_SERVER_SIGNUP_REASON =
  "protocol limitation (spec §6.3): PostHog server capture carries no anonymous ID, so a browser linked to its account by the backend alone (no client identify) stays a separate anonymous person";

/** The person each call's row is attributed to after the standard merge, keyed by `mid`. */
export function attributedPersonIds(
  scenario: Scenario,
  traits: ProtocolTraits,
): Map<string, string> {
  const personOfUser = new Map<string, string>();
  for (const p of scenario.persons) if (p.userId) personOfUser.set(p.userId, p.id);
  const hasAccount = new Set(scenario.persons.filter((p) => p.userId).map((p) => p.id));

  // The earliest link of each anonymous ID.
  const link = new Map<string, { at: number; personId: string }>();
  for (const a of scenario.actions) {
    if (!a.anonymousId || !a.userId) continue;
    const links =
      a.device.type === "server" ? traits.serverAnonymousId === true : a.kind === "identify";
    if (!links) continue;
    const personId = personOfUser.get(a.userId) ?? a.personId;
    const current = link.get(a.anonymousId);
    if (!current || a.at < current.at) link.set(a.anonymousId, { at: a.at, personId });
  }

  const out = new Map<string, string>();
  for (const a of scenario.actions) {
    let personId: string;
    if (a.userId) personId = personOfUser.get(a.userId) ?? a.personId;
    else if (a.anonymousId) {
      const linked = link.get(a.anonymousId);
      personId = linked
        ? linked.personId
        : hasAccount.has(a.personId)
          ? `${a.personId}~${a.anonymousId}`
          : a.personId;
    } else personId = a.personId;
    out.set(a.mid, personId);
  }
  return out;
}

export interface LimitationCounts {
  /** Calls sent under the previous owner's account on a phone kept without a reset. */
  readonly noResetCarryover: number;
  /** Calls on a device of an account that nothing links to the account. */
  readonly unlinked: number;
}

/** How many calls each situation moves away from the person who made them. */
export function limitationCounts(scenario: Scenario, traits: ProtocolTraits): LimitationCounts {
  const attributed = attributedPersonIds(scenario, traits);
  let noResetCarryover = 0;
  let unlinked = 0;
  for (const a of scenario.actions) {
    const personId = attributed.get(a.mid);
    if (personId === a.personId) continue;
    if (personId?.includes("~")) unlinked++;
    else noResetCarryover++;
  }
  return { noResetCarryover, unlinked };
}

/** The reasons that apply to this scenario and protocol, for a `KNOWN_GAP` note. */
export function limitationReasons(scenario: Scenario, traits: ProtocolTraits): string[] {
  const counts = limitationCounts(scenario, traits);
  return [
    ...(counts.noResetCarryover > 0 ? [NO_RESET_HANDOVER_REASON] : []),
    ...(counts.unlinked > 0 ? [UNLINKED_SERVER_SIGNUP_REASON] : []),
  ];
}

/**
 * The scenario as the rows can show it: each call's `personId` replaced by the person it is
 * attributed to. Returns `scenario` itself when nothing moves. `truth` points at the original,
 * so a question picks its subjects from the simulation and only its answer from this.
 */
export function attributedScenario(scenario: Scenario, traits: ProtocolTraits): Scenario {
  const attributed = attributedPersonIds(scenario, traits);
  if (scenario.actions.every((a) => attributed.get(a.mid) === a.personId)) return scenario;
  const actions: Action[] = scenario.actions.map((a) => ({
    ...a,
    personId: attributed.get(a.mid) ?? a.personId,
  }));
  return { ...scenario, truth: scenario.truth ?? scenario, actions };
}
