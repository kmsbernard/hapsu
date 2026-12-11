// Pure Web-Standard Mixpanel ImportSpec core (ZERO `node:*` imports) so Check C runs inside
// Cloudflare Workers Vitest (`apps/ingest/test/harness-import-replay.test.ts`) as well as Node.
import {
  MixpanelProjectTimezone,
  normalizeStoredMixpanelEvent,
  normalizeStoredMixpanelProfile,
} from "../../../apps/ingest/src/adapters/mixpanel/index.ts";
import {
  bytesToUtf8,
  type Call,
  type DayRange,
  type ImportedRow,
  type ImportNormalizeResult,
  type RawRequest,
  type StoredContext,
  utf8ToBytes,
} from "../../core/index.ts";
import { checkStoredImportTimes } from "../../import/check-times.ts";
import type {
  CheckableImportSpec,
  ExpectedProfile,
  ExpectedSeedSlice,
  ImportParityWaiver,
  ProfileSnapshotSpec,
} from "../../import/check-types.ts";
import { mixpanelManifest } from "../../protocols/index.ts";
import { deterministicUuidPure } from "../posthog/import-spec.ts";

export const MIXPANEL_IMPORT_GENERATOR_V1 = "v1";
export const MIXPANEL_DEFAULT_SEED_V1 = "hapsu-mixpanel-seed-v1";

/** Seeded projects are created after 2023, so Mixpanel stores and exports their times in UTC. */
const SEEDED_PROJECT_TIMEZONE = new MixpanelProjectTimezone("UTC");

/**
 * Documented live-vs-import differences for Mixpanel events (spec `6.9.mixpanel`).
 * The seed slice sends no `$identify` (the export leaves it out) and gives every event an
 * `$insert_id`, so no column needs a waiver. Phase 2 live captures may add entries here; each must
 * name the spec row that allows it.
 */
export const MIXPANEL_IMPORT_PARITY_WAIVERS: readonly ImportParityWaiver[] = [];

/**
 * Traits only the `/engage` snapshot carries: Mixpanel sets `$last_seen` itself. Confirm the full
 * list against a live `/engage` page (design §3.8 item 10) before relying on it.
 */
export const MIXPANEL_SNAPSHOT_ONLY_TRAIT_KEYS: readonly string[] = ["$last_seen"];

interface SeedIds {
  readonly deviceId: string;
  readonly anonDistinctId: string;
  readonly userId: string;
  readonly markerUser: string;
}

function seedIds(day: string): SeedIds {
  const deviceId = `seed-device-${day}`;
  return {
    deviceId,
    anonDistinctId: `$device:${deviceId}`,
    userId: `seed-user-${day}`,
    markerUser: `seed-marker-${day}`,
  };
}

function pythonSender() {
  const sender = mixpanelManifest.senders.find((s) => s.id === "python");
  const fakeKey = mixpanelManifest.wire.fakeKeys.python;
  const render = mixpanelManifest.wire.render;
  if (!sender || !fakeKey || !render) {
    throw new Error("mixpanelManifest requires wire.render, python sender, and python fakeKey");
  }
  return { sender, fakeKey, render };
}

function renderSync(
  calls: readonly Call[],
  ctx: { readonly key: string; readonly now: Date; readonly eventIds: readonly string[] },
): RawRequest {
  const rendered = pythonSender().render(calls, { ...ctx, senderId: "python" });
  if (rendered instanceof Promise) {
    throw new Error("Expected synchronous mixpanelManifest.wire.render");
  }
  return rendered;
}

/**
 * The v1 seed slice: five `/track` events from the Python sender (anonymous, identified with both
 * IDs, page view, non-ASCII, marker) and one `/engage` `$set` profile.
 *
 * Left out on purpose: `$identify` (the export leaves it out, H5) and `$create_alias` (whether the
 * export keeps it is design §3.8 item 1, still unmeasured).
 */
function buildV1Slice(options: {
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): ExpectedSeedSlice {
  const { seed, day } = options;
  const now = options.now ?? new Date(`${day}T12:00:00.000Z`);
  const { sender, fakeKey } = pythonSender();
  const ids = seedIds(day);
  const id = (label: string) =>
    deterministicUuidPure(`mixpanel-${MIXPANEL_IMPORT_GENERATOR_V1}`, seed, day, label);
  const baseTag = { kind: "seed", generator_version: MIXPANEL_IMPORT_GENERATOR_V1, seed, day };

  const eventSpecs: { label: string; call: Call }[] = [
    {
      label: "anon_track",
      call: {
        marker: `${day}#1`,
        kind: "track",
        name: "product_viewed",
        user: ids.anonDistinctId,
        properties: {
          hapsu_harness: baseTag,
          $device_id: ids.deviceId,
          sku: "pro-monthly",
          price: 19.99,
        },
      },
    },
    {
      label: "identified_track",
      call: {
        marker: `${day}#2`,
        kind: "track",
        name: "order_completed",
        user: ids.userId,
        properties: {
          hapsu_harness: baseTag,
          $user_id: ids.userId,
          $device_id: ids.deviceId,
          amount: 49.5,
          currency: "USD",
        },
      },
    },
    {
      label: "pageview",
      call: {
        marker: `${day}#3`,
        kind: "page",
        user: ids.userId,
        properties: {
          hapsu_harness: baseTag,
          $user_id: ids.userId,
          $current_url: `https://synthetic.example.test/seed/${day}?utm_source=seed`,
        },
      },
    },
    {
      label: "unicode_track",
      call: {
        marker: `${day}#4`,
        kind: "track",
        name: "결제_완료",
        user: ids.userId,
        properties: { hapsu_harness: baseTag, $user_id: ids.userId, item: "커피 ☕" },
      },
    },
    {
      label: "seed_marker",
      call: {
        marker: `${day}#marker`,
        kind: "track",
        name: "hapsu_seed_marker",
        user: ids.markerUser,
        properties: { hapsu_harness: baseTag, seed_marker: true, expected_non_marker_count: 4 },
      },
    },
  ];

  const calls = eventSpecs.map((s) => s.call);
  const eventIds = eventSpecs.map((s) => id(s.label));
  const track = renderSync(calls, { key: fakeKey, now, eventIds });
  const profiles = buildV1Profiles({ seed, day, now });

  return {
    generatorVersion: MIXPANEL_IMPORT_GENERATOR_V1,
    seed,
    day,
    markerEventId: id("seed_marker"),
    expectedEventIds: eventIds,
    calls,
    sender,
    liveRequests: [withoutRequestGeo(track)],
    snapshotRequests: profiles.liveRequests,
  };
}

/**
 * `ip=0` on `/track`: Mixpanel then adds no location from the seeding machine's address
 * (`mp_country_code`, `$region`, `$city`), so a seeded day carries no operator location and
 * matches a live replay that has no request geo either.
 */
function withoutRequestGeo(req: RawRequest): RawRequest {
  const query = new URLSearchParams(req.query ?? "");
  query.set("ip", "0");
  return { ...req, query: query.toString() };
}

function buildV1Profiles(options: {
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): { readonly profiles: readonly ExpectedProfile[]; readonly liveRequests: RawRequest[] } {
  const { seed, day } = options;
  const now = options.now ?? new Date(`${day}T12:00:00.000Z`);
  const { fakeKey } = pythonSender();
  const ids = seedIds(day);
  const traits = {
    $email: `${ids.userId}@example.com`,
    $name: `Seed User ${day}`,
    plan: "pro",
    seed_day: day,
    seed_name: seed,
  };
  const marker = `${day}#profile`;
  const engage = renderSync([{ marker, kind: "set_profile", user: ids.userId, traits }], {
    key: fakeKey,
    now,
    eventIds: [],
  });
  // `$ip: "0"` stops Mixpanel from adding the seeding machine's location to the profile.
  const records = JSON.parse(bytesToUtf8(engage.body ?? new Uint8Array(0))) as Record<
    string,
    unknown
  >[];
  const withoutGeo = records.map((r) => ({ ...r, $ip: "0" }));
  return {
    profiles: [{ distinctId: ids.userId, traits: { ...traits, hapsu_step: marker } }],
    liveRequests: [{ ...engage, body: utf8ToBytes(JSON.stringify(withoutGeo)) }],
  };
}

/** Synthetic stand-in for Mixpanel's receive stamps: `s` lands 1.5 s after the event time `t`. */
const SYNTHETIC_STAMP_DELAY_MS = 1_500;

/**
 * Builds Raw Data Export lines (`/api/2.0/export?time_in_ms=true`) for one seed slice from the
 * documented response shape: `{event, properties}` with `time` in milliseconds, `token` removed,
 * and the receive stamps and size keys Mixpanel adds on its servers. Synthetic: phase 2 replaces
 * or confirms this against a sanitized capture from the seeded project.
 */
export function buildSyntheticMixpanelExportLines(options: {
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): readonly string[] {
  const expected = createPureMixpanelImportSpec().computeExpectedSlice(options);
  const lines: string[] = [];
  for (const req of expected.liveRequests) {
    const records = JSON.parse(bytesToUtf8(req.body ?? new Uint8Array(0))) as {
      event: string;
      properties: Record<string, unknown>;
    }[];
    for (const record of records) {
      const { token: _token, time, ...rest } = record.properties;
      const timeMs = Number(time) * 1_000;
      const stampMs = timeMs + SYNTHETIC_STAMP_DELAY_MS;
      lines.push(
        JSON.stringify({
          event: record.event,
          properties: {
            time: timeMs,
            ...rest,
            $mp_api_endpoint: "api.mixpanel.com",
            $mp_api_timestamp_ms: stampMs,
            $mp_event_size: JSON.stringify(record).length,
            mp_processing_time_ms: stampMs + 300,
          },
        }),
      );
    }
  }
  return lines;
}

/**
 * Builds `/engage` result records for one seed slice: `{$distinct_id, $properties}` with the `$set`
 * traits plus `$last_seen` as project wall-clock time without an offset. Synthetic: the
 * `$last_seen` format and any other server-added keys are design §3.8 items 9 and 10.
 */
export function buildSyntheticMixpanelEngageRecords(options: {
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): readonly string[] {
  const expected = createPureMixpanelImportSpec().computeExpectedSlice(options);
  const now = options.now ?? new Date(`${options.day}T12:00:00.000Z`);
  const lastSeen = now.toISOString().slice(0, 19);
  const lines: string[] = [];
  for (const req of expected.snapshotRequests ?? []) {
    const records = JSON.parse(bytesToUtf8(req.body ?? new Uint8Array(0))) as {
      $distinct_id: string;
      $set: Record<string, unknown>;
    }[];
    for (const record of records) {
      lines.push(
        JSON.stringify({
          $distinct_id: record.$distinct_id,
          $properties: { ...record.$set, $last_seen: lastSeen },
        }),
      );
    }
  }
  return lines;
}

function toResult(
  outcome:
    | Awaited<ReturnType<typeof normalizeStoredMixpanelEvent>>
    | Awaited<ReturnType<typeof normalizeStoredMixpanelProfile>>,
): ImportNormalizeResult {
  if (outcome.kind === "row") {
    const edge = "edge" in outcome ? outcome.edge : null;
    return {
      events: [outcome.row],
      identityEdges: edge ? [edge] : [],
      rejected: [],
      discarded: {},
    };
  }
  if (outcome.kind === "discarded") {
    return { events: [], identityEdges: [], rejected: [], discarded: { [outcome.reason]: 1 } };
  }
  return {
    events: [],
    identityEdges: [],
    rejected: [{ index: 0, reason: outcome.reason }],
    discarded: {},
  };
}

export const MIXPANEL_PROFILE_SNAPSHOT: ProfileSnapshotSpec = {
  snapshotOnlyTraitKeys: MIXPANEL_SNAPSHOT_ONLY_TRAIT_KEYS,

  async normalizeProfile(record, ctx): Promise<ImportNormalizeResult> {
    return toResult(
      await normalizeStoredMixpanelProfile(record, {
        projectId: ctx.projectId,
        snapshotDay: ctx.snapshotDay,
        timezone: SEEDED_PROJECT_TIMEZONE,
      }),
    );
  },

  computeExpectedProfiles(args) {
    if (args.generatorVersion !== MIXPANEL_IMPORT_GENERATOR_V1) {
      throw new Error(`Unsupported Mixpanel seed generator version: "${args.generatorVersion}"`);
    }
    return buildV1Profiles(args);
  },

  isSnapshotRow(row, snapshotDay) {
    if (row.source_protocol !== "mixpanel" || row.event_name !== "$identify") return false;
    const ingest = typeof row.__ingest_ts === "string" ? row.__ingest_ts : row.received_at;
    return Date.parse(ingest) === Date.parse(`${snapshotDay}T00:00:00.000Z`);
  },
};

export function createPureMixpanelImportSpec(): Omit<
  CheckableImportSpec,
  "readableDays" | "preflightCheckB" | "seed" | "exportDay"
> & {
  readableDays(now: Date): DayRange;
} {
  return {
    service: "mixpanel",
    protocol: "mixpanel",
    stagingPrefix: "import/staging/",
    currentGeneratorVersion: MIXPANEL_IMPORT_GENERATOR_V1,
    defaultSeed: MIXPANEL_DEFAULT_SEED_V1,
    supportedGeneratorVersions: [MIXPANEL_IMPORT_GENERATOR_V1],
    liveParityWaivers: MIXPANEL_IMPORT_PARITY_WAIVERS,
    profiles: MIXPANEL_PROFILE_SNAPSHOT,

    cli: {
      run(range: DayRange): readonly string[] {
        return ["import", "mixpanel", "--from", range.from, "--to", range.to];
      },
      verify(): readonly string[] {
        return ["import", "mixpanel", "--verify"];
      },
      rerun(range: DayRange): readonly string[] {
        return ["import", "mixpanel", "--from", range.from, "--to", range.to, "--no-watermark"];
      },
    },

    async normalizeStored(record: unknown, ctx: StoredContext): Promise<ImportNormalizeResult> {
      return toResult(
        await normalizeStoredMixpanelEvent(record, {
          projectId: ctx.projectId,
          timezone: SEEDED_PROJECT_TIMEZONE,
        }),
      );
    },

    checkTimes(row: ImportedRow): string | null {
      return checkStoredImportTimes(row, "Mixpanel");
    },

    computeExpectedSlice(args): ExpectedSeedSlice {
      if (args.generatorVersion === MIXPANEL_IMPORT_GENERATOR_V1) {
        return buildV1Slice(args);
      }
      throw new Error(`Unsupported Mixpanel seed generator version: "${args.generatorVersion}"`);
    },

    readableDays(): DayRange {
      return { from: "", to: "" };
    },
  };
}
