/**
 * Renders `packages/schema/tables/*.json` into a readable Tables reference page:
 * - Compact catalog tables (preserving the exact Column/Type/Nullable/leading-enum layout checked
 *   by `packages/checks/test/doc-columns.test.ts`),
 * - Dedicated column detail sections for long or structured columns (e.g. `distinct_id`,
 *   `properties`, `context`) with formatted JSON examples and protocol breakdowns,
 * - Live links replacing MCP-only `"see the source's guide topic"` pointers,
 * - Compact 4-column `events.context` paths table without blank protocol cells.
 */

import GithubSlugger from "github-slugger";
import {
  cell,
  code,
  findTopLevelColon,
  markdownText,
  splitSentences,
  splitTopLevel,
  wordCount,
} from "./reference-format.ts";

export interface SchemaPath {
  readonly path: string;
  readonly type: string;
  readonly segment: string | null;
  readonly posthog: string | null;
  readonly mixpanel: string | null;
  readonly description: string;
}

export interface SchemaField {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly description: string;
  readonly pii?: string;
  readonly example?: unknown;
  readonly maxLength?: number;
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly enum?: readonly string[];
  readonly enumDescriptions?: Readonly<Record<string, string>>;
  readonly paths?: readonly SchemaPath[];
}

export interface SchemaTable {
  readonly table: string;
  readonly stream: string;
  readonly description: string;
  readonly systemColumns: readonly SchemaField[];
  readonly fields: readonly SchemaField[];
}

const LONG_FIELD_WORDS = 45;
const LONG_EXAMPLE_CHARS = 48;

/** Replaces the MCP-oriented "see the source's guide topic" pointer with a live docs-site link. */
export function linkGuideTopic(text: string): string {
  return text.replace(
    /see the source's guide topic/gi,
    "see [SDK & webhook guides](/hapsu/send/sdks/)",
  );
}

function limits(field: SchemaField): string {
  const parts: string[] = [];
  if (field.maxLength !== undefined) parts.push(`max ${field.maxLength} characters`);
  if (field.maxBytes !== undefined) parts.push(`max ${field.maxBytes} bytes`);
  if (field.maxDepth !== undefined) parts.push(`max depth ${field.maxDepth}`);
  return parts.join(", ");
}

function serializedExample(example: unknown): string {
  return typeof example === "string" ? example : JSON.stringify(example);
}

/** Whether a column's full description / example is long enough to deserve a dedicated detail block. */
export function needsDetailSection(field: SchemaField): boolean {
  if (wordCount(field.description) > LONG_FIELD_WORDS) return true;
  if (field.example !== undefined && field.example !== null) {
    if (typeof field.example === "object") return true;
    if (serializedExample(field.example).length > LONG_EXAMPLE_CHARS) return true;
  }
  return false;
}

/** Concise one-sentence summary for the compact catalog table cell. */
export function summarizeSchemaField(description: string): string {
  const sentences = splitSentences(description);
  let lead = sentences[0] ?? description;
  if (wordCount(lead) > 35) {
    const colonAt = findTopLevelColon(lead);
    if (colonAt > 0 && lead.length - colonAt > 30) {
      lead = `${lead.slice(0, colonAt).trim()}.`;
    }
  }
  return linkGuideTopic(lead);
}

/** Formats a long column description into a lead paragraph and clean bullets without dropping words. */
export function formatSchemaDescription(description: string): string[] {
  const sentences = splitSentences(description);
  if (sentences.length === 0) return [];

  const out: string[] = [];
  const bullets: string[] = [];
  let prevWasList = false;

  const flushBullets = () => {
    if (bullets.length === 0) return;
    if (out.length > 0) out.push("");
    if (prevWasList) {
      // Avoid merging a follow-up guidance block into a preceding protocol bullet list.
      out.push(bullets.map((b) => b.replace(/^- /, "")).join(" "));
      bullets.length = 0;
      prevWasList = false;
      return;
    }
    out.push(...bullets);
    bullets.length = 0;
    prevWasList = true;
  };

  for (let i = 0; i < sentences.length; i++) {
    const raw = sentences[i] ?? "";
    const linked = linkGuideTopic(raw);

    // Split semicolon-separated protocol listings introduced by a colon (e.g. `user_id`, `anonymous_id`).
    const colonAt = findTopLevelColon(linked);
    const rhs = colonAt > 0 ? linked.slice(colonAt + 1).trim() : "";
    const semiItems = colonAt > 0 ? splitTopLevel(rhs, ";") : [];
    if (colonAt > 0 && semiItems.length >= 3) {
      flushBullets();
      if (out.length > 0) out.push("");
      out.push(
        markdownText(linked.slice(0, colonAt + 1).trim()),
        "",
        ...semiItems.map((item) => `- ${markdownText(item)}`),
      );
      prevWasList = true;
      continue;
    }

    if (i === 0) {
      out.push(markdownText(linked));
      prevWasList = false;
      continue;
    }

    bullets.push(`- ${markdownText(linked)}`);
  }

  flushBullets();
  return out;
}

function formatContextSources(p: SchemaPath): string {
  const raw: readonly (readonly [string, string | null])[] = [
    ["Segment", p.segment],
    ["PostHog", p.posthog],
    ["Mixpanel", p.mixpanel],
  ];
  const entries = raw.filter((pair): pair is readonly [string, string] => pair[1] !== null);

  if (entries.length === 0) return "—";
  if (entries.every(([, val]) => val === "added by Hapsu")) {
    return `Added by Hapsu (${entries.map(([proto]) => proto).join(", ")})`;
  }
  return entries.map(([proto, val]) => `**${proto}:** ${cell(val)}`).join("<br>");
}

/**
 * One catalog row. The first three cells (and leading backticked enum values in cell 4) follow
 * the layout `packages/checks/test/doc-columns.test.ts` checks against the schema.
 */
function catalogRow(
  field: SchemaField,
  system: boolean,
  detailAnchor: string | null,
  valuesAnchor: string | null,
  pathsAnchor: string | null,
): string {
  const name = `${code(field.name)}${system ? " *(system)*" : ""}`;
  const valuesPrefix = field.enum ? `${field.enum.map(code).join(" / ")}. ` : "";

  if (detailAnchor !== null) {
    const links = [`[Details](/hapsu/reference/schema/#${detailAnchor})`];
    if (valuesAnchor) links.push(`[Values](/hapsu/reference/schema/#${valuesAnchor})`);
    if (pathsAnchor) links.push(`[Paths](/hapsu/reference/schema/#${pathsAnchor})`);
    const summary = summarizeSchemaField(field.description);
    return `| ${name} | ${code(field.type)} | ${field.required ? "`NOT NULL`" : "`NULL`"} | ${cell(`${valuesPrefix}${summary}`)} ${links.join(" · ")} |`;
  }

  const extra = [
    limits(field),
    field.pii && field.pii !== "none" ? `personal data: ${field.pii}` : "",
    field.example !== undefined && field.example !== null
      ? `example: ${code(serializedExample(field.example))}`
      : "",
  ].filter(Boolean);
  const details = extra.length > 0 ? ` (${extra.join("; ")})` : "";
  const links: string[] = [];
  if (valuesAnchor) links.push(`[Values](/hapsu/reference/schema/#${valuesAnchor})`);
  if (pathsAnchor) links.push(`[Paths](/hapsu/reference/schema/#${pathsAnchor})`);
  const linkSuffix = links.length > 0 ? ` ${links.join(" · ")}` : "";
  const body = linkGuideTopic(field.description);
  return `| ${name} | ${code(field.type)} | ${field.required ? "`NOT NULL`" : "`NULL`"} | ${cell(`${valuesPrefix}${body}${details}`)}${linkSuffix} |`;
}

function renderColumnDetail(
  table: SchemaTable,
  field: SchemaField,
  valuesAnchor: string | null,
  pathsAnchor: string | null,
): string[] {
  const out: string[] = ["", `#### ${code(`${table.table}.${field.name}`)}`, ""];

  const meta: string[] = [code(field.type), field.required ? "`NOT NULL`" : "`NULL`"];
  const limitText = limits(field);
  if (limitText) meta.push(limitText);
  if (field.pii && field.pii !== "none") meta.push(`personal data: ${code(field.pii)}`);
  if (valuesAnchor) meta.push(`[Allowed values](/hapsu/reference/schema/#${valuesAnchor})`);
  if (pathsAnchor) meta.push(`[Documented paths](/hapsu/reference/schema/#${pathsAnchor})`);
  out.push(meta.join(" · "), "");

  if (field.enum) {
    out.push(`**Allowed values:** ${field.enum.map(code).join(" / ")}`, "");
  }

  out.push(...formatSchemaDescription(field.description));

  if (field.example !== undefined && field.example !== null) {
    if (typeof field.example === "object") {
      out.push("", "**Example:**", "", "```json", JSON.stringify(field.example, null, 2), "```");
    } else {
      out.push("", `**Example:** ${code(String(field.example))}`);
    }
  }

  return out;
}

export function renderSchemaPage(tables: readonly SchemaTable[]): string {
  const slugger = new GithubSlugger();
  // Pre-compute every heading slug in exact document order so links always match Starlight's IDs.
  const tableAnchors = new Map<
    string,
    {
      readonly detail: Map<string, string>;
      readonly values: Map<string, string>;
      readonly paths: Map<string, string>;
    }
  >();

  for (const table of tables) {
    const allFields = [...table.systemColumns, ...table.fields];
    slugger.slug(`${table.table} table`);
    const detail = new Map<string, string>();
    const values = new Map<string, string>();
    const paths = new Map<string, string>();

    const longFields = allFields.filter(needsDetailSection);
    if (longFields.length > 0) {
      slugger.slug(`${table.table} column details`);
      for (const field of longFields) {
        detail.set(field.name, slugger.slug(`${table.table}.${field.name}`));
      }
    }
    for (const field of allFields) {
      if (field.enumDescriptions) {
        values.set(field.name, slugger.slug(`${table.table}.${field.name} values`));
      }
      if (field.paths) {
        paths.set(field.name, slugger.slug(`${table.table}.${field.name} paths`));
      }
    }
    tableAnchors.set(table.table, { detail, values, paths });
  }

  const out: string[] = [
    "---",
    'title: "Tables"',
    'description: "Every column of the events and identity_edges Iceberg tables, with types, nullability, allowed values and context paths."',
    "editUrl: false",
    "---",
    "",
    "<!-- Generated from packages/schema/tables/*.json by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->",
    "",
    "Hapsu stores data in two Apache Iceberg tables in the `hapsu` namespace. The MCP tool `get_schema` returns the same information to agents. See the [Agent & SQL guide](/hapsu/analyze/sql-guide/) for query rules and recipes, and [Connect SDKs & webhooks](/hapsu/send/sdks/) for per-source mapping details.",
  ];

  for (const table of tables) {
    const allFields = [...table.systemColumns, ...table.fields];
    const anchors = tableAnchors.get(table.table);
    const longFields = allFields.filter(needsDetailSection);

    out.push("", `## ${code(table.table)} table`, "", markdownText(table.description), "");
    out.push("| Column | Type | Nullable | Description |", "|---|---|---|---|");
    for (const field of table.systemColumns) {
      out.push(
        catalogRow(
          field,
          true,
          anchors?.detail.get(field.name) ?? null,
          anchors?.values.get(field.name) ?? null,
          anchors?.paths.get(field.name) ?? null,
        ),
      );
    }
    for (const field of table.fields) {
      out.push(
        catalogRow(
          field,
          false,
          anchors?.detail.get(field.name) ?? null,
          anchors?.values.get(field.name) ?? null,
          anchors?.paths.get(field.name) ?? null,
        ),
      );
    }

    if (longFields.length > 0) {
      out.push("", `### ${code(table.table)} column details`);
      for (const field of longFields) {
        out.push(
          ...renderColumnDetail(
            table,
            field,
            anchors?.values.get(field.name) ?? null,
            anchors?.paths.get(field.name) ?? null,
          ),
        );
      }
    }

    for (const field of allFields) {
      if (field.enumDescriptions) {
        out.push("", `### ${code(`${table.table}.${field.name}`)} values`, "");
        out.push("| Value | Meaning |", "|---|---|");
        for (const value of field.enum ?? Object.keys(field.enumDescriptions)) {
          out.push(
            `| ${code(value)} | ${cell(linkGuideTopic(field.enumDescriptions[value] ?? ""))} |`,
          );
        }
      }
      if (field.paths) {
        out.push("", `### ${code(`${table.table}.${field.name}`)} paths`, "");
        out.push("| Path | Type | Mapped from | Description |", "|---|---|---|---|");
        for (const p of field.paths) {
          out.push(
            `| ${code(p.path)} | ${code(p.type)} | ${formatContextSources(p)} | ${cell(linkGuideTopic(p.description))} |`,
          );
        }
      }
    }
  }

  return `${out.join("\n")}\n`;
}
