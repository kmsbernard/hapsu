/**
 * Quiet provenance footer showing Basin SQL scan metrics, live loading status, and secondary
 * Data / SQL toggles.
 */

import { useState } from "preact/hooks";
import { estimateScanCostUsd, formatBytes, formatElapsed } from "../../../src/ui/transforms.ts";

export interface QuerySummary {
  readonly sql: string;
  readonly elapsed_ms: number;
  readonly bytes_scanned: number | null;
  readonly files_scanned: number | null;
}

export interface CacheSummary {
  readonly status: "hit" | "miss" | "unavailable";
  readonly age_seconds?: number;
  readonly ttl_seconds?: number;
}

export interface MetaFooterProps {
  readonly query: QuerySummary | null;
  readonly priorQueries?: readonly QuerySummary[] | undefined;
  readonly cache?: CacheSummary | undefined;
  /** Quiet informational note shown after the scan metrics (e.g. an automatic LIMIT). */
  readonly note?: string | null | undefined;
  readonly unverifiedSql?: string | undefined;
  readonly loadingLabel?: string | null | undefined;
  readonly dataToggle?:
    | {
        readonly active: boolean;
        readonly label?: string | undefined;
        readonly onToggle: () => void;
      }
    | undefined;
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.floor(seconds / 60)}m ago`;
}

export function MetaFooter({
  query,
  priorQueries,
  cache,
  note,
  unverifiedSql,
  loadingLabel,
  dataToggle,
}: MetaFooterProps) {
  const [showSql, setShowSql] = useState(false);

  const allQueries: QuerySummary[] = [...(priorQueries ?? []), ...(query ? [query] : [])];

  const totalBytes = allQueries.reduce<number | null>((acc, q) => {
    if (q.bytes_scanned === null) return acc;
    return (acc ?? 0) + q.bytes_scanned;
  }, null);
  const totalElapsed = allQueries.reduce((acc, q) => acc + q.elapsed_ms, 0);
  const cost = estimateScanCostUsd(totalBytes);
  const hasSql = allQueries.length > 0 || Boolean(unverifiedSql);

  return (
    <div class="meta-footer">
      <div class="meta-row">
        <div>
          {loadingLabel ? (
            <span>{loadingLabel}</span>
          ) : allQueries.length > 0 ? (
            <span>
              Basin SQL · {formatBytes(totalBytes)}
              {cost ? ` · ${cost}` : ""} · {formatElapsed(totalElapsed)}
              {allQueries.length > 1 ? ` · ${allQueries.length} queries` : ""}
            </span>
          ) : (
            <span>No SQL executed</span>
          )}
          {!loadingLabel && cache?.status === "hit" && cache.age_seconds !== undefined && (
            <span> · cached {formatAge(cache.age_seconds)}</span>
          )}
          {!loadingLabel && note && <span> · {note}</span>}
        </div>
        <div class="meta-actions">
          {dataToggle && (
            <button
              type="button"
              class={dataToggle.active ? "link-btn link-btn-active" : "link-btn"}
              onClick={dataToggle.onToggle}
            >
              {dataToggle.label ?? "Data"}
            </button>
          )}
          {hasSql && (
            <button
              type="button"
              class={showSql ? "link-btn link-btn-active" : "link-btn"}
              onClick={() => setShowSql((v) => !v)}
            >
              SQL
            </button>
          )}
        </div>
      </div>
      {showSql && (
        <div>
          {allQueries.map((q, idx) => (
            <div key={idx} style="margin-bottom: 6px;">
              {allQueries.length > 1 && (
                <div class="tl-day" style="position: static; border-bottom: 0;">
                  Query {idx + 1} ({formatBytes(q.bytes_scanned)} · {formatElapsed(q.elapsed_ms)})
                </div>
              )}
              <pre class="sql-box">{q.sql}</pre>
            </div>
          ))}
          {unverifiedSql && (
            <div>
              <div class="tl-day" style="position: static; border-bottom: 0;">
                Reference SQL (assistant-provided, not executed)
              </div>
              <pre class="sql-box">{unverifiedSql}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
