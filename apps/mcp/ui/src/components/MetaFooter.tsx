/**
 * Shared footer showing Basin SQL scan metrics, cache freshness, and an expandable SQL drawer.
 */

import { useState } from "preact/hooks";
import { estimateScanCostUsd, formatBytes } from "../../../src/ui/transforms.ts";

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
  readonly unverifiedSql?: string | undefined;
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.floor(seconds / 60)}m ago`;
}

export function MetaFooter({ query, priorQueries, cache, unverifiedSql }: MetaFooterProps) {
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
          {allQueries.length > 0 ? (
            <span>
              Basin SQL · {formatBytes(totalBytes)}
              {cost ? ` (${cost})` : ""} · {totalElapsed} ms
              {allQueries.length > 1 ? ` (${allQueries.length} queries)` : ""}
            </span>
          ) : (
            <span>No SQL executed</span>
          )}
          {cache?.status === "hit" && cache.age_seconds !== undefined && (
            <span> · cached {formatAge(cache.age_seconds)}</span>
          )}
        </div>
        {hasSql && (
          <button type="button" class="btn" onClick={() => setShowSql((v) => !v)}>
            {showSql ? "Hide SQL" : "Show SQL"}
          </button>
        )}
      </div>
      {showSql && (
        <div>
          {allQueries.map((q, idx) => (
            <div key={idx} style="margin-bottom: 6px;">
              {allQueries.length > 1 && (
                <div class="day-label">
                  Query {idx + 1} ({formatBytes(q.bytes_scanned)} · {q.elapsed_ms} ms)
                </div>
              )}
              <pre class="sql-box">{q.sql}</pre>
            </div>
          ))}
          {unverifiedSql && (
            <div>
              <div class="day-label">Reference SQL (assistant-provided, not executed)</div>
              <pre class="sql-box">{unverifiedSql}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
