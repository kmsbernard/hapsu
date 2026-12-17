/**
 * The log line for a request no route matched (`msg: "ingest.not_found"`), so a sender pointed
 * at a wrong path leaves a trace in Workers Logs and `wrangler tail`. Versioned by `v`.
 *
 * It holds the method and a path template only: no header, body, query string or IP. A path
 * segment is logged as written only when it is a fixed literal of a registered route (`v1`,
 * `batch`, `projects`, `settings`, `webhooks`, ...). Every other segment, short, encoded or
 * unknown, is logged as `<N chars>`, because a misconfigured SDK can put a write key, a webhook
 * token or user data in the path. The slashes stay, so an extra prefix or a doubled `/v1`
 * stays visible. The template is capped at `MAX_PATH_CHARS` and the method at
 * `MAX_METHOD_CHARS`, so a flood of odd requests cannot make one line large.
 */
export interface NotFoundLogRecord {
  msg: "ingest.not_found";
  v: 1;
  method: string;
  path: string;
  /** True when the template was cut at `MAX_PATH_CHARS`. */
  path_truncated: boolean;
}

export const MAX_PATH_CHARS = 200;
export const MAX_METHOD_CHARS = 16;

const LITERAL_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** The fixed segments of route patterns such as "/v1/projects/:writeKey/settings". */
export function routeLiterals(patterns: Iterable<string>): ReadonlySet<string> {
  const literals = new Set<string>();
  for (const pattern of patterns) {
    for (const segment of pattern.split("/")) {
      if (LITERAL_SEGMENT.test(segment)) literals.add(segment);
    }
  }
  return literals;
}

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export function notFoundLogRecord(
  method: string,
  url: string,
  literals: ReadonlySet<string>,
): NotFoundLogRecord {
  // `pathname` holds neither the query string nor the fragment; it stays percent-encoded, so
  // an encoded segment never equals a literal.
  const template = new URL(url).pathname
    .split("/")
    .map((segment) =>
      segment === "" || literals.has(segment) ? segment : `<${String(segment.length)} chars>`,
    )
    .join("/");
  return {
    msg: "ingest.not_found",
    v: 1,
    method: cap(method, MAX_METHOD_CHARS),
    path: cap(template, MAX_PATH_CHARS),
    path_truncated: template.length > MAX_PATH_CHARS,
  };
}
