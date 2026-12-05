/**
 * Interactive user timeline inspector for `get_user_timeline`.
 *
 * - Client-side search, event_kind and platform filters run instantaneously in memory.
 * - Window changes (7d / 14d / 30d) and "Load older events" invoke `get_user_timeline` via the
 *   MCP Apps host bridge (`app.callServerTool`), inheriting ToolResultCache and EXPLAIN guards.
 */

import { useEffect, useMemo, useState } from "preact/hooks";
import {
  filterTimelineEvents,
  groupEventsByUtcDay,
  safeParseJsonValue,
  type TimelineEvent,
} from "../../../src/ui/transforms.ts";
import { JsonTree } from "../components/JsonTree.tsx";
import { type CacheSummary, MetaFooter, type QuerySummary } from "../components/MetaFooter.tsx";

export interface LinkedIdentity {
  readonly distinct_id: string;
  readonly role: string;
  readonly linked_at: string | null;
}

export interface TimelineViewPayload {
  readonly inputId: string;
  readonly projectId: string | null;
  readonly personIds: readonly string[];
  readonly linkedIdentities: readonly LinkedIdentity[];
  readonly linkedIdentitiesTotal: number;
  readonly days: number;
  readonly limit: number;
  readonly eventNames?: readonly string[] | undefined;
  readonly before: string | null;
  readonly nextBefore: string | null;
  readonly moreRows: boolean;
  readonly duplicatesRemoved: number;
  readonly events: readonly TimelineEvent[];
  readonly totalEvents: number;
  readonly uiTruncated: boolean;
  readonly query: QuerySummary | null;
  readonly priorQueries?: readonly QuerySummary[] | undefined;
  readonly cache?: CacheSummary | undefined;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
  readonly metaMissing: boolean;
}

export interface TimelineViewProps {
  readonly payload: TimelineViewPayload;
  readonly loading: boolean;
  readonly reloadError?: string | null | undefined;
  readonly onReload: (args: {
    readonly days: number;
    readonly before?: string | undefined;
  }) => void;
}

function formatUtcTime(ts: string | null): string {
  if (!ts) return "—";
  // Supports "YYYY-MM-DD HH:MM:SS..." or "YYYY-MM-DDTHH:MM:SS..."
  if (ts.length >= 19) return `${ts.slice(11, 19)}`;
  return ts;
}

export function TimelineView({ payload, loading, reloadError, onReload }: TimelineViewProps) {
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("all");
  const [platform, setPlatform] = useState("all");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const kinds = useMemo(() => {
    const set = new Set<string>();
    for (const ev of payload.events) {
      if (ev.event_kind) set.add(ev.event_kind);
    }
    return [...set].sort();
  }, [payload.events]);

  const platforms = useMemo(() => {
    const set = new Set<string>();
    for (const ev of payload.events) {
      if (ev.platform) set.add(ev.platform);
    }
    return [...set].sort();
  }, [payload.events]);

  useEffect(() => {
    if (kind !== "all" && !kinds.includes(kind)) setKind("all");
    if (platform !== "all" && !platforms.includes(platform)) setPlatform("all");
    setExpandedKey(null);
  }, [payload.events, kinds, platforms]);

  const filtered = useMemo(
    () => filterTimelineEvents(payload.events, { search, kind, platform }),
    [payload.events, search, kind, platform],
  );

  const grouped = useMemo(() => groupEventsByUtcDay(filtered), [filtered]);
  const primaryPerson = payload.personIds[0] ?? payload.inputId;

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">User Timeline · {primaryPerson}</h1>
          <p class="subtitle">
            {payload.projectId ? `Project: ${payload.projectId} · ` : ""}
            Last {payload.days}d (UTC) · {filtered.length}
            {filtered.length !== payload.events.length ? ` of ${payload.events.length}` : ""} events
            {payload.duplicatesRemoved > 0 ? ` (${payload.duplicatesRemoved} retries deduped)` : ""}
          </p>
        </div>
        <div class="toolbar">
          {([7, 14, 30] as const).map((d) => (
            <button
              key={d}
              type="button"
              disabled={loading}
              class={payload.days === d && !payload.before ? "btn btn-active" : "btn"}
              onClick={() => onReload({ days: d })}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>

      <div class="identity-strip">
        <span class="detail-k">Identities ({payload.linkedIdentitiesTotal}):</span>
        {payload.linkedIdentities.slice(0, 8).map((id, i) => (
          <span key={i} class="badge">
            <span>{id.role}</span>
            <span>·</span>
            <span>{id.distinct_id}</span>
          </span>
        ))}
        {payload.linkedIdentitiesTotal > 8 && (
          <span class="badge">+{payload.linkedIdentitiesTotal - 8} more</span>
        )}
      </div>

      {reloadError && <div class="banner banner-error">Reload failed: {reloadError}</div>}

      {payload.metaMissing && (
        <div class="banner banner-warn">
          Host omitted UI metadata; showing compact timeline rows without full properties JSON.
        </div>
      )}

      {payload.warnings.map((w, i) => (
        <div key={i} class="banner banner-warn">
          {w.message}
        </div>
      ))}

      <div class="toolbar">
        <input
          type="search"
          class="search-input"
          value={search}
          placeholder="Filter by event, screen, path, or property text…"
          onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
        />
        {(kinds.length > 1 || kind !== "all") && (
          <select
            class="btn"
            aria-label="Filter by event kind"
            value={kind}
            onChange={(e) => setKind((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="all">All kinds</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        )}
        {(platforms.length > 1 || platform !== "all") && (
          <select
            class="btn"
            aria-label="Filter by platform"
            value={platform}
            onChange={(e) => setPlatform((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="all">All platforms</option>
            {platforms.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        )}
      </div>

      {grouped.length === 0 ? (
        <div class="empty-state">
          {payload.events.length === 0
            ? `No events found for ${primaryPerson} in the last ${payload.days} days.`
            : "No events match the current filter."}
        </div>
      ) : (
        <div class="timeline-list">
          {grouped.map((group) => (
            <div key={group.day}>
              <div class="day-label">{group.day} (UTC)</div>
              <div style="display: flex; flex-direction: column; gap: 5px;">
                {group.events.map((ev, idx) => {
                  const key = `${ev.event_id ?? idx}-${ev.occurred_at ?? idx}`;
                  const isOpen = expandedKey === key;
                  const sub = ev.view_name ?? ev.page_path ?? ev.distinct_id ?? "";
                  const propsParsed = isOpen ? safeParseJsonValue(ev.properties) : null;
                  const ctxParsed = isOpen ? safeParseJsonValue(ev.context) : null;
                  return (
                    <div key={key} class="event-card">
                      <button
                        type="button"
                        class="event-row"
                        aria-expanded={isOpen}
                        onClick={() => setExpandedKey(isOpen ? null : key)}
                      >
                        <span class="event-time">{formatUtcTime(ev.occurred_at)}</span>
                        <span class="event-main">
                          <span class="event-name">{ev.event_name ?? "(unnamed)"}</span>
                          {sub && <span class="event-sub">{sub}</span>}
                        </span>
                        <span class="event-tags">
                          {ev.event_kind && <span class="badge">{ev.event_kind}</span>}
                          {ev.platform && <span class="badge">{ev.platform}</span>}
                        </span>
                      </button>
                      {isOpen && (
                        <div class="event-detail">
                          <div class="detail-grid">
                            <div class="detail-kv">
                              <span class="detail-k">occurred_at</span>
                              <span class="detail-v">{ev.occurred_at ?? "—"}</span>
                            </div>
                            <div class="detail-kv">
                              <span class="detail-k">event_id</span>
                              <span class="detail-v">{ev.event_id ?? "—"}</span>
                            </div>
                            <div class="detail-kv">
                              <span class="detail-k">distinct_id</span>
                              <span class="detail-v">{ev.distinct_id ?? "—"}</span>
                            </div>
                            {ev.session_id && (
                              <div class="detail-kv">
                                <span class="detail-k">session_id</span>
                                <span class="detail-v">{ev.session_id}</span>
                              </div>
                            )}
                            {ev.os_name && (
                              <div class="detail-kv">
                                <span class="detail-k">os</span>
                                <span class="detail-v">{ev.os_name}</span>
                              </div>
                            )}
                            {ev.app_version && (
                              <div class="detail-kv">
                                <span class="detail-k">app_version</span>
                                <span class="detail-v">{ev.app_version}</span>
                              </div>
                            )}
                          </div>
                          {ev.payload_truncated && (
                            <div class="banner banner-warn">
                              One or more JSON fields exceeded 32 KB and were shortened for display.
                            </div>
                          )}
                          {propsParsed && ev.properties !== null && ev.properties !== undefined && (
                            <JsonTree
                              title="properties"
                              value={propsParsed.parsed}
                              isJson={propsParsed.isJson}
                            />
                          )}
                          {ctxParsed && ev.context !== null && ev.context !== undefined && (
                            <JsonTree
                              title="context"
                              value={ctxParsed.parsed}
                              isJson={ctxParsed.isJson}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {payload.uiTruncated && (
        <div class="banner">
          Showing {payload.events.length} of {payload.totalEvents} events (capped to fit viewer
          budget).
        </div>
      )}

      {payload.moreRows && payload.nextBefore && (
        <div class="toolbar">
          <button
            type="button"
            class="btn"
            disabled={loading}
            onClick={() =>
              onReload({ days: payload.days, before: payload.nextBefore ?? undefined })
            }
          >
            {loading ? "Loading…" : `Load events before ${payload.nextBefore.slice(0, 19)} UTC`}
          </button>
        </div>
      )}

      <MetaFooter query={payload.query} priorQueries={payload.priorQueries} cache={payload.cache} />
    </div>
  );
}
