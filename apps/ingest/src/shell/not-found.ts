/**
 * The log line for a request no route matched (`msg: "ingest.not_found"`), so a sender pointed
 * at a wrong path leaves a trace in Workers Logs and `wrangler tail`. Versioned by `v`.
 *
 * It holds the method and a path template only: no header, body, query string or IP. Every
 * segment is logged as `<N chars>` (slashes kept), except that when the end of the path has the
 * shape of one registered route pattern, that pattern's fixed segments are shown in place:
 * `/<6 chars>/v1/batch` shows an extra prefix. A parameter slot is masked even when it spells
 * a route word, because a write key or webhook token can (custom keys are 8 to 128 characters
 * and may hold slashes). Anything after a webhook endpoint (`/webhooks/<provider>`) is masked
 * the same way. When the longest matching patterns tie, nothing is shown. The template
 * is capped at `MAX_PATH_CHARS` and the method at `MAX_METHOD_CHARS`, so a flood of odd
 * requests cannot make one line large.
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

/** A route pattern as segments; `null` is a parameter slot. */
export type RouteTemplate = readonly (string | null)[];

/** "/v1/projects/:writeKey/settings/" → ["v1", "projects", null, "settings"], deduplicated. */
export function routeTemplates(patterns: Iterable<string>): readonly RouteTemplate[] {
  const byKey = new Map<string, RouteTemplate>();
  for (const pattern of patterns) {
    const segments = pattern.split("/").filter((s) => s !== "");
    if (segments.length === 0) continue;
    const template = segments.map((s) => (s.startsWith(":") ? null : s));
    byKey.set(template.map((s) => s ?? ":").join("/"), template);
  }
  return [...byKey.values()];
}

function mask(segment: string): string {
  return segment === "" ? "" : `<${String(segment.length)} chars>`;
}

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export function notFoundLogRecord(
  method: string,
  url: string,
  templates: readonly RouteTemplate[],
): NotFoundLogRecord {
  // `pathname` holds neither the query string nor the fragment; it stays percent-encoded, so
  // an encoded segment never equals a literal. A trailing slash is matched as absent.
  const segments = new URL(url).pathname.split("/").slice(1);
  let end = segments.at(-1) === "" ? segments.length - 1 : segments.length;
  // Anything after a webhook endpoint (`/webhooks/<provider>`) is treated as a misplaced
  // token: it is never matched against a route, so it is masked even when it spells one.
  for (let i = 0; i < end; i++) {
    const hook = templates.find(
      (t) => t[0] === "webhooks" && t.every((lit, k) => lit !== null && segments[i + k] === lit),
    );
    if (hook && i + hook.length < end) {
      end = i + hook.length;
      break;
    }
  }
  const fits = (t: RouteTemplate): boolean =>
    t.length <= end &&
    t.every((lit, i) => {
      const segment = segments[end - t.length + i] ?? "";
      return lit === null ? segment !== "" : segment === lit;
    });
  const matches = templates.filter(fits).sort((a, b) => b.length - a.length);
  const best = matches[0] && matches[1]?.length !== matches[0].length ? matches[0] : undefined;
  const start = end - (best?.length ?? 0);
  const template = `/${segments
    .map((segment, i) => {
      const lit = best && i >= start && i < end ? best[i - start] : null;
      return lit ?? mask(segment);
    })
    .join("/")}`;
  return {
    msg: "ingest.not_found",
    v: 1,
    method: cap(method, MAX_METHOD_CHARS),
    path: cap(template, MAX_PATH_CHARS),
    path_truncated: template.length > MAX_PATH_CHARS,
  };
}
