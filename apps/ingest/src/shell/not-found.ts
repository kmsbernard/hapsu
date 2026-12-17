/**
 * The log line for a request no route matched (`msg: "ingest.not_found"`), so a sender pointed
 * at a wrong path leaves a trace in Workers Logs and `wrangler tail`. Versioned by `v`.
 *
 * It holds the method and the path only: no header, no body, no query string, no IP. A path
 * segment longer than `MAX_SEGMENT_CHARS` is replaced by its length, because a misconfigured
 * SDK can put a write key or project token in the path (Segment, Mixpanel and PostHog keys are
 * 32 characters or more; no Hapsu route segment is longer than 16). The logged path is capped
 * at `MAX_PATH_CHARS` and the method at `MAX_METHOD_CHARS`, so a flood of odd requests cannot
 * make one line large.
 */
export interface NotFoundLogRecord {
  msg: "ingest.not_found";
  v: 1;
  method: string;
  path: string;
  /** True when the path was cut at `MAX_PATH_CHARS`. */
  path_truncated: boolean;
}

export const MAX_PATH_CHARS = 200;
export const MAX_SEGMENT_CHARS = 20;
export const MAX_METHOD_CHARS = 16;

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export function notFoundLogRecord(method: string, url: string): NotFoundLogRecord {
  // `pathname` holds neither the query string nor the fragment.
  const redacted = new URL(url).pathname
    .split("/")
    .map((segment) =>
      segment.length > MAX_SEGMENT_CHARS ? `<${String(segment.length)} chars>` : segment,
    )
    .join("/");
  return {
    msg: "ingest.not_found",
    v: 1,
    method: cap(method, MAX_METHOD_CHARS),
    path: cap(redacted, MAX_PATH_CHARS),
    path_truncated: redacted.length > MAX_PATH_CHARS,
  };
}
