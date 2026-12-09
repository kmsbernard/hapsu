// Pure Web-Standard PostHog ImportSpec core (ZERO `node:*` imports) so Check C runs inside
// Cloudflare Workers Vitest (`apps/ingest/test/harness-import-replay.test.ts`) as well as Node.
import { normalizeStoredPostHogEvent } from "../../../apps/ingest/src/adapters/posthog/stored.ts";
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
import type {
  CheckableImportSpec,
  ExpectedSeedSlice,
  ImportParityWaiver,
} from "../../import/check-types.ts";
import { posthogManifest } from "../../protocols/index.ts";

export const POSTHOG_IMPORT_GENERATOR_V2 = "v2";
export const POSTHOG_DEFAULT_SEED_V1 = "hapsu-seed-v1";
export const POSTHOG_DEFAULT_SEED_V2 = "hapsu-seed-v2";

// Minimal pure-JS SHA-256 (FIPS 180-4) so deterministic RFC-4122 UUIDs match `node:crypto`
// bit-for-bit synchronously in both Node and Cloudflare Workers runtimes.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(input: Uint8Array): Uint8Array {
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (const [idx, val] of [h0, h1, h2, h3, h4, h5, h6, h7].entries()) {
    outView.setUint32(idx * 4, val, false);
  }
  return out;
}

export function deterministicUuidPure(
  generatorVersion: string,
  seed: string,
  day: string,
  label: string,
): string {
  const hash = sha256Bytes(utf8ToBytes(`${generatorVersion}\0${seed}\0${day}\0${label}`));
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += (hash[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Documented live-vs-import differences for PostHog (brief §6.9).
 * Everything NOT listed here must match identically between live `hapsu-ingest` and
 * `normalizeStoredPostHogEvent` in Check C.
 */
export const POSTHOG_IMPORT_PARITY_WAIVERS: readonly ImportParityWaiver[] = [];

function buildV2Slice(options: {
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): ExpectedSeedSlice {
  const { seed, day } = options;
  const now = options.now ?? new Date(`${day}T12:00:00.000Z`);
  const render = posthogManifest.wire.render;
  const pySender = posthogManifest.senders.find((s) => s.id === "python");
  const fakeKey = posthogManifest.wire.fakeKeys.python;
  if (!render || !pySender || !fakeKey) {
    throw new Error("posthogManifest requires wire.render, python sender, and python fakeKey");
  }

  const id = (label: string) =>
    deterministicUuidPure(POSTHOG_IMPORT_GENERATOR_V2, seed, day, label);
  const anonId = `seed-anon-${day}`;
  const userId = `seed-user-${day}`;
  const prevId = `seed-prev-${day}`;
  const groupId = `seed-org-${day}`;
  const baseTag = {
    kind: "seed",
    generator_version: POSTHOG_IMPORT_GENERATOR_V2,
    seed,
    day,
  };

  const markerEventId = id("seed_marker");
  const eventSpecs: { label: string; call: Call }[] = [
    {
      label: "anon_track",
      call: {
        marker: `${day}#1`,
        kind: "track",
        name: "product_viewed",
        user: anonId,
        properties: { hapsu_harness: baseTag, sku: "pro-monthly", price: 19.99 },
      },
    },
    {
      label: "identify",
      call: {
        marker: `${day}#2`,
        kind: "identify",
        user: userId,
        anonymousId: anonId,
        traits: { plan: "pro", seed_day: day },
        properties: { hapsu_harness: baseTag },
        edge: true,
      },
    },
    {
      label: "identified_track",
      call: {
        marker: `${day}#3`,
        kind: "track",
        name: "order_completed",
        user: userId,
        properties: { hapsu_harness: baseTag, amount: 49.5, currency: "USD" },
      },
    },
    {
      label: "pageview",
      call: {
        marker: `${day}#4`,
        kind: "page",
        user: userId,
        properties: {
          hapsu_harness: baseTag,
          $current_url: `https://synthetic.example.test/seed/${day}?utm_source=seed&utm_campaign=h6a`,
          $referrer: "https://search.example.test/q",
        },
      },
    },
    {
      label: "screen",
      call: {
        marker: `${day}#5`,
        kind: "screen",
        name: "SeedHome",
        expectedEventName: "$screen",
        user: userId,
        properties: { hapsu_harness: baseTag },
      },
    },
    {
      label: "group",
      call: {
        marker: `${day}#6`,
        kind: "group",
        user: userId,
        groupType: "company",
        groupId,
        traits: { name: "Synthetic Seed Org" },
        properties: { hapsu_harness: baseTag },
      },
    },
    {
      label: "alias",
      call: {
        marker: `${day}#7`,
        kind: "alias",
        user: userId,
        previousId: prevId,
        properties: { hapsu_harness: baseTag },
      },
    },
    {
      label: "unicode_track",
      call: {
        marker: `${day}#8`,
        kind: "track",
        name: "결제_완료",
        user: userId,
        properties: { hapsu_harness: baseTag, item: "커피 ☕" },
      },
    },
    {
      label: "seed_marker",
      call: {
        marker: `${day}#marker`,
        kind: "track",
        name: "hapsu_seed_marker",
        user: `seed-marker-${day}`,
        properties: {
          hapsu_harness: baseTag,
          seed_marker: true,
          expected_non_marker_count: 8,
        },
      },
    },
  ];

  const renderCalls = eventSpecs.map((s) => s.call);
  const eventIds = eventSpecs.map((s) => id(s.label));
  const rendered = render(renderCalls, {
    key: fakeKey,
    now,
    eventIds,
    senderId: "python",
  });
  if (rendered instanceof Promise) {
    throw new Error("Expected synchronous posthogManifest.wire.render");
  }

  // On PostHog `$create_alias`, top-level `distinct_id` is `previousId` (brief §6.2).
  const calls: Call[] = renderCalls.map((c) =>
    c.kind === "alias" && c.previousId ? { ...c, user: c.previousId } : c,
  );

  return {
    generatorVersion: POSTHOG_IMPORT_GENERATOR_V2,
    seed,
    day,
    markerEventId,
    expectedEventIds: eventIds,
    calls,
    sender: pySender,
    liveRequests: [rendered],
  };
}

function buildV1ExpectedSlicePure(options: {
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): ExpectedSeedSlice {
  const seed = options.seed || POSTHOG_DEFAULT_SEED_V1;
  const day = options.day;
  const now = options.now ?? new Date(`${day}T12:00:00.000Z`);
  const baseMs = now.getTime();
  const ts = (offsetSec: number) => new Date(baseMs - (10 - offsetSec) * 1000).toISOString();
  const id = (label: string) => deterministicUuidPure("v1", seed, day, label);
  const pySender = posthogManifest.senders.find((s) => s.id === "python");
  const fakeKey = posthogManifest.wire.fakeKeys.python;
  if (!pySender || !fakeKey) {
    throw new Error("posthogManifest requires python sender and fakeKey");
  }

  const anonId = `seed-anon-${day}`;
  const userId = `seed-user-${day}`;
  const aliasOldId = `seed-prev-${day}`;
  const groupKey = `seed-org-${day}`;
  const baseTag = { kind: "seed", generator_version: "v1", seed, day };
  const baseProps = { $lib: "hapsu-seed", $lib_version: "v1", hapsu_harness: baseTag };
  const markerEventId = id("seed_marker");

  const batch = [
    {
      event: "product_viewed",
      distinct_id: anonId,
      uuid: id("anon_track"),
      timestamp: ts(0),
      properties: { ...baseProps, hapsu_step: `${day}#1`, sku: "pro-monthly", price: 19.99 },
    },
    {
      event: "$identify",
      distinct_id: userId,
      uuid: id("identify"),
      timestamp: ts(1),
      properties: {
        ...baseProps,
        $anon_distinct_id: anonId,
        $set: { plan: "pro", seed_day: day },
      },
    },
    {
      event: "order_completed",
      distinct_id: userId,
      uuid: id("identified_track"),
      timestamp: ts(2),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#3`,
        amount: 49.5,
        currency: "USD",
        items: [{ sku: "pro-monthly", qty: 1 }],
      },
    },
    {
      event: "결제_완료 🎉",
      distinct_id: userId,
      uuid: id("non_ascii_track"),
      timestamp: ts(3),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#4`,
        상품: "커피",
        note: "naïve – ✓",
      },
    },
    {
      event: "$pageview",
      distinct_id: userId,
      uuid: id("pageview"),
      timestamp: ts(4),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#5`,
        $current_url: `https://seed.example.test/pricing?utm_source=seed&day=${day}`,
        $pathname: "/pricing",
      },
    },
    {
      event: "$screen",
      distinct_id: userId,
      uuid: id("screen"),
      timestamp: ts(5),
      properties: { ...baseProps, hapsu_step: `${day}#6`, $screen_name: "홈" },
    },
    {
      event: "$groupidentify",
      distinct_id: `$company_${groupKey}`,
      uuid: id("group_identify"),
      timestamp: ts(6),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#7`,
        $group_type: "company",
        $group_key: groupKey,
        $group_set: { name: "Acme Seed", tier: "pro" },
      },
    },
    {
      event: "$create_alias",
      distinct_id: aliasOldId,
      uuid: id("alias"),
      timestamp: ts(7),
      properties: { ...baseProps, alias: userId },
    },
    {
      event: "$set",
      distinct_id: userId,
      uuid: id("set"),
      timestamp: ts(8),
      properties: { ...baseProps, hapsu_step: `${day}#9`, $set: { locale: "ko-KR" } },
    },
    {
      event: "$hapsu_seed_marker",
      distinct_id: `hapsu-seed-marker-${day}`,
      uuid: markerEventId,
      timestamp: ts(9),
      properties: {
        ...baseProps,
        hapsu_step: `${day}#marker`,
        hapsu_harness: {
          kind: "seed_marker",
          generator_version: "v1",
          seed,
          day,
          expected_event_count: 10,
        },
      },
    },
  ];

  const calls: Call[] = [
    { marker: `${day}#1`, kind: "track", name: "product_viewed", user: anonId },
    { kind: "identify", user: userId, edge: true },
    { marker: `${day}#3`, kind: "track", name: "order_completed", user: userId },
    { marker: `${day}#4`, kind: "track", name: "결제_완료 🎉", user: userId },
    { marker: `${day}#5`, kind: "page", user: userId },
    { marker: `${day}#6`, kind: "screen", user: userId },
    { marker: `${day}#7`, kind: "group" },
    { kind: "alias", user: aliasOldId, edge: true },
    { marker: `${day}#9`, kind: "track", name: "$set", user: userId },
    { marker: `${day}#marker`, kind: "track", name: "$hapsu_seed_marker" },
  ];

  const batchReq: RawRequest = {
    method: "POST",
    path: "/batch/",
    query: "",
    headers: { "content-type": "application/json" },
    body: utf8ToBytes(JSON.stringify({ api_key: fakeKey, sent_at: now.toISOString(), batch })),
  };

  return {
    generatorVersion: "v1",
    seed,
    day,
    markerEventId,
    expectedEventIds: batch.map((e) => e.uuid),
    calls,
    sender: pySender,
    liveRequests: [batchReq],
  };
}

export function buildSyntheticPostHogExportLines(options: {
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly now?: Date | undefined;
}): readonly string[] {
  const spec = createPurePostHogImportSpec();
  const expected = spec.computeExpectedSlice(options);
  const createdAt = (options.now ?? new Date(`${options.day}T12:00:00.000Z`)).toISOString();
  const lines: string[] = [];

  for (const req of expected.liveRequests) {
    const body = JSON.parse(bytesToUtf8(req.body ?? new Uint8Array(0))) as {
      sent_at?: string;
      batch: {
        uuid: string;
        event: string;
        distinct_id: string;
        timestamp: string;
        properties?: Record<string, unknown>;
      }[];
    };
    for (const ev of body.batch) {
      const storedProps = {
        ...(ev.properties ?? {}),
        // Server-added keys observed in H0 PostHog File Download Export (brief §6.9):
        $ip: "198.51.100.42",
        $sent_at: body.sent_at ?? createdAt,
        $plugins_succeeded: ["GeoIP"],
        $group_0: "synthetic-group-slot",
      };
      // Mirrors the exact 10-column export shape measured in H0 (`h0-report.md` row 7).
      lines.push(
        JSON.stringify({
          uuid: ev.uuid,
          event: ev.event,
          distinct_id: ev.distinct_id,
          timestamp: ev.timestamp,
          created_at: createdAt,
          properties: JSON.stringify(storedProps),
          elements_chain: "",
          person_id: deterministicUuidPure("person", options.seed, options.day, ev.distinct_id),
          person_properties: "{}",
          _inserted_at: createdAt,
        }),
      );
    }
  }
  return lines;
}

export function createPurePostHogImportSpec(): Omit<
  CheckableImportSpec,
  "readableDays" | "preflightCheckB" | "seed" | "exportDay"
> & {
  readableDays(now: Date): DayRange;
} {
  return {
    service: "posthog",
    protocol: "posthog",
    stagingPrefix: "import/staging/",
    currentGeneratorVersion: POSTHOG_IMPORT_GENERATOR_V2,
    defaultSeed: POSTHOG_DEFAULT_SEED_V2,
    supportedGeneratorVersions: ["v1", POSTHOG_IMPORT_GENERATOR_V2],
    liveParityWaivers: POSTHOG_IMPORT_PARITY_WAIVERS,

    cli: {
      run(range: DayRange): readonly string[] {
        return ["import", "posthog", "--from", range.from, "--to", range.to];
      },
      verify(): readonly string[] {
        return ["import", "posthog", "--verify"];
      },
      rerun(range: DayRange): readonly string[] {
        return ["import", "posthog", "--from", range.from, "--to", range.to, "--no-watermark"];
      },
    },

    async normalizeStored(record: unknown, ctx: StoredContext): Promise<ImportNormalizeResult> {
      const outcome = await normalizeStoredPostHogEvent(
        record as Parameters<typeof normalizeStoredPostHogEvent>[0],
        { projectId: ctx.projectId },
      );
      if (outcome.kind === "row") {
        return {
          events: [outcome.row],
          identityEdges: outcome.edge ? [outcome.edge] : [],
          rejected: [],
          discarded: {},
        };
      }
      if (outcome.kind === "discarded") {
        return {
          events: [],
          identityEdges: [],
          rejected: [],
          discarded: { [outcome.reason]: 1 },
        };
      }
      return {
        events: [],
        identityEdges: [],
        rejected: [{ index: 0, reason: outcome.reason }],
        discarded: {},
      };
    },

    checkTimes(row: ImportedRow): string | null {
      const MAX_PAST_MS = 30 * 24 * 60 * 60 * 1000;
      const MAX_FUTURE_MS = 5 * 60 * 1000;

      const receivedMs = Date.parse(row.received_at);
      if (Number.isNaN(receivedMs)) {
        return `received_at is not a valid ISO timestamp: "${row.received_at}"`;
      }
      const occurredMs = Date.parse(row.occurred_at);
      if (Number.isNaN(occurredMs)) {
        return `occurred_at is not a valid ISO timestamp: "${row.occurred_at}"`;
      }
      if (row.__ingest_ts !== undefined && row.__ingest_ts !== row.received_at) {
        return `imported PostHog row must have __ingest_ts === received_at (got "${row.__ingest_ts}" vs "${row.received_at}")`;
      }
      if (row.sent_at !== null && row.sent_at !== undefined) {
        return `imported PostHog row must have sent_at=null (got "${row.sent_at}")`;
      }

      const origMs =
        typeof row.original_at === "string" && row.original_at.length > 0
          ? Date.parse(row.original_at)
          : null;

      switch (row.time_basis) {
        case "client": {
          if (row.original_at !== row.occurred_at) {
            return `client time_basis requires original_at === occurred_at (got ${String(row.original_at)} vs ${row.occurred_at})`;
          }
          if (occurredMs < receivedMs - MAX_PAST_MS) {
            return `client time_basis violates received_at - 30d <= occurred_at (occurred_at=${row.occurred_at}, received_at=${row.received_at})`;
          }
          if (occurredMs > receivedMs + MAX_FUTURE_MS) {
            return `client time_basis violates occurred_at <= received_at + 5min (occurred_at=${row.occurred_at}, received_at=${row.received_at})`;
          }
          return null;
        }
        case "reset_past": {
          if (row.occurred_at !== row.received_at) {
            return `reset_past requires occurred_at === received_at (got ${row.occurred_at} vs ${row.received_at})`;
          }
          if (origMs === null || Number.isNaN(origMs) || origMs >= receivedMs - MAX_PAST_MS) {
            return `reset_past requires original_at < received_at - 30d (got ${String(row.original_at)})`;
          }
          return null;
        }
        case "reset_future": {
          if (row.occurred_at !== row.received_at) {
            return `reset_future requires occurred_at === received_at (got ${row.occurred_at} vs ${row.received_at})`;
          }
          if (origMs === null || Number.isNaN(origMs) || origMs <= receivedMs + MAX_FUTURE_MS) {
            return `reset_future requires original_at > received_at + 5min (got ${String(row.original_at)})`;
          }
          return null;
        }
        case "received": {
          if (row.occurred_at !== row.received_at) {
            return `received time_basis requires occurred_at === received_at (got ${row.occurred_at} vs ${row.received_at})`;
          }
          if (row.original_at !== null && row.original_at !== undefined) {
            return `received time_basis requires original_at=null (got ${String(row.original_at)})`;
          }
          return null;
        }
        default:
          return `imported PostHog row has disallowed time_basis="${row.time_basis}" (brief §6.9 allows client|reset_past|reset_future|received)`;
      }
    },

    computeExpectedSlice(args): ExpectedSeedSlice {
      if (args.generatorVersion === "v1") {
        return buildV1ExpectedSlicePure(args);
      }
      if (args.generatorVersion === POSTHOG_IMPORT_GENERATOR_V2) {
        return buildV2Slice(args);
      }
      throw new Error(`Unsupported PostHog seed generator version: "${args.generatorVersion}"`);
    },

    readableDays(): DayRange {
      return { from: "", to: "" };
    },
  };
}
