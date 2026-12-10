/**
 * The simulated app: a notes product ("Lumen") with a marketing site, a web app, iOS and Android
 * apps and a backend, over 21 days. Deterministic for a seed and a person count.
 *
 * It contains what makes product analytics hard: people who browse anonymously and sign up
 * later, a second device, a phone passed to another person (after a logout that reset the SDK,
 * and after one that did not), phones that were offline or whose clock is wrong, purchases
 * reported by the backend, backend events that also carry the device's anonymous ID (some
 * signups are linked by the backend alone), a plan that changes, company membership.
 * The simulator knows who did what and when; that is the truth the stored rows are held to.
 */
import type {
  Action,
  ActionKind,
  DeliveryBatch,
  DeliveryStyle,
  DeviceSnapshot,
  DeviceType,
  Entry,
  PageState,
  Person,
  Scenario,
  Utm,
} from "./types.ts";

export const SITE = "https://lumen.example";
export const SCENARIO_START_MS = Date.UTC(2026, 10, 9);
export const SCENARIO_DAYS = 21;
const DAY = 86_400_000;
const SEC = 1000;

/** Small deterministic generator (mulberry32). */
export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Integer in [min, max]. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)] as T;
  }
  weighted<T>(items: readonly (readonly [T, number])[]): T {
    let x = this.next() * items.reduce((sum, [, w]) => sum + w, 0);
    for (const [item, weight] of items) {
      x -= weight;
      if (x <= 0) return item;
    }
    return (items[items.length - 1] as readonly [T, number])[0];
  }
  uuid(): string {
    const hex = (n: number) => {
      let out = "";
      for (let i = 0; i < n; i++) out += Math.floor(this.next() * 16).toString(16);
      return out;
    };
    return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(this.next() * 4)]}${hex(3)}-${hex(12)}`;
  }
}

interface Channel {
  readonly name: string;
  readonly utm: Utm | null;
  readonly referrer: string;
}
const CHANNELS: readonly (readonly [Channel, number])[] = [
  [
    {
      name: "google_ads",
      utm: { source: "google", medium: "cpc", campaign: "brand" },
      referrer: "https://www.google.com/",
    },
    25,
  ],
  [
    {
      name: "newsletter",
      utm: { source: "newsletter", medium: "email", campaign: "nov_digest" },
      referrer: "",
    },
    15,
  ],
  [
    {
      name: "twitter",
      utm: { source: "twitter", medium: "social", campaign: "launch" },
      referrer: "https://t.co/abc",
    },
    15,
  ],
  [{ name: "organic", utm: null, referrer: "https://www.google.com/" }, 25],
  [{ name: "direct", utm: null, referrer: "" }, 20],
];
const COUNTRIES: readonly (readonly [string, number])[] = [
  ["KR", 40],
  ["US", 30],
  ["JP", 20],
  ["DE", 10],
];
const APP_VERSIONS = ["2.3.0", "2.4.0", "2.4.1"] as const;

/** Mutable device while simulating; snapshots of it go into actions. */
interface Device {
  key: string;
  type: DeviceType;
  hardwareId: string;
  appVersion: string;
  clockSkewMs: number;
  country: string | null;
  ip: string;
  anonymousId: string | null;
  userId: string | null;
  sessionId: string | null;
  offline: boolean;
  traits: Record<string, unknown>;
  groupId: string | null;
  screen: string;
  page: PageState | null;
  entry: Entry | null;
  initial: Entry | null;
}

interface SimPerson extends Person {
  readonly n: number;
  readonly channelInfo: Channel;
  readonly devices: Partial<Record<DeviceType, Device>>;
}

export interface ScenarioOptions {
  readonly persons?: number;
  readonly seed?: number;
  /**
   * First day of the 21 days, epoch milliseconds at 00:00 UTC (default `SCENARIO_START_MS`).
   * A live replay (`basin.ts`) moves the scenario next to the present.
   */
  readonly startMs?: number;
}

export function buildScenario(options: ScenarioOptions = {}): Scenario {
  const personCount = options.persons ?? 400;
  const seed = options.seed ?? 20261209;
  const rng = new Rng(seed);
  // Decisions added for issue #67 draw from their own stream, so the rest of the population is
  // the same as before they existed.
  const identityRng = new Rng(seed ^ 0x67);
  const start = options.startMs ?? SCENARIO_START_MS;
  const end = start + SCENARIO_DAYS * DAY;
  const actions: Action[] = [];
  const persons: SimPerson[] = [];
  const companies = Array.from(
    { length: Math.max(3, Math.round(personCount / 16)) },
    (_, i) => `co_${String(i + 1).padStart(2, "0")}`,
  );

  const snapshot = (d: Device): DeviceSnapshot => ({
    key: d.key,
    type: d.type,
    hardwareId: d.hardwareId,
    appVersion: d.appVersion,
    clockSkewMs: d.clockSkewMs,
    country: d.country,
    ip: d.ip,
  });

  const act = (
    at: number,
    person: SimPerson,
    device: Device,
    kind: ActionKind,
    detail: {
      name?: string;
      props?: Record<string, unknown>;
      traits?: Record<string, unknown>;
      groupId?: string;
      page?: PageState;
      replacedUserId?: string | null;
    } = {},
  ): void => {
    if (kind === "page" && detail.page) device.page = detail.page;
    if (kind === "screen" && detail.name) device.screen = detail.name;
    actions.push({
      mid: rng.uuid(),
      at,
      personId: person.id,
      kind,
      name: detail.name ?? null,
      props: detail.props ?? {},
      traits: detail.traits ?? {},
      groupId: detail.groupId ?? null,
      page: kind === "page" ? (detail.page ?? null) : null,
      device: snapshot(device),
      userId: device.userId,
      anonymousId: device.anonymousId,
      replacedUserId: detail.replacedUserId ?? null,
      sessionId: device.type === "server" ? null : device.sessionId,
      offline: device.offline,
      state: {
        traits: { ...device.traits },
        groupId: device.groupId,
        screen: device.screen,
        page: device.page,
        entry: device.entry,
        initial: device.initial,
      },
    });
    // What the SDK persists after the call.
    if (kind === "identify" && device.type !== "server") {
      device.traits = { ...device.traits, ...detail.traits };
    }
    if (kind === "group" && detail.groupId) device.groupId = detail.groupId;
  };

  const newDevice = (person: SimPerson, type: DeviceType): Device => {
    const mobile = type === "ios" || type === "android";
    const device: Device = {
      key: `${person.id}-${type}`,
      type,
      hardwareId: rng.uuid().toUpperCase(),
      appVersion: rng.pick(APP_VERSIONS),
      // 4% of phones have a wrong clock.
      clockSkewMs:
        mobile && rng.next() < 0.04 ? rng.pick([3 * 3600 * SEC, -DAY, -9 * 3600 * SEC]) : 0,
      country: person.country,
      ip: `198.51.${rng.int(0, 199)}.${rng.int(1, 250)}`,
      anonymousId: rng.uuid(),
      userId: null,
      sessionId: null,
      offline: false,
      traits: {},
      groupId: null,
      screen: "Welcome",
      page: null,
      entry: null,
      initial: null,
    };
    person.devices[type] = device;
    return device;
  };

  /**
   * The backend: knows the account ID and, once it exists, the account's company. Handling a
   * request from a device, it may also know that device's anonymous ID (the app forwards it, as
   * Segment's and Mixpanel's server-side identity docs ask): such an event carries both IDs.
   */
  const backend = (person: SimPerson, from: Device | null = null): Device => ({
    key: "backend",
    type: "server",
    hardwareId: "",
    appVersion: "",
    clockSkewMs: 0,
    country: null,
    ip: "203.0.113.9",
    anonymousId: from?.anonymousId ?? null,
    userId: person.userId,
    sessionId: null,
    offline: false,
    traits: {},
    groupId: person.company,
    screen: "",
    page: null,
    entry: null,
    initial: null,
  });

  const startSession = (device: Device): void => {
    device.sessionId = rng.uuid();
    // 10% of phone sessions happen offline.
    device.offline = (device.type === "ios" || device.type === "android") && rng.next() < 0.1;
  };

  const pageOf = (path: string, referrer: string, url = SITE + path): PageState => ({
    path,
    url,
    referrer,
    title: path === "/" ? "Lumen – notes for teams" : path.replace(/^\//, "") || "Lumen",
    utm: null,
  });

  /** A browser visit; returns the time of its last page view. */
  const webVisit = (person: SimPerson, device: Device, at: number, landing: boolean): number => {
    startSession(device);
    let t = at;
    let previous: string;
    if (landing) {
      const { utm, referrer } = person.channelInfo;
      const query = utm
        ? `?utm_source=${utm.source}&utm_medium=${utm.medium}&utm_campaign=${utm.campaign}`
        : "";
      const url = `${SITE}/${query}`;
      device.entry = { url, referrer, utm };
      device.initial = device.initial ?? device.entry;
      act(t, person, device, "page", { page: { ...pageOf("/", referrer, url), utm } });
      previous = "/";
    } else {
      device.entry = { url: `${SITE}/app`, referrer: "", utm: null };
      device.initial = device.initial ?? device.entry;
      act(t, person, device, "page", { page: pageOf("/app", "") });
      previous = "/app";
    }
    const more = rng.int(0, 3);
    for (let i = 0; i < more; i++) {
      t += rng.int(8, 90) * SEC;
      const path = rng.pick(
        landing
          ? ["/pricing", "/features", "/blog/async-teams", "/app/notes"]
          : ["/app/notes", "/app/search", "/app/settings"],
      );
      act(t, person, device, "page", { page: pageOf(path, SITE + previous) });
      previous = path;
    }
    return t;
  };

  const usage = (person: SimPerson, device: Device, at: number, count: number): number => {
    let t = at;
    for (let i = 0; i < count; i++) {
      t += rng.int(5, 120) * SEC;
      if (rng.next() < 0.3) {
        if (device.type === "web") {
          const path = rng.pick(["/app/notes", "/app/search", "/app/settings"]);
          act(t, person, device, "page", { page: pageOf(path, `${SITE}/app`) });
        } else {
          act(t, person, device, "screen", {
            name: rng.pick(["Home", "Editor", "Search", "Settings"]),
          });
        }
        continue;
      }
      const name = rng.weighted([
        ["Note Created", 50],
        ["Note Shared", 20],
        ["Search Performed", 30],
      ] as const);
      const props: Record<string, unknown> =
        name === "Note Created"
          ? { template: rng.pick(["blank", "meeting", "todo"]), words: rng.int(3, 900) }
          : name === "Note Shared"
            ? { channel: rng.pick(["link", "email"]) }
            : { query_length: rng.int(2, 30), results: rng.int(0, 40) };
      act(t, person, device, "track", { name, props });
    }
    return t;
  };

  const email = (person: SimPerson) => `user${person.n}@example.com`;

  /**
   * Accounts whose backend forwards the device's anonymous ID on the events it reports for a
   * device's request (signup, checkout): those events carry both IDs.
   */
  const backendSeesDevice = new Set<string>();

  const signup = (person: SimPerson, device: Device, at: number): void => {
    person.userId = `u_${String(person.n).padStart(4, "0")}`;
    // 35% of accounts are created by a backend that forwards the device's anonymous ID. For half
    // of those signed up in a browser, the web app never calls identify: the backend's event is
    // the only link between the browser and the account, and the browser stays anonymous.
    const knowsDevice = identityRng.next() < 0.35;
    const serverSideSignup = knowsDevice && device.type === "web" && identityRng.next() < 0.5;
    if (knowsDevice) backendSeesDevice.add(person.id);
    act(at, person, device, "track", {
      name: "Signed Up",
      props: { method: rng.pick(["email", "google"]) },
    });
    person.plan = "free";
    const traits = { email: email(person), plan: "free", role: rng.pick(["maker", "manager"]) };
    if (serverSideSignup) {
      // The backend sets the profile itself; the SDK in the browser never learns the account.
      act(at + 300, person, backend(person), "identify", { traits });
    } else {
      device.userId = person.userId;
      act(at + 300, person, device, "identify", { traits });
    }
    act(at + SEC, person, backend(person, knowsDevice ? device : null), "track", {
      name: "Account Created",
      props: { source: device.type },
    });
    if (rng.next() < 0.5) {
      person.company = rng.pick(companies);
      act(at + 2 * SEC, person, device, "group", {
        groupId: person.company,
        traits: { name: person.company.toUpperCase(), employees: rng.pick([5, 20, 80, 300]) },
      });
    }
  };

  /**
   * Logging in on a device: the SDK learns the account and, for a member, the company. When the
   * SDK still holds another account (a logout without `reset()`), the identify says which.
   */
  const login = (person: SimPerson, device: Device, at: number): void => {
    const previous = device.userId;
    device.userId = person.userId;
    act(at, person, device, "identify", {
      traits: { email: email(person) },
      replacedUserId: previous !== null && previous !== person.userId ? previous : null,
    });
    if (person.company) act(at + SEC, person, device, "group", { groupId: person.company });
  };

  const openApp = (person: SimPerson, device: Device, at: number, fromBackground: boolean) =>
    act(at, person, device, "track", {
      name: "Application Opened",
      props: { from_background: fromBackground },
    });

  for (let n = 1; n <= personCount; n++) {
    const channelInfo = rng.weighted(CHANNELS);
    const mobileFirst = rng.next() < 0.2;
    const person: SimPerson = {
      id: `P${String(n).padStart(4, "0")}`,
      n,
      country: rng.weighted(COUNTRIES),
      channel: channelInfo.name,
      channelInfo,
      utmSource: mobileFirst ? null : (channelInfo.utm?.source ?? null),
      mobileFirst,
      devices: {},
      userId: null,
      company: null,
      plan: null,
      revenue: 0,
    };
    persons.push(person);
    let t = start + rng.int(0, 13) * DAY + rng.int(0, 86_399) * SEC;
    let device: Device;
    if (mobileFirst) {
      device = newDevice(person, rng.pick(["ios", "android"] as const));
      startSession(device);
      openApp(person, device, t, false);
      act(t + 2 * SEC, person, device, "screen", { name: "Welcome" });
      t = usage(person, device, t + 2 * SEC, rng.int(0, 2));
    } else {
      device = newDevice(person, "web");
      t = webVisit(person, device, t, true);
    }
    const signupChance = mobileFirst ? 0.7 : 0.5 + (person.channel === "newsletter" ? 0.15 : 0);
    if (rng.next() >= signupChance) {
      // An anonymous visitor; one in five comes back once.
      if (rng.next() < 0.2) {
        const back = t + rng.int(1, 5) * DAY;
        if (device.type === "web") webVisit(person, device, back, false);
        else {
          startSession(device);
          openApp(person, device, back, true);
        }
      }
      continue;
    }
    if (!mobileFirst && rng.next() < 0.25) {
      // Comes back another day in the same browser and signs up then.
      t = webVisit(person, device, t + rng.int(1, 3) * DAY + rng.int(0, 40_000) * SEC, false);
    }
    t += rng.int(20, 200) * SEC;
    signup(person, device, t);
    usage(person, device, t + 5 * SEC, rng.int(1, 5));

    const signupDay = Math.floor(t / DAY) * DAY;
    const stickiness = 0.15 + rng.next() * 0.7;
    const upgradeDay = rng.next() < 0.3 ? rng.int(1, 9) : null;
    for (let d = 1; d < SCENARIO_DAYS; d++) {
      const at = signupDay + d * DAY + rng.int(3600, 80_000) * SEC;
      if (at >= end) break;
      if (upgradeDay === d) {
        const checkoutDevice = person.devices.web ?? device;
        const knowsDevice = (from: Device) => (backendSeesDevice.has(person.id) ? from : null);
        startSession(checkoutDevice);
        act(at, person, checkoutDevice, "track", {
          name: "Checkout Started",
          props: { plan: "pro" },
        });
        // Whole and fractional amounts: the guide reads both with `json_get_float`.
        const price = rng.pick([12, 12, 119.5]);
        act(at + 40 * SEC, person, backend(person, knowsDevice(checkoutDevice)), "track", {
          name: "Subscription Started",
          props: {
            plan: "pro",
            revenue: price,
            currency: "USD",
            billing: price > 100 ? "annual" : "monthly",
          },
        });
        act(at + 41 * SEC, person, backend(person), "identify", { traits: { plan: "pro" } });
        person.plan = "pro";
        person.revenue += price;
        if (rng.next() < 0.2) {
          const cancelAt = at + rng.int(2, 6) * DAY;
          if (cancelAt < end) {
            act(cancelAt, person, backend(person), "track", {
              name: "Subscription Cancelled",
              props: { plan: "pro" },
            });
            act(cancelAt + SEC, person, backend(person), "identify", {
              traits: { plan: "free" },
            });
            person.plan = "free";
          }
        }
        continue;
      }
      if (rng.next() > stickiness * 0.93 ** d) continue;
      if (rng.next() < 0.45) {
        const type: DeviceType = n % 2 === 1 ? "ios" : "android";
        let phone = person.devices[type];
        let tt = at;
        if (!phone) {
          // A new phone: some anonymous use before logging in.
          phone = newDevice(person, type);
          startSession(phone);
          openApp(person, phone, tt, false);
          act(tt + 2 * SEC, person, phone, "screen", { name: "Welcome" });
          tt = usage(person, phone, tt + 2 * SEC, rng.int(0, 2));
          login(person, phone, tt + 20 * SEC);
          tt += 25 * SEC;
        } else {
          startSession(phone);
          openApp(person, phone, tt, true);
        }
        usage(person, phone, tt, rng.int(2, 8));
      } else {
        let browser = person.devices.web;
        let tt = at;
        if (!browser) {
          browser = newDevice(person, "web");
          tt = webVisit(person, browser, tt, false);
          login(person, browser, tt + 30 * SEC);
          tt += 35 * SEC;
        } else {
          tt = webVisit(person, browser, tt, false);
        }
        usage(person, browser, tt, rng.int(2, 8));
      }
    }
  }

  // Phones passed on: the owner logged out (the SDK was reset, so a new anonymous ID) and
  // another account logs in. The case without a reset follows below.
  const accounts = persons.filter((p) => p.userId !== null);
  const handovers = Math.min(8, Math.floor(accounts.length / 4));
  for (let i = 0; i < handovers; i++) {
    const owner = rng.pick(accounts);
    const next = rng.pick(accounts);
    const type: DeviceType = i % 2 === 1 ? "ios" : "android";
    const phone = owner.devices[type];
    if (!phone || owner === next) continue;
    const at = start + (15 + (i % 5)) * DAY + rng.int(0, 80_000) * SEC;
    const handed: Device = {
      ...phone,
      key: `${phone.key}-handover${i}`,
      anonymousId: rng.uuid(),
      userId: null,
      groupId: null,
      traits: {},
      screen: "Welcome",
    };
    startSession(handed);
    openApp(next, handed, at, false);
    act(at + 3 * SEC, next, handed, "screen", { name: "Welcome" });
    login(next, handed, at + 30 * SEC);
    usage(next, handed, at + 35 * SEC, rng.int(2, 5));
  }

  // Phones passed on WITHOUT an SDK reset: the owner logged out in the app, but the app did not
  // call `reset()`, so the SDK keeps the owner's anonymous ID and account ID (and company) until
  // the next person logs in. What that person does before logging in is sent as the owner's
  // (recorded: Segment RN 2.24.2 and PostHog RN 4.87.3 identity journeys). Their login
  // identifies the same anonymous ID again. The handover comes at least two days after the
  // owner's last call on the phone, so the owner's own (possibly offline) calls have all arrived.
  const lastAt = new Map<string, number>();
  for (const a of actions) lastAt.set(a.device.key, Math.max(lastAt.get(a.device.key) ?? 0, a.at));
  const keptPhones = Math.min(6, Math.floor(accounts.length / 8));
  for (let i = 0, tries = 0; i < keptPhones && tries < 50; tries++) {
    const owner = identityRng.pick(accounts);
    const next = identityRng.pick(accounts);
    const type: DeviceType = tries % 2 === 0 ? "ios" : "android";
    const phone = owner.devices[type];
    const last = phone ? lastAt.get(phone.key) : undefined;
    if (!phone || last === undefined || owner === next || next.userId === null) continue;
    const at = last + identityRng.int(2, 4) * DAY + identityRng.int(0, 40_000) * SEC;
    if (at + DAY >= end) continue;
    const held: Device = {
      ...phone,
      key: `${phone.key}-noreset${i}`,
      userId: owner.userId,
      traits: { ...phone.traits },
    };
    startSession(held);
    openApp(next, held, at, true);
    act(at + 3 * SEC, next, held, "screen", { name: "Home" });
    const t = usage(next, held, at + 3 * SEC, rng.int(1, 3));
    login(next, held, t + 30 * SEC);
    usage(next, held, t + 35 * SEC, rng.int(2, 5));
    i++;
  }

  const kept = actions.filter((a) => a.at < end).sort((a, b) => a.at - b.at);
  return { seed, startMs: start, endMs: end, persons, actions: kept };
}

/**
 * Groups the scenario's calls into the requests an SDK would send: per device, in the SDK's
 * batching style; sessions made offline arrive 2 to 40 hours late; 2% of client requests are
 * sent twice (a retry after a lost response).
 */
export function deliver(
  scenario: Scenario,
  style: (device: DeviceType) => DeliveryStyle,
): DeliveryBatch[] {
  const rng = new Rng(scenario.seed ^ 0x5eed);
  const byDevice = new Map<string, Action[]>();
  for (const action of scenario.actions) {
    const list = byDevice.get(action.device.key);
    if (list) list.push(action);
    else byDevice.set(action.device.key, [action]);
  }
  const batches: DeliveryBatch[] = [];
  const push = (sendAt: number, actions: readonly Action[]) => {
    const device = (actions[0] as Action).device;
    batches.push({ sendAt, device, actions, retry: false });
    if (device.type !== "server" && rng.next() < 0.02) {
      batches.push({ sendAt: sendAt + 15 * SEC, device, actions, retry: true });
    }
  };
  for (const list of byDevice.values()) {
    const type = (list[0] as Action).device.type;
    const how = style(type);
    // Offline sessions are held back whole, whatever the style.
    const online = list.filter((a) => !a.offline);
    const offlineBySession = new Map<string, Action[]>();
    for (const action of list) {
      if (!action.offline) continue;
      const key = action.sessionId ?? "";
      const session = offlineBySession.get(key);
      if (session) session.push(action);
      else offlineBySession.set(key, [action]);
    }
    for (const session of offlineBySession.values()) {
      const sendAt = (session[session.length - 1] as Action).at + (2 + rng.next() * 38) * 3600_000;
      for (let i = 0; i < session.length; i += 20) push(sendAt, session.slice(i, i + 20));
    }
    if (how.kind === "each") {
      for (const action of online) push(action.at + how.delayMs, [action]);
      continue;
    }
    let group: Action[] = [];
    const flush = () => {
      if (group.length > 0) push((group[group.length - 1] as Action).at + how.delayMs, group);
      group = [];
    };
    for (const action of online) {
      const first = group[0];
      if (
        first &&
        (action.at - first.at > how.windowMs ||
          group.length >= how.max ||
          action.sessionId !== first.sessionId)
      ) {
        flush();
      }
      group.push(action);
    }
    flush();
  }
  return batches.sort((a, b) => a.sendAt - b.sendAt);
}

/** ISO 8601 with milliseconds and `Z`, as the JavaScript SDKs write it. */
export function isoMs(epochMs: number): string {
  return new Date(epochMs).toISOString();
}
