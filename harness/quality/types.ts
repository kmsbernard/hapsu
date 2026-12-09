/**
 * Types of the analysis quality check (`pnpm harness quality`, harness/quality/README.md).
 *
 * The check asks a different question from the 6-cell grid of harness/core: not "does the
 * Worker store what the spec says" but "can the stored rows answer product questions
 * correctly". One simulated app is rendered into each protocol's SDK traffic, replayed through
 * the real Worker, and the answers the documented SQL gives are compared with what the
 * simulator knows happened.
 */

export type DeviceType = "web" | "ios" | "android" | "server";
export type ActionKind = "track" | "page" | "screen" | "identify" | "group";

export interface Utm {
  readonly source: string;
  readonly medium: string;
  readonly campaign: string;
}

/** Where a browser visit began: what SDKs persist as "session entry" and "initial" values. */
export interface Entry {
  readonly url: string;
  readonly referrer: string;
  readonly utm: Utm | null;
}

export interface PageState {
  readonly path: string;
  readonly url: string;
  readonly referrer: string;
  readonly title: string;
  readonly utm: Utm | null;
}

/** The device a call was made on, as it was at that moment. */
export interface DeviceSnapshot {
  /** One per device and login epoch: a phone handed to another person gets a new key. */
  readonly key: string;
  readonly type: DeviceType;
  /** Hardware identifier a mobile SDK reports. */
  readonly hardwareId: string;
  readonly appVersion: string;
  /** How far this device's clock is from the true time, in milliseconds. */
  readonly clockSkewMs: number;
  /** Country the request comes from; null for the backend. */
  readonly country: string | null;
  readonly ip: string;
}

/** What the SDK on the device had persisted when the call was made. */
export interface SdkState {
  readonly traits: Readonly<Record<string, unknown>>;
  readonly groupId: string | null;
  readonly screen: string;
  readonly page: PageState | null;
  readonly entry: Entry | null;
  readonly initial: Entry | null;
}

/** One SDK call the simulated app made. Protocol-neutral: renderers turn it into wire events. */
export interface Action {
  /** UUID. A renderer must make the stored `event_id` end with it (see `QualityRenderer`). */
  readonly mid: string;
  /** True time of the call, epoch milliseconds. */
  readonly at: number;
  readonly personId: string;
  readonly kind: ActionKind;
  /** Event name (`track`) or screen name (`screen`). */
  readonly name: string | null;
  readonly props: Readonly<Record<string, unknown>>;
  readonly traits: Readonly<Record<string, unknown>>;
  readonly groupId: string | null;
  readonly page: PageState | null;
  readonly device: DeviceSnapshot;
  /** Account ID the SDK knew at the time, null before login. */
  readonly userId: string | null;
  /**
   * Anonymous ID of the device. For the backend: the anonymous ID of the device the request came
   * from when the backend knows it (a signup or checkout request that carries the browser's or
   * phone's anonymous ID), otherwise null.
   */
  readonly anonymousId: string | null;
  /**
   * On a client `identify` that switches the device to another account without an SDK `reset()`:
   * the account ID the SDK still held. Null otherwise.
   */
  readonly replacedUserId: string | null;
  readonly sessionId: string | null;
  /** The phone was offline: the session is delivered hours later. */
  readonly offline: boolean;
  readonly state: SdkState;
}

export interface Person {
  readonly id: string;
  readonly country: string;
  readonly channel: string;
  /** utm_source of the landing page; null without a campaign or when the person began in the app. */
  readonly utmSource: string | null;
  readonly mobileFirst: boolean;
  userId: string | null;
  company: string | null;
  plan: string | null;
  revenue: number;
}

export interface Scenario {
  /**
   * Set only on a scenario rewritten to what a documented limitation lets the rows show
   * (`identity-limitation.ts`): the simulation it was derived from. Questions that pick their
   * subjects (not their answers) from the scenario pick them from this one.
   */
  readonly truth?: Scenario;
  readonly seed: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly persons: readonly Person[];
  /** Sorted by `at`. */
  readonly actions: readonly Action[];
}

/** How an SDK groups calls into requests. */
export type DeliveryStyle =
  /** One request per call, sent `delayMs` after it. */
  | { readonly kind: "each"; readonly delayMs: number }
  /** Calls within `windowMs` of the first one share a request, sent `delayMs` after the last. */
  | {
      readonly kind: "window";
      readonly windowMs: number;
      readonly max: number;
      readonly delayMs: number;
    };

export interface DeliveryBatch {
  /** True time the request is sent, epoch milliseconds. */
  readonly sendAt: number;
  readonly device: DeviceSnapshot;
  readonly actions: readonly Action[];
  /** A retry of an earlier request whose response was lost: same body, sent again. */
  readonly retry: boolean;
}

export interface RenderedRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Sent as-is when a string (e.g. form-encoded body), otherwise JSON-serialized. */
  readonly body: unknown;
}

/** What a protocol's SDKs do or do not send; questions pick their SQL by it. */
export interface ProtocolTraits {
  /** Client SDKs send a session ID that lands in `session_id`. */
  readonly sessionId: boolean;
  /**
   * Protocol sends user profile updates (`/engage`) and group updates (`/groups`) on separate
   * endpoints with `platform = 'unknown'`, `country_code = NULL`, and synthetic group actors
   * (`distinct_id_kind = 'group'`), as Mixpanel does (default false).
   */
  readonly separateProfileAndGroupEndpoints?: boolean;
  /**
   * The protocol's server SDKs send an anonymous ID beside the account ID, so a backend event
   * that knows both yields an `observed` identity edge (Segment `anonymousId`, Mixpanel
   * `$device_id` + `$user_id`; spec §6.3). PostHog server capture has no such field (default false).
   */
  readonly serverAnonymousId?: boolean;
}

/**
 * One protocol's SDK traffic for the scenario. Adding a protocol is adding one of these
 * (harness/quality/README.md, "Adding a protocol").
 */
export interface QualityRenderer {
  readonly protocol: string;
  /** A write key from harness/credentials.json and the project it maps to. */
  readonly writeKey: string;
  readonly projectId: string;
  readonly traits: ProtocolTraits;
  delivery(device: DeviceType): DeliveryStyle;
  /**
   * The request(s) the SDK sends for this batch. Each event's ID must end with its action's `mid`,
   * so the stored row can be matched to the action; a protocol whose adapter does not keep the
   * client ID sets `midOf` instead.
   */
  render(batch: DeliveryBatch): RenderedRequest | readonly RenderedRequest[];
  /** Recovers the action's `mid` from a stored row. Default: the last 36 characters of `event_id`. */
  midOf?(row: StoredEvent): string | null;
}

/** The columns of a stored `events` row the checks read. */
export interface StoredEvent {
  readonly project_id: string;
  readonly event_id: string;
  readonly received_at: string;
  readonly occurred_at: string;
  readonly time_basis: string;
  readonly event_kind: string;
  readonly event_name: string;
  readonly distinct_id: string;
  readonly platform: string;
  readonly country_code?: string | null;
  readonly app_version?: string | null;
  readonly [column: string]: unknown;
}

export interface StoredEdge {
  readonly project_id: string;
  readonly from_id: string;
  readonly to_id: string;
  readonly received_at: string;
  readonly edge_type: string;
  readonly [column: string]: unknown;
}

export type CheckOutcome = "PASS" | "FAIL" | "KNOWN_GAP" | "GAP_CLOSED";

export interface CheckResult {
  readonly id: string;
  readonly title: string;
  readonly ok: boolean;
  readonly outcome: CheckOutcome;
  readonly got: unknown;
  readonly want: unknown;
  readonly note?: string | undefined;
}
