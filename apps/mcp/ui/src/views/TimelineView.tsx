/**
 * Compact, high-signal user timeline inspector for `get_user_timeline`.
 *
 * - Single-line 29px hairline rows with sticky UTC day headers and a bottom scroll fade.
 * - Inline context shows only `view_name` / `page_path` (never repeating `distinct_id` on every row).
 * - Shows `anonymous` badge only on pre-login anonymous events, `kind` badge only on non-`track`
 *   events, and `platform` badge only when events span multiple platforms.
 * - "Load older events" appends older rows below the current list rather than replacing it.
 */

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  filterTimelineEvents,
  formatCursorShort,
  formatShortDayHeading,
  groupEventsByUtcDay,
  safeParseJsonValue,
  type TimelineEvent,
  truncateMiddle,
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
  readonly loadingLabel?: string | null | undefined;
  readonly reloadError?: string | null | undefined;
  readonly onReload: (args: {
    readonly days: number;
    readonly before?: string | undefined;
  }) => void;
}

function formatUtcTime(ts: string | null): string {
  if (!ts) return "—";
  if (ts.length >= 19) return ts.slice(11, 19);
  return ts;
}

export function TimelineView({
  payload,
  loading,
  loadingLabel,
  reloadError,
  onReload,
}: TimelineViewProps) {
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("all");
  const [platform, setPlatform] = useState("all");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [showAllIds, setShowAllIds] = useState(false);
  const [atBottom, setAtBottom] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);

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
  }, [payload.events, kinds, platforms]);

  const anonIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const id of payload.linkedIdentities) {
      if (id.role === "anonymous") set.add(id.distinct_id);
    }
    return set;
  }, [payload.linkedIdentities]);

  const filtered = useMemo(
    () => filterTimelineEvents(payload.events, { search, kind, platform }),
    [payload.events, search, kind, platform],
  );

  const grouped = useMemo(() => groupEventsByUtcDay(filtered), [filtered]);
  const primaryPerson = payload.personIds[0] ?? payload.inputId;
  const secondaryIds = useMemo(
    () => payload.linkedIdentities.filter((id) => id.distinct_id !== primaryPerson),
    [payload.linkedIdentities, primaryPerson],
  );
  const singlePlatform = platforms.length === 1 ? platforms[0] : null;
  const multiPlatform = platforms.length > 1;

  const rangeOptions = useMemo(() => {
    const base = [7, 14, 30];
    if (!base.includes(payload.days)) base.push(payload.days);
    return base.sort((a, b) => a - b);
  }, [payload.days]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    setAtBottom(el.scrollTop + el.clientHeight >= el.scrollHeight - 6);
  };

  useEffect(() => {
    handleScroll();
  }, [grouped.length, filtered.length]);

  const scopeParts = [
    payload.projectId,
    `last ${payload.days}d (UTC)`,
    `${filtered.length}${filtered.length !== payload.events.length ? ` of ${payload.events.length}` : ""} events`,
    singlePlatform,
    payload.duplicatesRemoved > 0 ? `${payload.duplicatesRemoved} deduped` : null,
  ].filter(Boolean);

  return (
    <div class="shell">
      <div class="header">
        <div>
          <h1 class="title">{primaryPerson}</h1>
          <p class="subtitle">
            {scopeParts.join(" · ")}
            {secondaryIds.length === 1 && secondaryIds[0] && (
              <span title={`${secondaryIds[0].role}: ${secondaryIds[0].distinct_id}`}>
                {" "}
                · also seen as {secondaryIds[0].role}{" "}
                {truncateMiddle(secondaryIds[0].distinct_id, 18)}
              </span>
            )}
            {secondaryIds.length > 1 && (
              <>
                {" · "}
                <button type="button" class="link-btn" onClick={() => setShowAllIds((v) => !v)}>
                  +{payload.linkedIdentitiesTotal - 1} identities
                </button>
              </>
            )}
          </p>
          {showAllIds && secondaryIds.length > 1 && (
            <div class="identity-expanded">
              {payload.linkedIdentities.slice(0, 12).map((id, i) => (
                <span key={i} class="badge" title={id.distinct_id}>
                  {id.role} · {truncateMiddle(id.distinct_id, 20)}
                </span>
              ))}
              {payload.linkedIdentitiesTotal > 12 && (
                <span class="badge">+{payload.linkedIdentitiesTotal - 12} more</span>
              )}
            </div>
          )}
        </div>
        <fieldset class="seg-group" aria-label="Time range">
          {rangeOptions.map((d) => (
            <button
              key={d}
              type="button"
              disabled={loading}
              class={payload.days === d ? "seg-btn seg-btn-active" : "seg-btn"}
              onClick={() => onReload({ days: d })}
            >
              {d}d
            </button>
          ))}
        </fieldset>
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
          placeholder="Filter events, screens, paths, or property text…"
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

      <div class={loading ? "is-loading" : undefined}>
        {grouped.length === 0 ? (
          <div class="empty-state">
            {payload.events.length === 0
              ? `No events for ${primaryPerson} in the last ${payload.days}d.`
              : "No events match the current filter."}
          </div>
        ) : (
          <div class="tl-shell">
            <div class="tl-list" ref={listRef} onScroll={handleScroll}>
              {grouped.map((group) => (
                <div key={group.day}>
                  <div class="tl-day">{formatShortDayHeading(group.day)}</div>
                  {group.events.map((ev, idx) => {
                    const key = `${ev.event_id ?? idx}-${ev.occurred_at ?? idx}`;
                    const isOpen = expandedKey === key;
                    const inlineCtx = ev.view_name ?? ev.page_path ?? null;
                    const isAnon = Boolean(ev.distinct_id && anonIdSet.has(ev.distinct_id));
                    const showKind = Boolean(ev.event_kind && ev.event_kind !== "track");
                    const propsParsed = isOpen ? safeParseJsonValue(ev.properties) : null;
                    const ctxParsed = isOpen ? safeParseJsonValue(ev.context) : null;
                    return (
                      <div key={key}>
                        <button
                          type="button"
                          class="tl-row"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedKey(isOpen ? null : key)}
                        >
                          <span class="tl-time">{formatUtcTime(ev.occurred_at)}</span>
                          <span class="tl-main">
                            <span class="tl-name">{ev.event_name ?? "(unnamed)"}</span>
                            {inlineCtx && <span class="tl-context">{inlineCtx}</span>}
                          </span>
                          <span class="tl-tags">
                            {isAnon && <span class="badge badge-anon">anonymous</span>}
                            {showKind && <span class="badge">{ev.event_kind}</span>}
                            {multiPlatform && ev.platform && (
                              <span class="badge">{ev.platform}</span>
                            )}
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
                                One or more JSON fields exceeded 32 KB and were shortened for
                                display.
                              </div>
                            )}
                            {propsParsed &&
                              ev.properties !== null &&
                              ev.properties !== undefined && (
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
              ))}
            </div>
            {!atBottom && filtered.length > 10 && <div class="tl-fade" aria-hidden="true" />}
          </div>
        )}
      </div>

      {payload.moreRows && payload.nextBefore && (
        <div>
          <button
            type="button"
            class="btn"
            disabled={loading}
            onClick={() =>
              onReload({ days: payload.days, before: payload.nextBefore ?? undefined })
            }
          >
            {loading
              ? "Loading older events…"
              : `Load older events (before ${formatCursorShort(payload.nextBefore)})`}
          </button>
        </div>
      )}

      <MetaFooter
        query={payload.query}
        priorQueries={payload.priorQueries}
        cache={payload.cache}
        loadingLabel={loading ? loadingLabel : null}
      />
    </div>
  );
}
