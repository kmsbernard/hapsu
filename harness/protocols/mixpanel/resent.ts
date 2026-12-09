import { canonicalJson } from "@hapsu/core";

/** One decoded Mixpanel record observed in a captured HTTP request. */
export interface CapturedMixpanelRecord {
  /** Index or sequence number of the HTTP request that carried this record. */
  readonly requestIndex: number;
  /** Route path (e.g. `/track/`, `/engage`, `/groups/`). */
  readonly path: string;
  /** Decoded JSON record object. */
  readonly record: Readonly<Record<string, unknown>>;
}

/** How two captured Mixpanel records were correlated as attempts of the same record. */
export type MixpanelResentKeyKind = "insert_id" | "mp_event_id" | "canonical";

/** One detected resent record (2+ occurrences of the same logical Mixpanel record). */
export interface DetectedMixpanelResent {
  /** Normalized endpoint path (`/track`, `/engage`, or `/groups`). */
  readonly endpoint: string;
  readonly keyKind: MixpanelResentKeyKind;
  /** Stable correlation key used to pair attempts. */
  readonly key: string;
  /** HTTP request indices in capture order. */
  readonly requestIndices: readonly number[];
  /** True when every later attempt's decoded record is canonically identical to the first. */
  readonly unchanged: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Computes the Mixpanel resent-record correlation key (brief amendment 15 §(5), spec §6.2):
 *
 * 1. `properties.$insert_id` (Web & Python — empirically verified unchanged across `sendBeacon`
 *    orphan resends and batched `503` retries).
 * 2. `$mp_metadata.$mp_event_id` (RN iOS, Android, JS mode — empirically verified unchanged
 *    across RN JS overlapping-flush resends).
 * 3. Canonical JSON of the record as a fallback for `/engage` and `/groups` updates that carry
 *    neither ID.
 */
export function mixpanelRecordCorrelationKey(record: Readonly<Record<string, unknown>>): {
  readonly keyKind: MixpanelResentKeyKind;
  readonly key: string;
} {
  const props = asRecord(record.properties);
  if (props && typeof props.$insert_id === "string" && props.$insert_id.trim().length > 0) {
    return { keyKind: "insert_id", key: props.$insert_id };
  }
  const meta = asRecord(record.$mp_metadata);
  if (meta && typeof meta.$mp_event_id === "string" && meta.$mp_event_id.trim().length > 0) {
    return { keyKind: "mp_event_id", key: meta.$mp_event_id };
  }
  return { keyKind: "canonical", key: canonicalJson(record) };
}

/**
 * Detects resent Mixpanel records across a sequence of captured requests and checks whether
 * each resent record's decoded JSON was unchanged (ignoring HTTP transport differences such as
 * `Content-Type`, cache-buster `&_=`, or surrounding batch membership).
 */
export function detectMixpanelResentRecords(
  captured: readonly CapturedMixpanelRecord[],
): readonly DetectedMixpanelResent[] {
  const groups = new Map<
    string,
    {
      endpoint: string;
      keyKind: MixpanelResentKeyKind;
      key: string;
      firstCanonical: string;
      requestIndices: number[];
      unchanged: boolean;
    }
  >();

  for (const item of captured) {
    const endpoint = item.path.replace(/\/$/, "");
    const { keyKind, key } = mixpanelRecordCorrelationKey(item.record);
    const mapKey = `${endpoint}\u0000${keyKind}\u0000${key}`;
    const serialized = canonicalJson(item.record);
    const existing = groups.get(mapKey);
    if (!existing) {
      groups.set(mapKey, {
        endpoint,
        keyKind,
        key,
        firstCanonical: serialized,
        requestIndices: [item.requestIndex],
        unchanged: true,
      });
    } else {
      existing.requestIndices.push(item.requestIndex);
      if (serialized !== existing.firstCanonical) {
        existing.unchanged = false;
      }
    }
  }

  return [...groups.values()]
    .filter((g) => g.requestIndices.length > 1)
    .map(({ endpoint, keyKind, key, requestIndices, unchanged }) => ({
      endpoint,
      keyKind,
      key,
      requestIndices,
      unchanged,
    }));
}
