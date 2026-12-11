// Protocol-agnostic Check B / Check C import verification types (§9.2–§9.4).
// ZERO hardcoded protocol, vendor, or SDK names.
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import type {
  Call,
  ImportNormalizeResult,
  ImportSpec,
  OraclePreflight,
  RawRequest,
  Sender,
} from "../core/index.ts";

export interface ExpectedSeedSlice {
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly markerEventId: string;
  readonly expectedEventIds: readonly string[];
  readonly calls: readonly Call[];
  readonly sender: Sender;
  /** Rendered live-ingest requests corresponding to the exact same slice (for Check C live parity). */
  readonly liveRequests: readonly RawRequest[];
  /**
   * Seed requests that write the vendor's current-state profiles rather than events. The seed
   * job sends them after `liveRequests`; event checks ignore them.
   */
  readonly snapshotRequests?: readonly RawRequest[] | undefined;
}

/** One profile the seed job wrote, as the import must store it. */
export interface ExpectedProfile {
  readonly distinctId: string;
  /** Traits the imported row must carry with exactly these values. Other traits may be present. */
  readonly traits: Readonly<Record<string, unknown>>;
}

/**
 * A service that also imports a current-state profile snapshot: one `identify` row per profile,
 * all on one snapshot day. Matched by `distinct_id`, because the vendor sets the profile's
 * time-derived ID input (§9.2 does not apply: the snapshot holds every seeded profile to date).
 */
export interface ProfileSnapshotSpec {
  /** Trait keys only the snapshot carries (set by the vendor). Waived in live parity. */
  readonly snapshotOnlyTraitKeys: readonly string[];
  normalizeProfile(
    record: unknown,
    ctx: { readonly projectId: string; readonly snapshotDay: string },
  ): Promise<ImportNormalizeResult>;
  /** The profiles one seeded day wrote, and the live requests that wrote them. */
  computeExpectedProfiles(args: {
    readonly generatorVersion: string;
    readonly seed: string;
    readonly day: string;
    readonly now?: Date | undefined;
  }): {
    readonly profiles: readonly ExpectedProfile[];
    readonly liveRequests: readonly RawRequest[];
  };
  /** True for an imported row that came from the snapshot taken on `snapshotDay`. */
  isSnapshotRow(row: EventsRow & { readonly __ingest_ts?: unknown }, snapshotDay: string): boolean;
}

export interface ImportParityWaiver {
  readonly field: string;
  readonly reason: string;
  readonly briefRef: string;
  /** Optional event name filter; omit to apply to all events where that documented field differs. */
  readonly eventName?: string | undefined;
}

export interface SeededCliTarget {
  readonly extraArgs: readonly string[];
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly redactValues: readonly string[];
}

export interface CheckableImportSpec extends ImportSpec {
  readonly service: string;
  readonly protocol: string;
  readonly currentGeneratorVersion: string;
  readonly defaultSeed: string;
  readonly supportedGeneratorVersions: readonly string[];
  computeExpectedSlice(args: {
    readonly generatorVersion: string;
    readonly seed: string;
    readonly day: string;
    readonly now?: Date | undefined;
  }): ExpectedSeedSlice;
  preflightCheckB(now?: Date): Promise<OraclePreflight>;
  exportDay(day: string): AsyncIterable<unknown>;
  /**
   * Resolves service-specific CLI flags and read-only credentials for Check D (`e2e/`).
   * Must NEVER return write-capable credentials or target a `sample` project (§9.4, §9.5).
   */
  resolveSeededCliTarget?(env?: NodeJS.ProcessEnv): SeededCliTarget;
  /** Exact documented differences between live ingest and stored-event import (brief §6.9). */
  readonly liveParityWaivers?: readonly ImportParityWaiver[] | undefined;
  /** Present when the import also loads a profile snapshot (Check C fixtures and Check D). */
  readonly profiles?: ProfileSnapshotSpec | undefined;
}

export interface ImportCheckFailure {
  readonly check: string;
  readonly detail: string;
}

export interface LiveParityDiff {
  readonly eventId: string;
  readonly eventName: string;
  readonly field: string;
  readonly importedValue: unknown;
  readonly liveValue: unknown;
  readonly waived: boolean;
  readonly waiver?: ImportParityWaiver | undefined;
}

export interface ImportCheckReport {
  readonly service: string;
  readonly check: "check_b" | "check_c";
  readonly day: string;
  readonly generatorVersion?: string | undefined;
  readonly seed?: string | undefined;
  readonly verdict:
    | "PASS"
    | "FAIL"
    | "BLOCKED_ENV"
    | "BLOCKED_CREDENTIALS"
    | "BLOCKED_RATE_LIMIT"
    | "BLOCKED_STALE_SEED";
  readonly detail: string;
  readonly expectedEventCount: number;
  readonly importedEventCount: number;
  readonly importedEdgeCount: number;
  readonly missingEventIds: readonly string[];
  readonly extraEventIds: readonly string[];
  readonly failures: readonly ImportCheckFailure[];
  readonly parityDiffs: readonly LiveParityDiff[];
  readonly waivedParityDiffs: readonly LiveParityDiff[];
}

export interface LiveReplayResult {
  readonly events: readonly EventsRow[];
  readonly identityEdges: readonly IdentityEdgesRow[];
}
