import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";

/** Core canonical scenario step kinds (§8). Open string union so protocols can add custom steps (§6.3). */
export type CoreStepKind =
  | "track"
  | "identify"
  | "page"
  | "screen"
  | "group"
  | "alias"
  | "reset"
  | "flush"
  | "background"
  | "foreground"
  | "restart"
  | "wait";

export type StepKind = CoreStepKind | (string & {});

/** Wire-level HTTP request as captured on the network or rendered by a manifest. */
export interface RawRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
}

/** Result of decoding a wire request via `WireSpec.decode`. */
export interface DecodedRequest {
  /** UTF-8 text of the decoded body, or null if the request has no body. */
  readonly text: string | null;
  /** Parsed JSON body (or null if no body or parse failed). */
  readonly json: unknown;
  /** Non-empty error message when a non-empty body failed to decode or parse. */
  readonly parseError?: string | undefined;
}

/** Minimal event summary extracted from a decoded wire request before normalization. */
export interface WireEvent {
  /**
   * Canonical client-issued wire event ID that the adapter must preserve as `event_id`.
   * Omit when the wire record carries no canonical ID so Layer 1 expects a generated `h1:`/`r1:` ID.
   */
  readonly id?: string | undefined;
  /**
   * Optional transport/recorder-only correlation ID used by recorders for resend, attempt, and
   * origin tracking when a wire record has no canonical `event_id`. Ignored by Layer 1 canonical
   * event-ID preservation checks.
   */
  readonly correlationId?: string | undefined;
  readonly kind?: string | undefined;
  readonly name?: string | undefined;
}

/**
 * Data-only conditions on a stub entry. Every present field must hold.
 * An omitted field is not constrained. There is no function: a manifest stays
 * JSON-serializable and the same request always selects the same entry.
 */
export interface StubMatch {
  /** Each query parameter must equal this value. Extra query parameters are ignored. */
  readonly query?: Readonly<Record<string, string>> | undefined;
  /**
   * Each `application/x-www-form-urlencoded` body field must equal this value.
   * The raw body is read as UTF-8. Content-Type is not consulted. Extra fields
   * are ignored. A missing body does not match a non-empty field list.
   */
  readonly form?: Readonly<Record<string, string>> | undefined;
  /** Each header must equal this value. Names are compared case-insensitively. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/** Planned HTTP response returned by a stub upstream during recording. */
export interface StubResponse {
  readonly method: string;
  /** Exact path or Hono-style path pattern (e.g. "/v1/projects/:writeKey/settings"). */
  readonly path: string;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body: unknown;
  /**
   * Optional request match. The first entry whose method, path, and match all
   * hold wins, so a more specific entry listed earlier overrides a plain one.
   * `findStubResponse` ignores this field.
   */
  readonly match?: StubMatch | undefined;
}

/** Neutral call description used by scenarios, `render`, and layer 2 call facts (§6.4, §7.2). */
export interface Call {
  readonly marker?: string | undefined;
  readonly kind: StepKind;
  readonly name?: string | undefined;
  /**
   * Optional normalized `event_name` when a protocol adapter maps a vendor event type name to a
   * different canonical name (defaults to `name` when omitted).
   */
  readonly expectedEventName?: string | undefined;
  /** True when the call is intentionally discarded by the adapter (Layer 2 asserts 0 matching rows). */
  readonly discarded?: boolean | undefined;
  readonly user?: string | undefined;
  /**
   * Optional, marked calls only: replaces the `user` check. The row passes when at least one of
   * `distinct_id` and `user_id` is set and every one that is set is in this list (for a vendor
   * that may rewrite the ID later, e.g. an identity merge). Checked even without `user`;
   * `user` still drives rendering.
   */
  readonly users?: readonly string[] | undefined;
  readonly anonymousId?: string | undefined;
  readonly previousId?: string | undefined;
  readonly groupId?: string | undefined;
  readonly groupType?: string | undefined;
  readonly properties?: Readonly<Record<string, unknown>> | undefined;
  readonly traits?: Readonly<Record<string, unknown>> | undefined;
  readonly edge?: boolean | undefined;
  readonly timestamp?: string | undefined;
}

export interface RenderContext {
  readonly key: string;
  readonly now: Date;
  readonly eventIds: readonly string[];
  /** For a signed webhook delivery: the secret to sign with. */
  readonly signingSecret?: string | undefined;
  /** Optional sender ID when a protocol's wire shape varies by sender. */
  readonly senderId?: string | undefined;
}

/** Classification of a wire request by a protocol manifest. */
export interface RequestClassification {
  readonly kind: "ingest" | "aux" | "unknown";
  readonly sender?: string | undefined;
}

/** Wire-level specification of a protocol; usable before any adapter exists (§6.1). */
export interface WireSpec {
  /** Ingest or aux, and optionally which sender. May read query and headers. */
  classify(request: RawRequest): RequestClassification;
  /** What the stub upstream answers on each route. */
  readonly stubResponses: readonly StubResponse[];
  /** Wire bytes → decoded text + JSON through whatever compression/encoding the protocol stacks. */
  decode(request: RawRequest): Promise<DecodedRequest>;
  /** Events carried by one decoded ingest request. */
  events(decoded: DecodedRequest, request?: RawRequest): readonly WireEvent[];
  /** Every credential value carried in the request, wherever it sits. */
  findKeys(decoded: DecodedRequest, request: RawRequest): readonly string[];
  /**
   * User-Agent strings carried inside the request payload for strict privacy checks (§7.2).
   * Lives on the manifest so shared Layer 1 code carries zero protocol-specific field names.
   */
  extractUserAgents?(decoded: DecodedRequest, request: RawRequest): readonly string[];
  /** Allowed fake keys (by sender or role). Any other key fails recording closed. */
  readonly fakeKeys: Readonly<Record<string, string>>;
  /** Extra protocol-specific request headers to preserve in Format 2 fixtures (lowercase names). */
  readonly recordedHeaders?: readonly string[] | undefined;
  /**
   * Calls in wire form built without an SDK (§6.4).
   * Optional during H1a (added per protocol in H1c / H12 / H5).
   */
  render?:
    | ((calls: readonly Call[], ctx: RenderContext) => Promise<RawRequest> | RawRequest)
    | undefined;
  /**
   * Optional per-request default replay expectations layered between `sender.expect`
   * and an individual fixture's `expect` block (§7.1–7.2).
   */
  defaultExpect?(request: RawRequest, sender?: Sender): Partial<FixtureExpect> | undefined;
}

/** Default or per-fixture expectations for Layer 1 replay (§7.1–7.2). */
export interface FixtureExpect {
  readonly rejected: readonly string[];
  readonly discarded: Readonly<Record<string, number>>;
  readonly time_basis: readonly string[];
  /** Override client-class geo expectation (e.g. false for opt-out events). */
  readonly geo?: boolean | undefined;
  /** Allow `sdk_name` to be NULL/undefined on rows from this fixture. */
  readonly sdk_name_nullable?: boolean | undefined;
}

export interface UnsupportedStep {
  readonly step: StepKind;
  readonly reason: string;
}

/** Protocol-neutral descriptor used by the Playwright web recorder so it names no protocol (§8). */
export interface WebRecorderVariant {
  readonly id: string;
  readonly batching: boolean;
  readonly automaticArrival?: boolean | undefined;
}

export interface WebDriverSpec {
  /** Static JS assets to serve from the web recorder's page server (URL path -> path relative to web-recorder dir). */
  readonly assets: Readonly<Record<string, string>>;
  /** Optional classic `<script src="...">` URL paths to inject before `/client.js`. */
  readonly scriptTags?: readonly string[] | undefined;
  /** Browser recording variants (e.g. default vs batching). */
  readonly variants: readonly WebRecorderVariant[];
}

export interface Sender {
  readonly id: string;
  readonly kind: "sdk" | "vendor";
  readonly class: "client" | "server";
  /** Registered runtime ID (§6.3). */
  readonly runtime: string;
  readonly package?: string | undefined;
  readonly version: string;
  /** `sdk_name` values this sender's normalized rows may carry. */
  readonly reportsAs: readonly string[];
  readonly expect?: Partial<FixtureExpect> | undefined;
  readonly automated: boolean;
  readonly transport: "http" | "https-required";
  readonly steps: readonly StepKind[];
  readonly unsupportedSteps?: readonly UnsupportedStep[] | undefined;
  /** Optional repo-relative path to this sender's recording driver script (e.g. `python-uv`). */
  readonly driverScript?: string | undefined;
  /** Optional Playwright web-recorder descriptor for `web-playwright` senders. */
  readonly webDriver?: WebDriverSpec | undefined;
  /**
   * Opt-out reason for client senders that never carry browser User-Agent / URL query markers
   * (e.g., native mobile apps without page URLs). Omitting this on a `client` sender requires
   * both markers to appear in its corpus (§7.2 row 9).
   */
  readonly noBrowserPrivacyMarkersReason?: string | undefined;
  /**
   * Opt-out reason when a sender is intentionally pinned to an older SDK version for backward-
   * compatibility regression coverage, so the weekly drift job reports `NOT_MONITORED` instead
   * of raising update noise (§11).
   */
  readonly pinnedLegacyReason?: string | undefined;
}

export interface Scenario {
  readonly id: string;
  readonly description?: string | undefined;
  readonly calls: readonly Call[];
}

export interface Uncovered {
  readonly kind: "route" | "journey" | "sender" | "other";
  readonly target: string;
  readonly reason: string;
  /**
   * Id in harness/recording-waivers.json when this entry is a recording waiver
   * (a constructed scenario, session replay, a pin that will not build, or the
   * like). Route and journey coverage gaps omit it. A referenced id must be in
   * the ledger, and every ledger id must be referenced by some entry.
   */
  readonly recordingWaiverId?: string | undefined;
}

/** Structural adapter interface matching `apps/ingest`'s `ProtocolAdapter` without depending on it. */
export interface AdapterRouteRef {
  readonly method: string;
  readonly path: string;
  readonly credential?: "write_key" | "webhook" | undefined;
}

export interface AdapterRef {
  readonly protocol: string;
  readonly ingestRoutes: readonly AdapterRouteRef[];
  readonly auxRoutes: readonly AdapterRouteRef[];
}

/** Protocol manifest: one per ingest adapter (SDK protocol or webhook source) (§6.1). */
export interface ProtocolHarness {
  readonly protocol: string;
  readonly wire: WireSpec;
  readonly senders: readonly Sender[];
  readonly adapter?: AdapterRef | undefined;
  readonly scenarios?: readonly Scenario[] | undefined;
  readonly uncovered?: readonly Uncovered[] | undefined;
}

/** Runtime module: one per way of installing, driving, and version-checking a sender (§6.3). */
export interface Runtime {
  readonly id: string;
  readonly kind: "sdk" | "vendor";
  readonly automated: boolean;
  readonly description: string;
  readonly registry?: string | undefined;
}

// ---------------------------------------------------------------------------
// Service modules, Oracle & ImportSpec (§6.2, §9)
// ---------------------------------------------------------------------------

export interface NotAvailable {
  readonly state: "no tool" | "n/a" | "unverified";
  readonly reason: string;
}

export interface TimeWindow {
  readonly from: Date;
  readonly to: Date;
}

export interface DayRange {
  readonly from: string; // YYYY-MM-DD (UTC)
  readonly to: string; // YYYY-MM-DD (UTC)
}

export interface OraclePreflight {
  readonly ok: boolean;
  readonly verdict:
    | "PASS"
    | "BLOCKED_ENV"
    | "BLOCKED_CREDENTIALS"
    | "BLOCKED_RATE_LIMIT"
    | "BLOCKED_STALE_SEED"
    | "BLOCKED_APPROVAL"
    | "BLOCKED_NEEDS_HUMAN";
  readonly detail: string;
}

export interface Probe {
  readonly id: string;
  readonly description: string;
  readonly request: RawRequest;
}

export interface SendResult {
  readonly probeId?: string | undefined;
  readonly status: number;
  readonly body: unknown;
}

export interface StoredEvent {
  readonly raw: unknown;
}

export interface OracleClient {
  preflight(): Promise<OraclePreflight>;
  probes(args: { runId: string; now: Date }): readonly Probe[];
  send(requests: readonly RawRequest[], role: "scratch" | "seeded"): Promise<readonly SendResult[]>;
  export(window: TimeWindow, runId: string): AsyncIterable<StoredEvent>;
}

export interface StoredContext {
  readonly projectId: string;
}

export interface ImportRejectedEvent {
  readonly index: number;
  readonly reason: string;
}

export interface ImportNormalizeResult {
  readonly events: readonly EventsRow[];
  readonly identityEdges: readonly IdentityEdgesRow[];
  readonly rejected: readonly ImportRejectedEvent[];
  readonly discarded: Readonly<Record<string, number>>;
}

export interface SeedReceipt {
  readonly day: string;
  readonly generatorVersion: string;
  readonly eventCount: number;
}

export interface ImportedRow {
  readonly received_at: string;
  readonly occurred_at: string;
  readonly original_at?: string | null | undefined;
  readonly sent_at?: string | null | undefined;
  readonly time_basis: string;
  readonly __ingest_ts?: string | undefined;
}

export interface ImportSpec {
  readonly cli: {
    run(range: DayRange): readonly string[];
    verify(): readonly string[];
    rerun(range: DayRange): readonly string[];
  };
  normalizeStored(record: unknown, ctx: StoredContext): Promise<ImportNormalizeResult>;
  seed(slice: readonly RawRequest[], day: string): Promise<SeedReceipt>;
  readableDays(now: Date): DayRange;
  checkTimes(row: ImportedRow): string | null;
  readonly stagingPrefix: string;
}

export interface ServiceHarness {
  readonly service: string;
  readonly protocol: string;
  readonly oracle: OracleClient | NotAvailable;
  readonly import: ImportSpec | NotAvailable;
}

// ---------------------------------------------------------------------------
// Fixture Format 2 (on disk) vs LoadedFixture (in memory) (§7.1)
// ---------------------------------------------------------------------------

export interface FixtureSenderMeta {
  readonly id: string;
  readonly package?: string | undefined;
  readonly version: string;
  readonly device?: string | undefined;
}

export interface FixtureRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body_base64: string;
  readonly body_text: string | null;
}

export interface FixtureResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body: unknown;
}

/** Exact JSON shape stored on disk for a Format 2 fixture (§7.1). */
export interface Format2FixtureFile {
  readonly format: 2;
  readonly protocol?: string | undefined;
  readonly scenario: string;
  readonly seq: number;
  readonly origin: "recorded" | "constructed";
  readonly upstream: "stub" | "worker";
  /**
   * Wire-byte provenance. Omitted (defaults to `"original"`) for native Format 2 captures and
   * constructed fixtures; `"reencoded"` only for pre-Format-2 recordings migrated from decoded
   * payloads whose original wire bytes were never saved.
   */
  readonly wire?: "original" | "reencoded" | undefined;
  readonly sender: FixtureSenderMeta;
  readonly received_at: string;
  readonly client_ip: string;
  readonly request: FixtureRequest;
  readonly response: FixtureResponse;
  /** Partial override over sender defaults (`DEFAULT_EXPECT` + `sender.expect`). */
  readonly expect?: Partial<FixtureExpect> | undefined;
}

/** In-memory loaded fixture produced by `loadFixtureFile` from a Format 2 file. */
export interface LoadedFixture {
  readonly format: 2;
  /** Unique identifier within the corpus (repo-relative path without `.json`). */
  readonly id: string;
  readonly protocol: string;
  readonly scenario: string;
  readonly seq: number;
  readonly origin: "recorded" | "constructed";
  readonly upstream: "stub" | "worker";
  /** Whether `body_base64` holds original wire bytes or was re-encoded during Format 2 migration. */
  readonly wire: "original" | "reencoded";
  readonly sender: FixtureSenderMeta;
  readonly received_at: string;
  readonly client_ip: string;
  readonly request: FixtureRequest;
  readonly response: FixtureResponse;
  /** Fully resolved expectation (defaults + sender + fixture overrides). */
  readonly expect: FixtureExpect;
}

export interface CallsFile {
  readonly calls: readonly Call[];
}

export interface RowsFile {
  readonly events: readonly EventsRow[];
  readonly identity_edges: readonly IdentityEdgesRow[];
}

// ---------------------------------------------------------------------------
// Reports, Failures & Waivers (§4.2, §7.4–7.5)
// ---------------------------------------------------------------------------

export interface FailureItem {
  readonly fixtureId: string;
  readonly protocol: string;
  readonly senderId: string;
  readonly check: string;
  readonly groupKey: string;
  readonly detail: string;
}

export interface GroupedFailure {
  readonly groupKey: string;
  readonly check: string;
  readonly protocol: string;
  readonly senders: readonly string[];
  readonly count: number;
  readonly sampleFixture: string;
  readonly detail: string;
}

export interface SenderCoverage {
  readonly protocol: string;
  readonly senderId: string;
  readonly total: number;
  readonly ingest: number;
  readonly aux: number;
  readonly recorded: number;
  readonly constructed: number;
  readonly format2: number;
  readonly withCallFacts: number;
  readonly unclaimedRows?: number | undefined;
  readonly unadapted: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly skipReason?: string | undefined;
}

export interface WaiverEntry {
  readonly kind:
    | "golden_rows"
    | "fixture_expect"
    | "calls"
    | "unsupported_step"
    | "uncovered"
    | "oracle_comparison";
  readonly protocol: string;
  readonly target: string;
  readonly reason: string;
}

export interface Level1Report {
  readonly version: 1;
  readonly level: 1;
  readonly verdict: "PASS" | "FAIL";
  readonly partial?: boolean | undefined;
  readonly partialReason?: string | undefined;
  readonly timestamp: string;
  readonly coverage: readonly SenderCoverage[];
  readonly waivers: readonly WaiverEntry[];
  readonly failures: readonly GroupedFailure[];
}
