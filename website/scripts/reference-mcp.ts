/**
 * Renders `apps/mcp` ToolRegistry listings into a scannable MCP tools reference page while
 * keeping every fact and word derived directly from `tools/list`.
 */

import {
  cell,
  code,
  findTopLevelColon,
  markdownText,
  splitSentences,
  splitTopLevel,
  stripParentheticals,
  wordCount,
} from "./reference-format.ts";

export interface ToolListing {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly cacheTtlSeconds: number | null;
  readonly ui?: { readonly view: string };
}

export type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  const?: unknown;
};

export function typeOf(schema: JsonSchema): string {
  if (schema.const !== undefined) return code(JSON.stringify(schema.const));
  if (schema.enum) return schema.enum.map((v) => code(JSON.stringify(v))).join(" \\| ");
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return variants.map(typeOf).join(" or ");
  if (schema.type === "array") return `array of ${schema.items ? typeOf(schema.items) : "any"}`;
  if (Array.isArray(schema.type)) return schema.type.join(" or ");
  return schema.type ?? "any";
}

function bounds(schema: JsonSchema): string {
  const range = (lo?: number, hi?: number, unit = "") => {
    if (lo !== undefined && hi !== undefined) return `${lo}-${hi}${unit}`;
    if (lo !== undefined) return `at least ${lo}${unit}`;
    if (hi !== undefined) return `at most ${hi}${unit}`;
    return "";
  };
  return [
    range(schema.minimum, schema.maximum),
    range(schema.minLength, schema.maxLength, " characters"),
    range(schema.minItems, schema.maxItems, " items"),
  ]
    .filter(Boolean)
    .join(", ");
}

function alreadyStatesRange(description: string, lo?: number, hi?: number): boolean {
  if (lo !== undefined && hi !== undefined) {
    return new RegExp(`\\b${lo}\\s*[-–]\\s*${hi}\\b`).test(description);
  }
  if (hi !== undefined) {
    return new RegExp(`\\b(?:up to|at most|max(?:imum)?)\\s+${hi}\\b`, "i").test(description);
  }
  return false;
}

/** Flattens object properties (and arrays of objects, as `name[].field`) into table rows. */
export function parameterRows(schema: JsonSchema, prefix = ""): string[] {
  const rows: string[] = [];
  const required = new Set(schema.required ?? []);
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    const full = `${prefix}${name}`;
    const desc = prop.description ?? "";
    const bound = alreadyStatesRange(desc, prop.minimum, prop.maximum) ? "" : bounds(prop);
    const defaultCell = prop.default !== undefined ? code(JSON.stringify(prop.default)) : "—";
    const description = [desc, bound ? `(${bound})` : ""].filter(Boolean).join(" ");
    rows.push(
      `| ${code(full)} | ${typeOf(prop)} | ${required.has(name) ? "**yes**" : "no"} | ${defaultCell} | ${cell(description)} |`,
    );
    if (prop.properties) rows.push(...parameterRows(prop, `${full}.`));
    if (prop.items?.properties) rows.push(...parameterRows(prop.items, `${full}[].`));
  }
  return rows;
}

function cacheText(ttl: number | null): string {
  if (ttl === null) return "not cached";
  return ttl % 60 === 0 ? `${ttl / 60} minutes` : `${ttl} seconds`;
}

function requiredInputs(schema: JsonSchema): string[] {
  return [...(schema.required ?? [])];
}

function isLeadInCue(sentence: string): boolean {
  return /^(?:start here|note|important)[.!]$/i.test(sentence.trim());
}

/**
 * Extracts a concise single-line purpose from `tool.description` for the top overview table,
 * using only existing source text so the table cannot drift from `tools/list`.
 */
export function summarizeToolDescription(description: string): string {
  const sentences = splitSentences(description);
  if (sentences.length === 0) return "";

  let lead = sentences[0] ?? "";
  if (isLeadInCue(lead) && sentences[1]) {
    lead = sentences[1];
  }

  const colonAt = findTopLevelColon(lead);
  if (colonAt > 0 && lead.length - colonAt > 40) {
    lead = `${lead.slice(0, colonAt).trim()}.`;
  } else if (lead.length > 140) {
    const semiParts = splitTopLevel(lead, ";");
    if (semiParts.length > 1 && (semiParts[0]?.length ?? 0) >= 40) {
      lead = `${semiParts[0]}.`;
    }
  }

  if (lead.length > 140) {
    lead = stripParentheticals(lead);
  }
  return lead;
}

/**
 * Breaks a dense LLM tool description into a readable lead paragraph and bullet list while
 * preserving every single word from the source string.
 */
export function formatToolDescription(description: string): string[] {
  const rawSentences = splitSentences(description);
  if (rawSentences.length === 0) return [];

  // Combine a short opening cue like "Start here." with the sentence that follows it.
  const sentences: string[] = [];
  for (let i = 0; i < rawSentences.length; i++) {
    const s = rawSentences[i] ?? "";
    if (i === 0 && isLeadInCue(s) && rawSentences[1]) {
      sentences.push(`${s} ${rawSentences[1]}`);
      i++;
    } else {
      sentences.push(s);
    }
  }

  const out: string[] = [];
  const trailingBullets: string[] = [];
  let prevWasList = false;

  const flushTrailingBullets = () => {
    if (trailingBullets.length === 0) return;
    if (out.length > 0) out.push("");
    if (prevWasList) {
      // Avoid merging two separate bullet lists in CommonMark by adding a clean separator label.
      out.push("**Details:**", "");
    }
    out.push(...trailingBullets);
    trailingBullets.length = 0;
    prevWasList = true;
  };

  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i] ?? "";
    const colonAt = findTopLevelColon(sentence);
    const rhs = colonAt > 0 ? sentence.slice(colonAt + 1).trim() : "";
    const colonItems = colonAt > 0 ? splitTopLevel(rhs, ",") : [];

    // Long colon-introduced enumerations (`get_schema`, `get_status`, `list_property_keys`,
    // `get_user_timeline`) render as a lead line followed by one bullet per item.
    if (colonAt > 0 && colonItems.length >= 3 && rhs.length >= 80) {
      flushTrailingBullets();
      const lhs = sentence.slice(0, colonAt + 1).trim();
      if (out.length > 0) out.push("");
      out.push(markdownText(lhs), "", ...colonItems.map((item) => `- ${markdownText(item)}`));
      prevWasList = true;
      continue;
    }

    if (i === 0) {
      // If a single long lead sentence has a top-level semicolon clause, split the secondary
      // clause into the detail bullets so the main purpose stands alone.
      if (wordCount(sentence) > 55) {
        const semiParts = splitTopLevel(sentence, ";");
        if (semiParts.length >= 2) {
          out.push(markdownText(`${semiParts[0]};`));
          for (const part of semiParts.slice(1)) {
            trailingBullets.push(`- ${markdownText(part)}`);
          }
          continue;
        }
      }
      out.push(markdownText(sentence));
      prevWasList = false;
      continue;
    }

    // Remaining sentences become concise bullets (unless there is only one short sentence total
    // after a colon-list, in which case render as a clean closing paragraph).
    const isLoneShortClosing =
      i === sentences.length - 1 && trailingBullets.length === 0 && wordCount(sentence) <= 30;
    if (isLoneShortClosing) {
      out.push("", markdownText(sentence));
      prevWasList = false;
    } else {
      trailingBullets.push(`- ${markdownText(sentence)}`);
    }
  }

  flushTrailingBullets();
  return out;
}

export function renderToolsPage(tools: readonly ToolListing[]): string {
  const out: string[] = [
    "---",
    'title: "MCP tools"',
    'description: "The tools hapsu-mcp offers over Remote MCP: what each one does, its input parameters, caching and MCP Apps view."',
    "editUrl: false",
    "---",
    "",
    "<!-- Generated from apps/mcp/src/tools by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->",
    "",
    "`hapsu-mcp` offers these read-only tools to any MCP client. Every description and parameter table below is formatted directly from `tools/list` (the exact schema and instructions agents receive). You can also invoke any tool from a terminal with `hapsu tool call <name>` (see the [CLI reference](/hapsu/reference/cli/)). Cached tools reuse non-empty responses for the duration shown.",
    "",
    "```bash",
    "# Example terminal call (needs CLOUDFLARE_ACCOUNT_ID, BASIN_SQL_TOKEN, and --name)",
    'hapsu tool call list_events \'{"days": 7, "limit": 10}\' --name hapsu-prod --pretty',
    "```",
    "",
    "| Tool | What it does | Required input | Cache | MCP Apps view |",
    "|---|---|---|---|---|",
    ...tools.map((t) => {
      const req = requiredInputs(t.inputSchema as JsonSchema);
      const reqCell = req.length > 0 ? req.map(code).join(", ") : "—";
      return `| [${code(t.name)}](/hapsu/reference/mcp-tools/#${t.name}) | ${cell(summarizeToolDescription(t.description))} | ${reqCell} | ${cacheText(t.cacheTtlSeconds)} | ${t.ui ? code(t.ui.view) : "—"} |`;
    }),
  ];

  for (const tool of tools) {
    const schema = tool.inputSchema as JsonSchema;
    const req = requiredInputs(schema);
    const rows = parameterRows(schema);

    out.push("", `## ${tool.name}`, "");

    const facts = [`**Cache:** ${cacheText(tool.cacheTtlSeconds)}`];
    if (tool.ui) facts.push(`**MCP Apps view:** ${code(tool.ui.view)}`);
    facts.push(
      rows.length === 0
        ? "**Input:** none"
        : req.length > 0
          ? `**Required input:** ${req.map(code).join(", ")}`
          : "**Required input:** none (all optional)",
    );
    out.push(facts.join(" · "), "");

    out.push(...formatToolDescription(tool.description));

    if (rows.length > 0) {
      out.push(
        "",
        "### Parameters",
        "",
        "| Parameter | Type | Required | Default | Description |",
        "|---|---|---|---|---|",
        ...rows,
      );
    }
  }

  return `${out.join("\n")}\n`;
}
