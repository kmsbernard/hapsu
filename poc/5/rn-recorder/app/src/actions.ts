// Every app action a scenario step can name in `do` (scenarios/scenarios.json), plus the
// defaults the free-play buttons use. Each returns a one-line description for the on-screen log.
import type { JsonMap } from "@segment/analytics-react-native";
import type { Scenario } from "./recorder";
import type { Sdks } from "./sdks";

type Args = Record<string, unknown>;
type PostHogProps = Parameters<Sdks["posthog"]["capture"]>[1];

let probeSeq = 0;
let traffic: ReturnType<typeof setInterval> | null = null;
let trafficSeq = 0;

function str(args: Args, key: string, fallback: string): string {
  const v = args[key];
  return typeof v === "string" ? v : fallback;
}

function obj(args: Args, key: string): Record<string, unknown> | undefined {
  const v = args[key];
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

type SdkTarget = "segment" | "posthog" | "mixpanel";

function sdksArg(args: Args, scenario: Scenario | null): SdkTarget[] {
  const v = args.sdks;
  if (Array.isArray(v)) {
    return v.filter((s): s is SdkTarget => s === "segment" || s === "posthog" || s === "mixpanel");
  }
  const only = scenario?.retry?.sdk;
  if (only === "segment" || only === "posthog" || only === "mixpanel") return [only];
  return ["segment", "posthog", "mixpanel"];
}

async function flushBoth(sdks: Sdks): Promise<void> {
  sdks.mixpanel.flush();
  await Promise.allSettled([sdks.segment.flush(), sdks.posthog.flush()]);
}

export const ACTION_IDS = [
  "seg.track",
  "seg.screen",
  "seg.identify",
  "seg.group",
  "seg.alias",
  "seg.reset",
  "seg.flush",
  "ph.capture",
  "ph.screen",
  "ph.identify",
  "ph.set_person",
  "ph.group",
  "ph.alias",
  "ph.register",
  "ph.reset",
  "ph.flush",
  "mp.track",
  "mp.screen",
  "mp.identify",
  "mp.set_profile",
  "mp.group",
  "mp.alias",
  "mp.reset",
  "mp.flush",
  "both.track",
  "both.reset",
  "both.flush",
  "probe",
  "traffic.start",
  "traffic.stop",
] as const;

export type ActionId = (typeof ACTION_IDS)[number];

export function isActionId(value: string): value is ActionId {
  return (ACTION_IDS as readonly string[]).includes(value);
}

export async function runAction(
  sdks: Sdks,
  id: ActionId,
  args: Args = {},
  scenario: Scenario | null = null,
): Promise<string> {
  const { segment, posthog, mixpanel } = sdks;
  switch (id) {
    case "seg.track": {
      const event = str(args, "event", "Button Tapped");
      await segment.track(event, obj(args, "properties") as JsonMap | undefined);
      return `Segment track ${event}`;
    }
    case "seg.screen": {
      const name = str(args, "name", "Home");
      await segment.screen(name, obj(args, "properties") as JsonMap | undefined);
      return `Segment screen ${name}`;
    }
    case "seg.identify": {
      const userId = str(args, "userId", "rn-seg-user-1");
      await segment.identify(userId, obj(args, "traits") as JsonMap | undefined);
      return `Segment identify ${userId}`;
    }
    case "seg.group": {
      const groupId = str(args, "groupId", "org-9");
      await segment.group(groupId, obj(args, "traits") as JsonMap | undefined);
      return `Segment group ${groupId}`;
    }
    case "seg.alias": {
      const newUserId = str(args, "newUserId", "rn-seg-user-1-alias");
      await segment.alias(newUserId);
      return `Segment alias ${newUserId}`;
    }
    case "seg.reset":
      await segment.reset();
      return "Segment reset";
    case "seg.flush":
      await segment.flush();
      return "Segment flush";
    case "ph.capture": {
      const event = str(args, "event", "button_tapped");
      posthog.capture(event, obj(args, "properties") as PostHogProps);
      return `PostHog capture ${event}`;
    }
    case "ph.screen": {
      const name = str(args, "name", "Home");
      await posthog.screen(name, obj(args, "properties") as PostHogProps);
      return `PostHog screen ${name}`;
    }
    case "ph.identify": {
      const distinctId = str(args, "distinctId", "rn-ph-user-1");
      posthog.identify(distinctId, obj(args, "properties") as PostHogProps);
      return `PostHog identify ${distinctId}`;
    }
    case "ph.set_person":
      posthog.setPersonProperties(
        obj(args, "set") as Parameters<typeof posthog.setPersonProperties>[0],
        obj(args, "set_once") as Parameters<typeof posthog.setPersonProperties>[1],
      );
      return "PostHog setPersonProperties";
    case "ph.group": {
      const groupType = str(args, "groupType", "company");
      const groupKey = str(args, "groupKey", "acme");
      posthog.group(groupType, groupKey, obj(args, "properties") as PostHogProps);
      return `PostHog group ${groupType}/${groupKey}`;
    }
    case "ph.alias": {
      const alias = str(args, "alias", "rn-ph-user-1-alias");
      posthog.alias(alias);
      return `PostHog alias ${alias}`;
    }
    case "ph.register":
      await posthog.register(
        (obj(args, "properties") ?? { build_flavor: "recorder" }) as Parameters<
          typeof posthog.register
        >[0],
      );
      return "PostHog register";
    case "ph.reset":
      posthog.reset();
      return "PostHog reset";
    case "ph.flush":
      await posthog.flush().catch(() => undefined);
      return "PostHog flush";
    case "mp.track": {
      const event = str(args, "event", "order_completed");
      mixpanel.track(event, obj(args, "properties"));
      return `Mixpanel track ${event}`;
    }
    case "mp.screen": {
      const name = str(args, "name", "Home");
      mixpanel.autocapture.trackScreenView(name, obj(args, "properties"));
      return `Mixpanel screen ${name}`;
    }
    case "mp.identify": {
      const distinctId = str(args, "distinctId", "rn-mp-user-1");
      await mixpanel.identify(distinctId);
      return `Mixpanel identify ${distinctId}`;
    }
    case "mp.set_profile": {
      const props = obj(args, "properties") ?? { plan: "pro" };
      mixpanel.getPeople().set(props);
      return "Mixpanel people.set";
    }
    case "mp.group": {
      const groupKey = str(args, "groupKey", "company");
      const groupId = str(args, "groupId", "acme");
      mixpanel.setGroup(groupKey, groupId);
      const props = obj(args, "properties");
      if (props) {
        const grp = mixpanel.getGroup(groupKey, groupId);
        for (const [k, v] of Object.entries(props)) grp.set(k, v);
      }
      return `Mixpanel group ${groupKey}/${groupId}`;
    }
    case "mp.alias": {
      const alias = str(args, "alias", "rn-mp-user-1-alias");
      const distinctId = str(args, "distinctId", "rn-mp-user-1");
      mixpanel.alias(alias, distinctId);
      return `Mixpanel alias ${alias}`;
    }
    case "mp.reset":
      mixpanel.reset();
      return "Mixpanel reset";
    case "mp.flush":
      mixpanel.flush();
      return "Mixpanel flush";
    case "both.track": {
      const event = str(args, "event", "both_event");
      const properties = obj(args, "properties");
      await segment.track(event, properties as JsonMap | undefined);
      posthog.capture(event, properties as PostHogProps);
      mixpanel.track(event, properties);
      return `all track ${event}`;
    }
    case "both.reset":
      await segment.reset();
      posthog.reset();
      mixpanel.reset();
      return "all reset";
    case "both.flush":
      await flushBoth(sdks);
      return "all flush";
    case "probe": {
      // Events the analysis follows across attempts: name `hapsu_probe`, one probe_id each.
      const count = Number(scenario?.retry?.probe_events ?? args.count ?? 3);
      const targets = sdksArg(args, scenario);
      probeSeq += 1;
      for (let i = 0; i < count; i++) {
        const properties = {
          probe_id: `${scenario?.id ?? "manual"}-${probeSeq}-${i + 1}`,
          scenario: scenario?.id ?? "manual",
          payload: "x".repeat(200),
        };
        if (targets.includes("segment")) await segment.track("hapsu_probe", properties);
        if (targets.includes("posthog")) posthog.capture("hapsu_probe", properties);
        if (targets.includes("mixpanel")) mixpanel.track("hapsu_probe", properties);
      }
      if (targets.includes("mixpanel")) mixpanel.flush();
      await Promise.allSettled([
        targets.includes("segment") ? segment.flush() : Promise.resolve(),
        targets.includes("posthog") ? posthog.flush() : Promise.resolve(),
      ]);
      return `probe × ${count} → ${targets.join(", ")}`;
    }
    case "traffic.start": {
      const every = Math.max(1, Number(args.every_s ?? 10));
      const targets = sdksArg(args, scenario);
      if (traffic !== null) clearInterval(traffic);
      traffic = setInterval(() => {
        trafficSeq += 1;
        const properties = { n: trafficSeq };
        if (targets.includes("segment")) void segment.track("traffic_tick", properties);
        if (targets.includes("posthog")) posthog.capture("traffic_tick", properties);
        if (targets.includes("mixpanel")) mixpanel.track("traffic_tick", properties);
      }, every * 1000);
      return `traffic on: 1 event / ${every} s → ${targets.join(", ")}`;
    }
    case "traffic.stop":
      if (traffic !== null) clearInterval(traffic);
      traffic = null;
      return "traffic off";
  }
}

export function trafficRunning(): boolean {
  return traffic !== null;
}
