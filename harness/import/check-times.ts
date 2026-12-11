// Clock invariants every stored-event import must keep (brief §6.9), shared by every ImportSpec.
// Contains ZERO hardcoded protocol, vendor, or SDK names: `service` only labels the messages.
import type { ImportedRow } from "../core/index.ts";

/**
 * Checks one imported row against the brief §6.9 time rules: `__ingest_ts = received_at`,
 * `sent_at = null`, and the `time_basis` relations between `occurred_at`, `original_at` and
 * `received_at`. Returns the first violation, or null.
 */
export function checkStoredImportTimes(row: ImportedRow, service: string): string | null {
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
    return `imported ${service} row must have __ingest_ts === received_at (got "${row.__ingest_ts}" vs "${row.received_at}")`;
  }
  if (row.sent_at !== null && row.sent_at !== undefined) {
    return `imported ${service} row must have sent_at=null (got "${row.sent_at}")`;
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
      return `imported ${service} row has disallowed time_basis="${row.time_basis}" (brief §6.9 allows client|reset_past|reset_future|received)`;
  }
}
