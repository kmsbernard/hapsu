/**
 * Standing Cloudflare Worker receiver for Segment H13 Check A (Ingest Level 3).
 *
 * Deployed once as `hapsu-seg-rx-<6chars>` (approved standing harness exception).
 * Receives forwarded Segment Webhooks (Actions) deliveries on `POST /ingest` verified with
 * Segment's HMAC-SHA1 `X-Signature` header, persists ONLY the minimal allowlisted Check A
 * fields for `hapsu_harness_run_id`-tagged synthetic probes in a strongly consistent SQLite
 * Durable Object with idle alarm-driven 24h TTL expiry and post-insert row-cap enforcement,
 * and serves read-back queries on `GET /events?run_id=<id>` protected by `RECEIVER_READ_TOKEN`.
 */
import {
  extractTaggedSegmentEvents,
  isValidRunId,
  MAX_RECEIVER_BODY_BYTES,
  type ProjectedSegmentEvent,
  projectSegmentEvent,
  RECEIVER_EVENT_TTL_MS,
  RECEIVER_MAX_STORED_ROWS,
  readBodyBounded,
  verifyBearerToken,
  verifySegmentSignature,
} from "./core.ts";

interface SqlCursorLike {
  toArray(): Record<string, unknown>[];
}

interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
}

interface DurableObjectStorageLike {
  readonly sql: SqlStorageLike;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number): Promise<void>;
}

interface DurableObjectStateLike {
  readonly storage: DurableObjectStorageLike;
}

interface DurableObjectStubLike {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface ReceiverEnv {
  readonly SEGMENT_INBOX: DurableObjectNamespaceLike;
  readonly SEGMENT_WEBHOOK_SECRET?: string | undefined;
  readonly RECEIVER_READ_TOKEN?: string | undefined;
}

interface StoredEventRow {
  readonly id: number;
  readonly run_id: string;
  readonly probe_id: string | null;
  readonly message_id: string | null;
  readonly received_at: number;
  readonly payload: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  probe_id TEXT,
  message_id TEXT,
  received_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_run_id ON webhook_events (run_id, id);
CREATE INDEX IF NOT EXISTS idx_webhook_events_received_at ON webhook_events (received_at);
`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export class SegmentReceiverInbox {
  private readonly storage: DurableObjectStorageLike;
  private readonly sql: SqlStorageLike;
  private initialized = false;

  constructor(state: DurableObjectStateLike) {
    this.storage = state.storage;
    this.sql = state.storage.sql;
  }

  private ensureSchema(): void {
    if (this.initialized) return;
    this.sql.exec(SCHEMA_SQL);
    this.initialized = true;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - RECEIVER_EVENT_TTL_MS;
    // Inclusive cutoff so an alarm firing at the exact scheduled millisecond (`oldest + TTL`)
    // deletes the row immediately instead of re-arming the same deadline.
    this.sql.exec("DELETE FROM webhook_events WHERE received_at <= ?", cutoff);
    this.sql.exec(
      `DELETE FROM webhook_events WHERE id NOT IN (
        SELECT id FROM webhook_events ORDER BY id DESC LIMIT ?
      )`,
      RECEIVER_MAX_STORED_ROWS,
    );
  }

  /**
   * Schedules a Durable Object alarm for the oldest remaining row's TTL expiry so idle storage
   * is purged automatically even when no further requests arrive.
   */
  private async scheduleNextAlarm(): Promise<void> {
    if (!this.storage.setAlarm) return;
    const rows = this.sql.exec("SELECT MIN(received_at) AS oldest FROM webhook_events").toArray();
    const oldest = rows[0]?.oldest;
    if (typeof oldest !== "number" || !Number.isFinite(oldest)) return;
    const nextExpiry = oldest + RECEIVER_EVENT_TTL_MS;
    const current = this.storage.getAlarm ? await this.storage.getAlarm() : null;
    if (current === null || nextExpiry < current) {
      await this.storage.setAlarm(nextExpiry);
    }
  }

  /** Durable Object alarm handler: enforces TTL expiry during idle periods. */
  async alarm(): Promise<void> {
    this.ensureSchema();
    this.prune(Date.now());
    await this.scheduleNextAlarm();
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    const nowMs = Date.now();

    if (request.method === "POST" && url.pathname === "/store") {
      const body = (await request.json()) as {
        readonly events?: readonly {
          readonly runId: string;
          readonly probeId: string | null;
          readonly messageId: string | null;
          readonly payload: ProjectedSegmentEvent;
        }[];
      };
      const items = Array.isArray(body.events) ? body.events : [];
      for (const item of items) {
        this.sql.exec(
          "INSERT INTO webhook_events (run_id, probe_id, message_id, received_at, payload) VALUES (?, ?, ?, ?, ?)",
          item.runId,
          item.probeId,
          item.messageId,
          nowMs,
          JSON.stringify(item.payload),
        );
      }
      // Enforce TTL and row cap AFTER insertion so total stored rows never exceed RECEIVER_MAX_STORED_ROWS.
      this.prune(nowMs);
      await this.scheduleNextAlarm();
      return jsonResponse({ ok: true, stored: items.length });
    }

    if (request.method === "GET" && url.pathname === "/list") {
      const runId = url.searchParams.get("run_id") ?? "";
      if (!isValidRunId(runId)) {
        return jsonResponse({ error: "invalid_run_id" }, 400);
      }
      this.prune(nowMs);
      const rows = this.sql
        .exec(
          "SELECT id, run_id, probe_id, message_id, received_at, payload FROM webhook_events WHERE run_id = ? ORDER BY id ASC",
          runId,
        )
        .toArray() as unknown as StoredEventRow[];

      const events = rows.map((row) => ({
        received_at: new Date(row.received_at).toISOString(),
        probe_id: row.probe_id,
        message_id: row.message_id,
        // Re-project on read-back so any pre-upgrade rows in SQLite cannot leak extra properties.
        payload: projectSegmentEvent(JSON.parse(row.payload) as unknown),
      }));
      return jsonResponse({ run_id: runId, count: events.length, events });
    }

    return jsonResponse({ error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: ReceiverEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "method_not_allowed" }, 405);
      }
      return jsonResponse({ ok: true, service: "hapsu-segment-receiver" });
    }

    if (url.pathname === "/ingest" || url.pathname === "/") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed" }, 405);
      }
      if (!env.SEGMENT_WEBHOOK_SECRET) {
        return jsonResponse({ error: "webhook_secret_not_configured" }, 503);
      }

      const bodyResult = await readBodyBounded(request, MAX_RECEIVER_BODY_BYTES);
      if (!bodyResult.ok) {
        return jsonResponse({ error: "payload_too_large" }, 413);
      }
      const rawBytes = bodyResult.bytes;

      const validSig = await verifySegmentSignature(
        env.SEGMENT_WEBHOOK_SECRET,
        request.headers.get("x-signature"),
        rawBytes,
      );
      if (!validSig) {
        return jsonResponse({ error: "invalid_signature" }, 401);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }

      const { tagged, ignored } = extractTaggedSegmentEvents(parsed);
      if (tagged.length === 0) {
        return jsonResponse({ ok: true, stored: 0, ignored });
      }

      const stub = env.SEGMENT_INBOX.get(env.SEGMENT_INBOX.idFromName("default"));
      const doRes = await stub.fetch("https://inbox.internal/store", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: tagged }),
      });
      if (!doRes.ok) {
        return jsonResponse({ error: "storage_error" }, 500);
      }
      return jsonResponse({ ok: true, stored: tagged.length, ignored });
    }

    if (url.pathname === "/events") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "method_not_allowed" }, 405);
      }
      if (!env.RECEIVER_READ_TOKEN) {
        return jsonResponse({ error: "read_token_not_configured" }, 503);
      }
      if (!verifyBearerToken(env.RECEIVER_READ_TOKEN, request.headers.get("authorization"))) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const runId = url.searchParams.get("run_id") ?? "";
      if (!isValidRunId(runId)) {
        return jsonResponse({ error: "invalid_run_id" }, 400);
      }
      const stub = env.SEGMENT_INBOX.get(env.SEGMENT_INBOX.idFromName("default"));
      return stub.fetch(`https://inbox.internal/list?run_id=${encodeURIComponent(runId)}`, {
        method: "GET",
      });
    }

    return jsonResponse({ error: "not_found" }, 404);
  },
};
