/**
 * get_user_timeline: automated two-step timeline (resolve_identity → events) for one person,
 * returning newest events first with composite `(occurred_at, event_id)` cursor pagination,
 * Worker-side `(project_id, event_id)` deduplication, and full JSON properties/context in
 * `_meta.hapsu_ui` for the interactive timeline inspector.
 */

import { isSharedDistinctId } from "@hapsu/core";
import { z } from "zod";
import {
  EVENTS_TABLE,
  effectiveProject,
  INGEST_LOOKAHEAD_MS,
  INGEST_LOOKBACK_MS,
  INGEST_TS,
  noRowsForProjectWarning,
  personRowsSql,
  projectFilter,
  projectIdField,
} from "./common.ts";
import { parseEngineTimestamp } from "./get-status.ts";
import { MAX_LINKED_IDS, MAX_TIMELINE_IDS, resolveIdentitySql } from "./resolve-identity.ts";
import { columnNames, executedQuery, failure, runToolQuery, success } from "./respond.ts";
import {
  DAY_MS,
  isSqlSafe,
  qualifiedTable,
  sqlInteger,
  sqlString,
  sqlTimestamp,
  sqlTimestampMicros,
  sqlValue,
} from "./sql-text.ts";
import { defineTool, type Issue, type ToolContext } from "./types.ts";
import { capUiString, fitUiArray, UI_META_VERSION } from "./ui-meta.ts";

export const MAX_TIMELINE_DAYS = 30;
export const DEFAULT_TIMELINE_DAYS = 7;
export const MAX_TIMELINE_LIMIT = 500;
export const DEFAULT_TIMELINE_LIMIT = 200;
/** Extra rows requested beyond `limit` to absorb at-least-once duplicates and detect `moreRows`. */
const DEDUP_HEADROOM = 25;
/** Max linked identity badges sent in ui_meta so identity lists never crowd out events. */
const MAX_UI_LINKED_IDENTITIES = 20;

const STRICT_ISO_WITH_ZONE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

export const getUserTimelineInput = z.strictObject({
  id: sqlValue(256).describe(
    "Any ID for the person: account ID (user_id), anonymous ID (anonymous_id), or distinct_id.",
  ),
  project_id: projectIdField,
  days: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMELINE_DAYS)
    .default(DEFAULT_TIMELINE_DAYS)
    .describe(
      `Lookback window in days (1–${MAX_TIMELINE_DAYS}, default ${DEFAULT_TIMELINE_DAYS}).`,
    ),
  before: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Optional pagination cursor from data.next_before (ISO-8601 UTC timestamp with Z/offset, optionally `<iso>|<event_id>` for tie-free paging).",
    ),
  event_names: z
    .array(sqlValue(200))
    .min(1)
    .max(20)
    .optional()
    .describe("Optional allowlist of up to 20 event_name values."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMELINE_LIMIT)
    .default(DEFAULT_TIMELINE_LIMIT)
    .describe(
      `Maximum deduplicated events returned (1–${MAX_TIMELINE_LIMIT}, default ${DEFAULT_TIMELINE_LIMIT}).`,
    ),
  include_properties: z
    .boolean()
    .default(false)
    .describe(
      "Include properties and context JSON in the text TSV response (default false to save tokens; the UI inspector always receives them).",
    ),
});

export type GetUserTimelineInput = z.output<typeof getUserTimelineInput>;

export interface ParsedCursor {
  /** Millisecond part of the cursor; `subMillisMicros` holds the rest. */
  readonly occurredAt: Date;
  /** Microseconds below the millisecond (0-999). 0 for second- and millisecond-precision input. */
  readonly subMillisMicros: number;
  readonly eventId?: string | undefined;
}

/** Fractional digits 4-6 of a timestamp string, which a JS Date cannot hold (`.123789` -> 789). */
function subMillisMicrosOf(timestamp: string): number {
  const digits = /\.\d{3}(\d{1,3})/.exec(timestamp)?.[1];
  return digits === undefined ? 0 : Number(digits.padEnd(3, "0"));
}

/**
 * Parses either an explicit-zone ISO-8601 timestamp (`2026-12-01T12:00:00Z`, with up to six
 * fractional digits) or a composite tie-breaking cursor (`2026-12-01T12:00:00.123456Z|ev-42`).
 * `events.occurred_at` has microsecond precision, so all six digits are kept. Rejects zone-less
 * timestamps so local Node runs (`hapsu tool call`) and Cloudflare Workers never disagree on
 * timezone.
 */
export function parseCursor(
  raw: string | undefined,
):
  | { readonly ok: true; readonly cursor: ParsedCursor | undefined }
  | { readonly ok: false; readonly message: string } {
  if (raw === undefined) return { ok: true, cursor: undefined };
  const sep = raw.indexOf("|");
  const tsPart = sep === -1 ? raw : raw.slice(0, sep);
  const idPart = sep === -1 ? undefined : raw.slice(sep + 1);

  if (!STRICT_ISO_WITH_ZONE.test(tsPart)) {
    return {
      ok: false,
      message: `before must be an ISO-8601 timestamp with explicit timezone (e.g. 2026-12-01T00:00:00Z) or a cursor from data.next_before (got "${raw}").`,
    };
  }
  const ms = Date.parse(tsPart);
  if (Number.isNaN(ms)) {
    return { ok: false, message: `before contains an invalid date ("${tsPart}").` };
  }
  if (idPart !== undefined) {
    if (idPart.length === 0 || idPart.length > 160 || !isSqlSafe(idPart)) {
      return { ok: false, message: "before cursor contains an invalid event_id tiebreaker." };
    }
  }
  return {
    ok: true,
    cursor: {
      occurredAt: new Date(ms),
      subMillisMicros: subMillisMicrosOf(tsPart),
      eventId: idPart,
    },
  };
}

export function formatCompositeCursor(occurredAt: unknown, eventId: unknown): string | null {
  const parsed = parseEngineTimestamp(occurredAt);
  if (!parsed) return null;
  // Basin returns microsecond epochs when numeric (see parseEngineTimestamp).
  const subMillisMicros =
    typeof occurredAt === "number"
      ? occurredAt > 1e14
        ? Math.floor(occurredAt) % 1000
        : 0
      : subMillisMicrosOf(String(occurredAt));
  const iso = parsed.toISOString().replace("Z", `${String(subMillisMicros).padStart(3, "0")}Z`);
  if (
    typeof eventId === "string" &&
    eventId.length > 0 &&
    eventId.length <= 160 &&
    isSqlSafe(eventId)
  ) {
    return `${iso}|${eventId}`;
  }
  return iso;
}

export interface TimelineEventsSqlOptions {
  readonly distinctIds: readonly string[];
  readonly project: string | undefined;
  readonly days: number;
  readonly cursor: ParsedCursor | undefined;
  readonly eventNames: readonly string[] | undefined;
  readonly fetchLimit: number;
}

/**
 * Builds the Step-2 events query for `get_user_timeline`, ordered newest-first with an `event_id`
 * tiebreak and bounded by the brief 6.3 `__ingest_ts` partition-pruning invariant.
 */
export function userTimelineEventsSql(ctx: ToolContext, opts: TimelineEventsSqlOptions): string {
  const now = ctx.now();
  const anchor = opts.cursor?.occurredAt ?? now;
  const fromMs = now.getTime() - opts.days * DAY_MS;
  const occurredFrom = new Date(fromMs);
  const ingestFrom = new Date(fromMs - INGEST_LOOKBACK_MS);

  const cursorPredicates: string[] = [];
  if (opts.cursor) {
    const tsSql = sqlTimestampMicros(opts.cursor.occurredAt, opts.cursor.subMillisMicros);
    if (opts.cursor.eventId !== undefined) {
      cursorPredicates.push(
        `(occurred_at < ${tsSql} OR (occurred_at = ${tsSql} AND event_id < ${sqlString(opts.cursor.eventId)}))`,
      );
    } else {
      cursorPredicates.push(`occurred_at < ${tsSql}`);
    }
  }

  const where: string[] = [
    `${INGEST_TS} >= ${sqlTimestamp(ingestFrom)}`,
    ...(opts.cursor
      ? [`${INGEST_TS} < ${sqlTimestamp(new Date(anchor.getTime() + INGEST_LOOKAHEAD_MS))}`]
      : []),
    `occurred_at >= ${sqlTimestamp(occurredFrom)}`,
    ...cursorPredicates,
  ];

  const eventFilter =
    opts.eventNames && opts.eventNames.length > 0
      ? `\n  AND event_name IN (${opts.eventNames.map(sqlString).join(", ")})`
      : "";

  return `SELECT project_id, event_id, occurred_at, event_kind, event_name, view_name, page_path,
       platform, os_name, app_version, distinct_id, session_id, properties, context
FROM ${qualifiedTable(ctx.namespace, EVENTS_TABLE)}
WHERE ${where.join("\n  AND ")}${projectFilter(opts.project)}
  AND distinct_id IN (${opts.distinctIds.map(sqlString).join(", ")})
  AND ${personRowsSql()}${eventFilter}
ORDER BY occurred_at DESC, event_id DESC
LIMIT ${sqlInteger(opts.fetchLimit)}`;
}

const COMPACT_COLUMNS = [
  "occurred_at",
  "event_kind",
  "event_name",
  "view_name",
  "page_path",
  "platform",
  "distinct_id",
  "session_id",
  "event_id",
] as const;

const FULL_COLUMNS = [...COMPACT_COLUMNS, "properties", "context"] as const;

export const getUserTimelineTool = defineTool({
  name: "get_user_timeline",
  description:
    "Fetches one person's chronological event timeline (newest first) in one call: resolves every linked " +
    "distinct_id through identity_edges, queries person rows (distinct_id_kind IN ('user', 'anonymous', 'unknown')) over the last N days (default 7, max 30), and " +
    "deduplicates at-least-once retries by (project_id, event_id). Text output defaults to compact TSV " +
    "without properties/context (set include_properties: true to include them); MCP Apps hosts render an " +
    "interactive timeline with a full JSON property inspector. Pass data.next_before to `before` to page " +
    "without dropping same-millisecond ties. A distinct_id shared by many visitors (distinct_id_kind = 'shared', " +
    "such as $posthog_cookieless) has no per-person timeline and is refused with code shared_id.",
  input: getUserTimelineInput,
  cacheTtlSeconds: 300,
  ui: { view: "timeline", visibility: ["model", "app"] },
  async handler(input, ctx) {
    const parsedCursor = parseCursor(input.before);
    if (!parsedCursor.ok) {
      return failure(
        "get_user_timeline",
        "invalid_input",
        parsedCursor.message,
        "Pass an ISO-8601 UTC timestamp with Z/offset (e.g. 2026-12-01T00:00:00Z) or copy data.next_before.",
        { issues: [{ code: "invalid_cursor", message: parsedCursor.message }] },
      );
    }

    // A shared ID is many visitors, not one person (#252): there is no timeline to list.
    if (isSharedDistinctId(input.id)) {
      const message = `${JSON.stringify(input.id)} is a distinct_id shared by many visitors (distinct_id_kind = 'shared'), not one person.`;
      return failure(
        "get_user_timeline",
        "invalid_input",
        `${message} It has no per-person timeline.`,
        "Count or list these events with run_sql or metric_timeseries (metric events) instead; unique users are not available for them.",
        { issues: [{ code: "shared_id", message }] },
      );
    }

    // Step 1: resolve linked IDs directly via resolveIdentitySql.
    const idRun = await runToolQuery(
      "get_user_timeline",
      ctx,
      resolveIdentitySql(ctx, { id: input.id, project_id: input.project_id }),
    );
    if (!idRun.ok) return idRun.failure;

    const idResult = idRun.result;
    const idCols = columnNames(idResult);
    const idRows =
      idResult.rows.length > MAX_LINKED_IDS
        ? idResult.rows.slice(0, MAX_LINKED_IDS)
        : idResult.rows;

    const idAt = idCols.indexOf("distinct_id");
    const personAt = idCols.indexOf("person_id");
    const projectAt = idCols.indexOf("project_id");
    const roleAt = idCols.indexOf("role");
    const linkedAt = idCols.indexOf("linked_at");

    const projects = [...new Set(idRows.map((r) => String(r[projectAt])))];
    const requestedProject = effectiveProject(input, ctx);

    if (projects.length > 1 && requestedProject === undefined) {
      return failure(
        "get_user_timeline",
        "invalid_input",
        `ID "${input.id}" is linked in ${projects.length} projects (${projects.join(", ")}).`,
        "Pass project_id so events from different projects are not merged into one timeline.",
        {
          issues: [
            { code: "ambiguous_project", message: `Matches projects: ${projects.join(", ")}.` },
          ],
          details: { projects },
          query: { sql: idResult.sql, stage: "query" },
        },
      );
    }

    const personIds = [...new Set(idRows.map((r) => String(r[personAt])))];
    const rawDistinctIds = [...new Set(idRows.map((r) => String(r[idAt])))];
    if (rawDistinctIds.length === 0) rawDistinctIds.push(input.id);

    const warnings: Issue[] = [...idResult.warnings];
    const notes: string[] = [];

    const safeIds = rawDistinctIds.filter(isSqlSafe);
    if (safeIds.length < rawDistinctIds.length) {
      warnings.push({
        code: "skipped_unsafe_ids",
        message: `Skipped ${rawDistinctIds.length - safeIds.length} linked ID(s) containing characters unsafe for SQL literals.`,
      });
    }
    if (safeIds.length === 0) {
      return failure(
        "get_user_timeline",
        "invalid_input",
        "None of the resolved distinct_ids can be queried as SQL literals.",
        "Pass a different ID or inspect the raw rows via run_sql.",
      );
    }
    const queriedIds = safeIds.slice(0, MAX_TIMELINE_IDS);
    if (safeIds.length > MAX_TIMELINE_IDS) {
      warnings.push({
        code: "truncated_identity_set",
        message: `Person has ${safeIds.length} linked IDs; queried the first ${MAX_TIMELINE_IDS}.`,
      });
    }

    const rawScopedProject = requestedProject ?? (projects.length === 1 ? projects[0] : undefined);
    if (rawScopedProject !== undefined && !isSqlSafe(rawScopedProject)) {
      return failure(
        "get_user_timeline",
        "invalid_input",
        "Resolved project_id contains characters unsafe for SQL literals.",
        "Pass an explicit project_id or inspect raw rows via run_sql.",
      );
    }
    const scopedProject = rawScopedProject;

    const allLinkedIdentities =
      idRows.length > 0
        ? idRows.map((r) => ({
            distinct_id: String(r[idAt]),
            role: String(r[roleAt]),
            linked_at:
              r[linkedAt] === null || r[linkedAt] === undefined ? null : String(r[linkedAt]),
          }))
        : [{ distinct_id: input.id, role: "unlinked", linked_at: null }];

    // Step 2: query events newest-first.
    const fetchLimit = input.limit + DEDUP_HEADROOM;
    const evSql = userTimelineEventsSql(ctx, {
      distinctIds: queriedIds,
      project: scopedProject,
      days: input.days,
      cursor: parsedCursor.cursor,
      eventNames: input.event_names,
      fetchLimit,
    });
    const evRun = await runToolQuery("get_user_timeline", ctx, evSql);
    if (!evRun.ok) return evRun.failure;

    const evResult = evRun.result;
    const evCols = columnNames(evResult);
    const col = (name: string) => evCols.indexOf(name);
    const idxProject = col("project_id");
    const idxEventId = col("event_id");
    const idxOccurred = col("occurred_at");
    const idxKind = col("event_kind");
    const idxName = col("event_name");
    const idxView = col("view_name");
    const idxPath = col("page_path");
    const idxPlatform = col("platform");
    const idxOs = col("os_name");
    const idxAppVer = col("app_version");
    const idxDistinct = col("distinct_id");
    const idxSession = col("session_id");
    const idxProps = col("properties");
    const idxContext = col("context");

    // Refuse unlinked multi-project ambiguity just like linked multi-project ambiguity so two
    // different users sharing an ID across projects are never merged into one timeline.
    if (scopedProject === undefined) {
      const rowProjects = [
        ...new Set(evResult.rows.map((r) => String(r[idxProject] ?? "")).filter(Boolean)),
      ];
      if (rowProjects.length > 1) {
        return failure(
          "get_user_timeline",
          "invalid_input",
          `Unlinked ID "${input.id}" matched events across ${rowProjects.length} projects (${rowProjects.join(", ")}).`,
          "Pass project_id so events from different projects are not merged into one timeline.",
          {
            issues: [
              {
                code: "ambiguous_project",
                message: `Matches projects: ${rowProjects.join(", ")}.`,
              },
            ],
            details: { projects: rowProjects },
            query: { sql: evResult.sql, stage: "query" },
          },
        );
      }
    }

    // Deduplicate at-least-once retries by (project_id, event_id), preserving DESC order.
    const seen = new Set<string>();
    const deduped: (readonly unknown[])[] = [];
    let duplicatesRemoved = 0;
    for (const row of evResult.rows) {
      const key = `${String(row[idxProject] ?? "")}\0${String(row[idxEventId] ?? "")}`;
      if (seen.has(key)) {
        duplicatesRemoved++;
        continue;
      }
      seen.add(key);
      deduped.push(row);
    }

    const moreRows = deduped.length > input.limit || evResult.rows.length >= fetchLimit;
    const kept = deduped.slice(0, input.limit);

    warnings.push(...evResult.warnings);
    if (requestedProject !== undefined && kept.length === 0) {
      warnings.push(noRowsForProjectWarning(input, requestedProject));
    }
    if (duplicatesRemoved > 0) {
      notes.push(
        `Removed ${duplicatesRemoved} at-least-once duplicate row(s) by (project_id, event_id).`,
      );
    }
    if (idRows.length === 0) {
      notes.push("No identity_edges link this ID; queried events for this distinct_id alone.");
    }
    const lastRow = kept[kept.length - 1];
    const nextBefore =
      moreRows && lastRow ? formatCompositeCursor(lastRow[idxOccurred], lastRow[idxEventId]) : null;
    if (nextBefore) {
      notes.push(
        `More events exist in this window; call again with before: "${nextBefore}" to load older events.`,
      );
    }

    const textColumns = input.include_properties ? FULL_COLUMNS : COMPACT_COLUMNS;
    const textIndices = textColumns.map((name) => evCols.indexOf(name));
    const textRows = kept.map((row) => textIndices.map((i) => (i >= 0 ? row[i] : null)));

    // Build UI-only event list from raw rows BEFORE success() shortens cells.
    const uiEvents = kept.map((row) => {
      const rawProps =
        idxProps >= 0 && typeof row[idxProps] === "string" ? capUiString(row[idxProps]) : null;
      const rawCtx =
        idxContext >= 0 && typeof row[idxContext] === "string"
          ? capUiString(row[idxContext])
          : null;
      return {
        project_id: row[idxProject] ?? null,
        event_id: row[idxEventId] ?? null,
        occurred_at: row[idxOccurred] ?? null,
        event_kind: row[idxKind] ?? null,
        event_name: row[idxName] ?? null,
        view_name: row[idxView] ?? null,
        page_path: row[idxPath] ?? null,
        platform: row[idxPlatform] ?? null,
        os_name: row[idxOs] ?? null,
        app_version: row[idxAppVer] ?? null,
        distinct_id: row[idxDistinct] ?? null,
        session_id: row[idxSession] ?? null,
        properties: rawProps ? rawProps.text : (row[idxProps] ?? null),
        context: rawCtx ? rawCtx.text : (row[idxContext] ?? null),
        ...(rawProps?.truncated || rawCtx?.truncated ? { payload_truncated: true } : {}),
      };
    });

    const cappedIdentities = allLinkedIdentities.slice(0, MAX_UI_LINKED_IDENTITIES);

    const uiMeta = fitUiArray(uiEvents, (slice, uiTruncated) => {
      // If UI transfer cap shortened the event slice, anchor `next_before` to the slice's last
      // event so "Load older" continues without skipping the cut events.
      const sliceLast = slice[slice.length - 1];
      const uiNextBefore =
        uiTruncated && sliceLast
          ? formatCompositeCursor(sliceLast.occurred_at, sliceLast.event_id)
          : nextBefore;
      return {
        v: UI_META_VERSION,
        view: "timeline",
        input_id: input.id,
        project_id: scopedProject ?? null,
        person_ids: personIds.slice(0, MAX_UI_LINKED_IDENTITIES),
        linked_identities: cappedIdentities,
        linked_identities_total: allLinkedIdentities.length,
        days: input.days,
        limit: input.limit,
        ...(input.event_names ? { event_names: input.event_names } : {}),
        before: input.before ?? null,
        next_before: uiNextBefore,
        more_rows: uiTruncated ? slice.length > 0 : moreRows,
        duplicates_removed: duplicatesRemoved,
        total_events: uiEvents.length,
        events: slice,
        ui_truncated: uiTruncated,
      };
    });

    return success("get_user_timeline", {
      columns: textColumns,
      rows: textRows,
      format: "tsv",
      moreRows,
      data: {
        input_id: input.id,
        project_id: scopedProject ?? null,
        person_ids: personIds,
        distinct_ids: queriedIds,
        days: input.days,
        ...(nextBefore ? { next_before: nextBefore } : {}),
        duplicates_removed: duplicatesRemoved,
      },
      warnings,
      notes,
      query: executedQuery(evResult),
      priorQueries: [executedQuery(idResult)],
      uiMeta,
    });
  },
});
