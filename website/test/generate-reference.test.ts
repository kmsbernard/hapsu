import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALL_TOOLS, ToolRegistry } from "../../apps/mcp/src/tools/index.ts";
import astroConfig from "../astro.config.ts";
import {
  builtReferenceHtmlProblems,
  cell,
  commandNames,
  formatSchemaDescription,
  formatToolDescription,
  type JsonSchema,
  parameterRows,
  renderCliPage,
  renderSchemaPage,
  renderToolsPage,
  type SchemaField,
  type SchemaPath,
  type SchemaTable,
  summarizeToolDescription,
  typeOf,
} from "../scripts/generate-reference.ts";

/** Independent decoder for a Markdown table cell (never calls generator's `cell`). */
function decodeMdCell(md: string): string {
  return md.replace(/\\\|/g, "|").replace(/&lt;/g, "<").trim();
}

/**
 * Reconstructs plain text from rendered Markdown prose/bullet blocks by undoing only Markdown list
 * markers and `&lt;` escaping while preserving all operators (`>=`, `<`, `≤`, `=`), negation,
 * punctuation, and exact case.
 */
function reconstructProse(markdownBlock: string, listJoiner: ", " | "; "): string {
  const lines = markdownBlock
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const out: string[] = [];
  let inListAfterColon = false;
  let pendingList: string[] = [];

  const flushList = () => {
    if (pendingList.length === 0) return;
    if (inListAfterColon) {
      const prev = out.pop() ?? "";
      out.push(`${prev} ${pendingList.join(listJoiner)}`);
    } else {
      out.push(...pendingList);
    }
    pendingList = [];
    inListAfterColon = false;
  };

  for (const line of lines) {
    if (line === "**Details:**") {
      flushList();
    } else if (line.startsWith("- ")) {
      pendingList.push(line.slice(2).trim());
    } else {
      flushList();
      out.push(line);
      inListAfterColon = line.endsWith(":");
    }
  }
  flushList();

  return out.join(" ").replace(/&lt;/g, "<").replace(/\s+/g, " ").trim();
}

/** Splits a GFM table row into its raw cell strings. */
function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (inner[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += inner[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

/** Extracts a Markdown section from `headingLine` up to the next heading of same/higher level. */
function sectionOf(markdown: string, headingLine: string): string {
  const level = /^(#+)\s/.exec(headingLine)?.[1]?.length ?? 2;
  const start = markdown.indexOf(`${headingLine}\n`);
  expect(start, `missing heading: ${headingLine}`).toBeGreaterThanOrEqual(0);
  const rest = markdown.slice(start + headingLine.length + 1);
  const endMatch = new RegExp(`\\n#{1,${level}} `).exec(rest);
  return endMatch
    ? markdown.slice(start, start + headingLine.length + 1 + endMatch.index)
    : markdown.slice(start);
}

/** Extracts all table data rows (skipping header + separator) starting right after `headerLine`. */
function tableRowsAfter(markdown: string, headerLine: string): string[][] {
  const lines = markdown.split("\n");
  const idx = lines.indexOf(headerLine);
  expect(idx, `missing table header: ${headerLine}`).toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  for (let i = idx + 2; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.startsWith("|")) break;
    rows.push(splitRow(line));
  }
  return rows;
}

/** Independent first-sentence extractor for exact catalog/summary lead assertions. */
function firstSentenceOf(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0 && (ch === "." || ch === "!" || ch === "?") && clean[i + 1] === " ") {
      const prefix = clean.slice(0, i + 1);
      if (!/\b(?:e\.g|i\.e|vs|etc)\.$/i.test(prefix)) return prefix;
    }
  }
  return clean;
}

/** Independent expected opening clause for an MCP overview summary cell. */
function expectedToolSummary(description: string): string {
  const clean = description.replace(/\s+/g, " ").trim();
  let lead = firstSentenceOf(clean);
  if (/^(?:start here|note|important)[.!]$/i.test(lead)) {
    lead = firstSentenceOf(clean.slice(lead.length).trim());
  }
  let depth = 0;
  let colonAt = -1;
  let semiAt = -1;
  for (let i = 0; i < lead.length; i++) {
    const ch = lead[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0 && ch === ":" && lead[i + 1] === " " && colonAt === -1) colonAt = i;
    else if (depth === 0 && ch === ";" && lead[i + 1] === " " && semiAt === -1) semiAt = i;
  }
  if (colonAt > 0 && lead.length - colonAt > 40) lead = `${lead.slice(0, colonAt).trim()}.`;
  else if (lead.length > 140 && semiAt >= 40) lead = `${lead.slice(0, semiAt).trim()}.`;
  return lead;
}

/** Independent expected catalog lead for a long schema column. */
function expectedSchemaLead(description: string): string {
  const lead = firstSentenceOf(description);
  if (lead.split(/\s+/).length > 35) {
    let depth = 0;
    for (let i = 0; i < lead.length; i++) {
      if (lead[i] === "(") depth++;
      else if (lead[i] === ")" && depth > 0) depth--;
      else if (depth === 0 && lead[i] === ":" && lead[i + 1] === " " && lead.length - i > 30) {
        return `${lead.slice(0, i).trim()}.`;
      }
    }
  }
  return lead;
}

/** Independent expected type string computed straight from raw JSON Schema. */
function expectedType(schema: JsonSchema): string {
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (schema.enum) return schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(" | ");
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return variants.map(expectedType).join(" or ");
  if (schema.type === "array")
    return `array of ${schema.items ? expectedType(schema.items) : "any"}`;
  if (Array.isArray(schema.type)) return schema.type.join(" or ");
  return schema.type ?? "any";
}

/** Independent expected bounds string (with units and nested item bounds) from raw JSON Schema. */
function expectedBounds(schema: JsonSchema, includeSelfRange = true): string {
  const fmt = (lo?: number, hi?: number, unit = "") =>
    lo !== undefined && hi !== undefined
      ? `${lo}-${hi}${unit}`
      : lo !== undefined
        ? `at least ${lo}${unit}`
        : hi !== undefined
          ? `at most ${hi}${unit}`
          : "";
  const parts: string[] = [];
  if (includeSelfRange) {
    const n = fmt(schema.minimum, schema.maximum);
    if (n) parts.push(n);
  }
  const s = fmt(schema.minLength, schema.maxLength, " characters");
  if (s) parts.push(s);
  const a = fmt(schema.minItems, schema.maxItems, " items");
  if (a) parts.push(a);
  if (schema.type === "array" && schema.items && !schema.items.properties) {
    const inner = expectedBounds(schema.items, true);
    if (inner) parts.push(`each item: ${inner}`);
  }
  for (const v of schema.anyOf ?? schema.oneOf ?? []) {
    const vb = expectedBounds(v, true);
    if (vb) parts.push(`${typeof v.type === "string" ? v.type : "variant"} value: ${vb}`);
  }
  return parts.join("; ");
}

function expectedRangeMentioned(desc: string, lo?: number, hi?: number): boolean {
  if (lo !== undefined && hi !== undefined)
    return new RegExp(`\\b${lo}\\s*[-–]\\s*${hi}\\b`).test(desc);
  if (hi !== undefined)
    return new RegExp(`\\b(?:up to|at most|max(?:imum)?)\\s+${hi}\\b`, "i").test(desc);
  return false;
}

describe("cell", () => {
  it("keeps a value on one line and escapes what would break a table or HTML", () => {
    expect(cell(" a |\n b <tag> 1 < 2 ")).toBe("a \\| b &lt;tag> 1 < 2");
  });
});

describe("built HTML and smartypants guard", () => {
  it("disables Astro smartypants so flags, JSON and SQL stay literal", () => {
    expect(astroConfig.markdown?.smartypants).toBe(false);
  });

  it("forbids <details>, hidden content, code-frame .sr-only warnings, smart dashes, and curly quotes via jsdom", () => {
    const cleanCli = `<div class="sl-markdown-content">
      <h2><a class="sl-anchor-link"><span class="sr-only">Section titled “hapsu keys”</span></a>hapsu keys</h2>
      <div class="expressive-code"><figure class="frame"><pre><code><div class="ec-line"><div class="code">add --project &lt;id&gt; --yes -- -legacy-id --dry-run --allow-non-disposable</div></div><div class="ec-line"><div class="code">{"protectedInstances": ["hapsu-prod"]} '{"days": 7}'</div></div><div class="ec-line"><div class="code">exactly the pasted map replaces the secret: any key left out of the paste stops working, and passing checks do not prove the paste is complete.</div></div></code></pre></figure></div>
    </div>`;
    const cleanMcp = `<div class="sl-markdown-content">time_basis = 'reset_past' distinct_id_kind IN ('user', 'anonymous', 'unknown')</div>`;
    const cleanSchema = `<div class="sl-markdown-content">source_protocol = 'revenuecat' distinct_id_kind IN ('user', 'anonymous', 'unknown') distinct_id = '$posthog_cookieless'</div>`;

    expect(
      builtReferenceHtmlProblems(
        new Map([
          ["cli", cleanCli],
          ["mcp-tools", cleanMcp],
          ["schema", cleanSchema],
        ]),
      ),
    ).toEqual([]);

    // Every hidden/collapsed variant fails DOM validation, including a hidden warning inside a real code frame.
    for (const hiddenHtml of [
      `<details><summary>m</summary><p>text</p></details>`,
      `<details data-open="false"><summary>m</summary><p>text</p></details>`,
      `<details class="open"><summary>m</summary><p>text</p></details>`,
      `<div hidden>secret</div>`,
      `<div style="display: none">secret</div>`,
      `<div style="visibility: hidden">secret</div>`,
      `<span class="sr-only">secret</span>`,
    ]) {
      const problems = builtReferenceHtmlProblems(
        new Map([
          ["cli", cleanCli.replace("</div>\n    </div>", `${hiddenHtml}</div>\n    </div>`)],
        ]),
      );
      expect(problems.length, hiddenHtml).toBeGreaterThan(0);
    }

    // Finding 5: an `.sr-only` warning line inside a real `.expressive-code` code frame fails.
    const hiddenCodeLine = cleanCli.replace(
      "</code>",
      `<div class="ec-line"><div class="code"><span class="sr-only">Deletion cannot be undone.</span></div></div></code>`,
    );
    expect(builtReferenceHtmlProblems(new Map([["cli", hiddenCodeLine]]))).toContain(
      "cli: unexpected .sr-only element in reference body",
    );

    const mutated = cleanCli
      .replace("--dry-run", "\u2013dry-run")
      .replace('{"days": 7}', "{\u201cdays\u201d: 7}");
    const mutProblems = builtReferenceHtmlProblems(new Map([["cli", mutated]]));
    expect(mutProblems).toContain("cli: en-dash before flag");
    expect(mutProblems).toContain("cli: curly quotation mark in reference body");
  });
});

describe("typeOf", () => {
  const rows: [object, string][] = [
    [{ type: "string" }, "string"],
    [{ type: ["string", "null"] }, "string or null"],
    [{ type: "array", items: { type: "integer" } }, "array of integer"],
    [{ type: "array" }, "array of any"],
    [{ enum: ["a", "b"] }, '`"a"` \\| `"b"`'],
    [{ const: 3 }, "`3`"],
    [{ anyOf: [{ type: "string" }, { type: "number" }] }, "string or number"],
    [{}, "any"],
  ];
  it.each(rows)("%j -> %s", (schema, expected) => {
    expect(typeOf(schema)).toBe(expected);
  });
});

describe("parameterRows", () => {
  it("lists required flags, defaults, recursive array item bounds and nested fields", () => {
    expect(
      parameterRows({
        type: "object",
        required: ["steps"],
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 10, description: "Rows." },
          tags: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", minLength: 1, maxLength: 128 },
          },
          steps: {
            type: "array",
            minItems: 2,
            items: {
              type: "object",
              required: ["event"],
              properties: { event: { type: "string", maxLength: 9 } },
            },
          },
          range: { type: "object", properties: { from: { type: "string", minLength: 1 } } },
        },
      }),
    ).toEqual([
      "| `limit` | integer | no | `10` | Rows. (1-100) |",
      "| `tags` | array of string | no | — | (1-8 items; each item: 1-128 characters) |",
      "| `steps` | array of object | **yes** | — | (at least 2 items) |",
      "| `steps[].event` | string | **yes** | — | (at most 9 characters) |",
      "| `range` | object | no | — |  |",
      "| `range.from` | string | no | — | (at least 1 characters) |",
    ]);
  });
});

describe("renderToolsPage", () => {
  it("renders source-derived overview, grouped lists, strictness, and no hand-written operational prose", () => {
    const page = renderToolsPage([
      {
        name: "a_tool",
        description:
          "Start here. Returns summary fields: alpha value (first), beta value (second), counts for pred_a, pred_b, and pred_c, plus tail value (fourth). Static and free.",
        inputSchema: { type: "object", additionalProperties: false },
        cacheTtlSeconds: 300,
        ui: { view: "chart" },
      },
      {
        name: "b_tool",
        description: "Does B. Extra rule one. Extra rule two.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: { type: "string", description: "Target ID." } },
        },
        cacheTtlSeconds: 45,
      },
      {
        name: "c_tool",
        description: "Does C.",
        inputSchema: { type: "object", additionalProperties: false },
        cacheTtlSeconds: null,
      },
    ]);
    expect(page).toContain("Unknown input fields are rejected.");
    expect(page).not.toContain("Cached tools reuse");
    expect(page).not.toContain("hapsu tool call");
    expect(page).toContain(
      "| [`a_tool`](/hapsu/reference/mcp-tools/#a_tool) | Returns summary fields. | — | 5 minutes | `chart` |",
    );
    expect(page).toContain(
      "| [`b_tool`](/hapsu/reference/mcp-tools/#b_tool) | Does B. | `id` | 45 seconds | — |",
    );
    expect(page).toContain(
      "| [`c_tool`](/hapsu/reference/mcp-tools/#c_tool) | Does C. | — | not cached | — |",
    );
    expect(page).toContain("- counts for pred_a, pred_b, and pred_c");
    expect(page).toContain("- plus tail value (fourth).");
  });

  it("extracts concise summaries and formats multi-sentence descriptions", () => {
    expect(
      summarizeToolDescription("Checks status: one, two, three, four, five, six, seven."),
    ).toBe("Checks status.");
    const longWithParens =
      "Lists the event names that occurred in the last N days (default 30) with their event_kind, an approximate deduplicated count (approx_distinct(event_id)) and first/last occurred_at, most frequent first.";
    expect(summarizeToolDescription(longWithParens)).toBe(longWithParens);
    const longWithSemiAndParens =
      "Computes an ordered funnel with optional identity_edges merging (default true), over person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')); trailing clause that should be cut at the semicolon.";
    expect(summarizeToolDescription(longWithSemiAndParens)).toBe(
      "Computes an ordered funnel with optional identity_edges merging (default true), over person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')).",
    );
    expect(formatToolDescription("One. Two. Three.")).toEqual(["One.", "", "- Two.", "- Three."]);
  });

  it("matches live ToolRegistry(ALL_TOOLS).list() cell-by-cell with exact operators, case, negation and summaries", () => {
    const tools = new ToolRegistry(ALL_TOOLS).list();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/mcp-tools.md", import.meta.url),
      "utf8",
    );

    const intro = committed
      .slice(committed.indexOf("-->") + 3, committed.indexOf("| Tool | What it does |"))
      .trim();
    const allStrict = tools.every(
      (t) => (t.inputSchema as JsonSchema).additionalProperties === false,
    );
    expect(intro).toBe(allStrict ? "Unknown input fields are rejected." : "");

    const overviewRows = tableRowsAfter(
      committed,
      "| Tool | What it does | Required input | Cache | MCP Apps view |",
    );
    expect(overviewRows).toHaveLength(tools.length);

    const statusSection = sectionOf(committed, "## get_status");
    const qualifierLine = statusSection
      .split("\n")
      .find((l) => l.includes("retained and recent 7-UTC-calendar-day"));
    expect(qualifierLine).toBeTruthy();
    expect(qualifierLine).toContain("time_basis = 'reset_past'");
    expect(qualifierLine).toContain("context.hapsu.sender_inferred = true");
    expect(qualifierLine).toContain("unlisted non-empty sdk_name values");

    const flattenSchema = (schema: JsonSchema, prefix = ""): [string, JsonSchema, boolean][] => {
      const req = new Set(schema.required ?? []);
      const flat: [string, JsonSchema, boolean][] = [];
      for (const [name, prop] of Object.entries(schema.properties ?? {})) {
        const full = `${prefix}${name}`;
        flat.push([full, prop, req.has(name)]);
        if (prop.properties) flat.push(...flattenSchema(prop, `${full}.`));
        if (prop.items?.properties) flat.push(...flattenSchema(prop.items, `${full}[].`));
      }
      return flat;
    };

    for (const [idx, tool] of tools.entries()) {
      const schema = tool.inputSchema as JsonSchema;
      const ttl =
        tool.cacheTtlSeconds === null
          ? "not cached"
          : tool.cacheTtlSeconds % 60 === 0
            ? `${tool.cacheTtlSeconds / 60} minutes`
            : `${tool.cacheTtlSeconds} seconds`;
      const req = schema.required ?? [];
      const reqCell = req.length > 0 ? req.map((r) => `\`${r}\``).join(", ") : "—";
      const viewCell = tool.ui?.view ? `\`${tool.ui.view}\`` : "—";

      // Finding 2 & 4: compare decoded overview cells directly to raw source values by equality,
      // and verify every summary is a contiguous opening slice of the registry description.
      const ov = (overviewRows[idx] ?? []).map(decodeMdCell);
      expect(ov, `${tool.name} overview row`).toEqual([
        `[\`${tool.name}\`](/hapsu/reference/mcp-tools/#${tool.name})`,
        expectedToolSummary(tool.description),
        reqCell,
        ttl,
        viewCell,
      ]);

      const rawDesc = tool.description.replace(/\s+/g, " ").trim();
      const summary = ov[1] ?? "";
      expect(summary.length, `${tool.name} summary non-empty`).toBeGreaterThan(0);
      const stem = summary.endsWith(".") ? summary.slice(0, -1) : summary;
      const startAt = rawDesc.indexOf(stem);
      expect(
        startAt,
        `${tool.name} summary must be a contiguous slice of description`,
      ).toBeGreaterThanOrEqual(0);
      const leadInPrefix = rawDesc.slice(0, startAt);
      expect(
        leadInPrefix === "" || /^(?:start here|note|important)[.!]\s+$/i.test(leadInPrefix),
        `${tool.name} summary must start at description opening or after lead-in cue`,
      ).toBe(true);
      if (summary.endsWith(".")) {
        const afterStem = rawDesc.slice(startAt + stem.length);
        expect(
          afterStem.startsWith(".") || afterStem.startsWith(": ") || afterStem.startsWith("; "),
          `${tool.name} summary must end at a source sentence, colon, or semicolon boundary`,
        ).toBe(true);
      } else {
        expect(rawDesc.startsWith(summary, startAt), `${tool.name} summary verbatim match`).toBe(
          true,
        );
      }

      const section = sectionOf(committed, `## ${tool.name}`);
      const flatProps = flattenSchema(schema);
      const expectedMeta = [
        `**Cache:** ${ttl}`,
        ...(tool.ui?.view ? [`**MCP Apps view:** \`${tool.ui.view}\``] : []),
        flatProps.length === 0
          ? "**Input:** none"
          : req.length > 0
            ? `**Required input:** ${reqCell}`
            : "**Required input:** none (all optional)",
      ].join(" · ");
      expect(section.split("\n")[2], `${tool.name} metadata line`).toBe(expectedMeta);

      // Finding 2: exact string equality preserving operators (>=, <, ≤), negation, and case.
      const paramsAt = section.indexOf("\n### Parameters\n");
      const descBlock = (paramsAt === -1 ? section : section.slice(0, paramsAt))
        .split("\n")
        .slice(3)
        .join("\n");
      expect(reconstructProse(descBlock, ", "), `${tool.name} exact description`).toBe(
        tool.description.replace(/\s+/g, " ").trim(),
      );

      // Finding 4: decode parameter cells independently and compare directly to raw schema values.
      if (flatProps.length === 0) {
        expect(paramsAt).toBe(-1);
        continue;
      }
      const paramRows = tableRowsAfter(
        section,
        "| Parameter | Type | Required | Default | Description |",
      );
      expect(paramRows, `${tool.name} parameter count`).toHaveLength(flatProps.length);
      for (const [pIdx, [full, prop, isReq]] of flatProps.entries()) {
        const decodedRow = (paramRows[pIdx] ?? []).map(decodeMdCell);
        const desc = prop.description ?? "";
        const b = expectedBounds(prop, !expectedRangeMentioned(desc, prop.minimum, prop.maximum));
        const expectedDesc = [desc, b ? `(${b})` : ""].filter(Boolean).join(" ").trim();
        expect(decodedRow, `${tool.name}.${full}`).toEqual([
          `\`${full}\``,
          expectedType(prop),
          isReq ? "**yes**" : "no",
          prop.default !== undefined ? `\`${JSON.stringify(prop.default)}\`` : "—",
          expectedDesc,
        ]);
      }
    }
  });
});

describe("CLI page", () => {
  const overview = [
    "hapsu 1.2.3: command-line tool",
    "",
    "Commands:",
    "  auth   Manage auth",
    "  init   Create",
    "",
    "Options:",
    "  -h, --help  Show help",
  ].join("\n");

  it("reads command names from the Commands block only", () => {
    expect(commandNames(overview)).toEqual(["auth", "init"]);
  });

  it("drops the version and renders verbatim help with no hand-written install text", () => {
    const page = renderCliPage({
      overview,
      commands: [{ name: "auth", help: "Usage: hapsu auth\n" }],
    });
    expect(page).toContain("```text\nhapsu: command-line tool\n");
    expect(page).not.toContain("1.2.3");
    expect(page).not.toContain("npx @hapsu/cli");
    expect(page).toContain("## hapsu auth\n\n```text\nUsage: hapsu auth\n```");
  });

  it("matches raw hapsu --help and hapsu help <cmd> byte-for-byte with one explicit version exception", async () => {
    (globalThis as { HAPSU_VERSION?: string }).HAPSU_VERSION = "0.0.0";
    const { main, mainHelp } = await import("../../packages/cli/src/main.ts");
    const rawOverview = mainHelp();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/cli.md", import.meta.url),
      "utf8",
    );

    const cmdLines = (rawOverview.split("\nCommands:\n")[1]?.split("\n\n")[0] ?? "")
      .split("\n")
      .map((line) => /^\s{2}(\S+)\s+(.+)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ name: m[1] ?? "", summary: (m[2] ?? "").trim() }));
    expect(cmdLines.length).toBeGreaterThan(0);

    const intro = committed
      .slice(committed.indexOf("-->") + 3, committed.indexOf("| Command | Purpose |"))
      .trim();
    expect(intro).toBe("");

    // Finding 4: compare decoded summary cells directly against raw mainHelp() summaries.
    const summaryRows = tableRowsAfter(committed, "| Command | Purpose |").map((r) =>
      r.map(decodeMdCell),
    );
    expect(summaryRows).toEqual(
      cmdLines.map((c) => [`[\`hapsu ${c.name}\`](#hapsu-${c.name})`, c.summary]),
    );

    // Finding 1 (explicit named exception): the sole allowed difference from raw `hapsu --help` is
    // omitting the release version token on line 0 (`hapsu <ver>: ` -> `hapsu: `) to avoid release churn.
    const preCommands = committed.slice(0, committed.indexOf("\n## hapsu "));
    const overviewFence = /```text\n([\s\S]*?)\n```/.exec(preCommands)?.[1] ?? "";
    const [actualFirstLine, ...actualRestLines] = overviewFence.split("\n");
    const [rawFirstLine = "", ...rawRestLines] = rawOverview.trimEnd().split("\n");
    expect(actualFirstLine, "explicit exception: overview line 0 omits release version token").toBe(
      rawFirstLine.replace(/^hapsu 0\.0\.0: /, "hapsu: "),
    );
    expect(actualRestLines, "all remaining overview lines must match byte-for-byte").toEqual(
      rawRestLines,
    );

    const h2Headings = [...committed.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(h2Headings).toEqual(cmdLines.map((c) => `hapsu ${c.name}`));

    for (const { name } of cmdLines) {
      let rawHelp = "";
      const exit = await main(["help", name], {
        env: {},
        stdout: (t: string) => {
          rawHelp += t;
        },
        stderr: () => {},
        interactive: false,
        prompt: async () => "",
        readStdin: async () => "",
        now: () => new Date(0),
        sleep: async () => {},
        fetch: (async () => {
          throw new Error("no network");
        }) as typeof fetch,
      });
      expect(exit, name).toBe(0);
      const section = sectionOf(committed, `## hapsu ${name}`);
      const fenced = /^## [^\n]+\n\n```text\n([\s\S]*)\n```$/.exec(section.trim())?.[1];
      expect(fenced, `hapsu ${name} verbatim help`).toBe(rawHelp.trimEnd());
    }
  });
});

describe("renderSchemaPage", () => {
  const table: SchemaTable = {
    table: "demo",
    stream: "demo_stream",
    description: "Demo table.",
    systemColumns: [
      { name: "__ts", type: "timestamp", required: true, description: "Added at write." },
    ],
    fields: [
      {
        name: "kind",
        type: "string",
        required: false,
        description: "Kind.",
        enum: ["a", "b"],
        enumDescriptions: { a: "First.", b: "Second." },
        maxLength: 8,
        pii: "none",
        example: "a",
      },
      {
        name: "payload",
        type: "json",
        required: true,
        description:
          "Structured payload sent by the client. Segment: context.payload. PostHog: $payload. Webhook sources: see the source's guide topic. Extra note here so this column has enough words to move into the dedicated column details section below the table.",
        maxBytes: 1024,
        maxDepth: 4,
        pii: "free_form",
        example: { a: 1 },
        paths: [
          {
            path: "device.id",
            type: "string",
            segment: "context.device.id",
            posthog: "$device_id",
            mixpanel: null,
            pii: "identifier",
            description: "Device ID.",
          },
          {
            path: "locale",
            type: "string",
            segment: "context.locale",
            posthog: null,
            mixpanel: null,
            description: "Locale.",
          },
        ],
      },
    ],
  };

  it("writes compact catalog rows, detail blocks, per-path privacy classes, and no unchecked claims", () => {
    const page = renderSchemaPage([table]);
    expect(page).not.toContain("get_schema");
    expect(page).toContain("Tables: [`demo`](/hapsu/reference/schema/#demo-table).");
    expect(page).toContain(
      "## `demo` table\n\nDemo table.\n\n| Column | Type | Nullable | Description |",
    );
    expect(page).toContain("| `__ts` *(system)* | `timestamp` | `NOT NULL` | Added at write. |");
    expect(page).toContain(
      "| `kind` | `string` | `NULL` | `a` / `b`. Kind. (max 8 characters; example: `a`) [Values](/hapsu/reference/schema/#demokind-values) |",
    );
    expect(page).toContain(
      "| `payload` | `json` | `NOT NULL` | Structured payload sent by the client. [Details](/hapsu/reference/schema/#demopayload) · [Paths](/hapsu/reference/schema/#demopayload-paths) |",
    );
    expect(page).toContain("#### `demo.payload`");
    expect(page).toContain('```json\n{\n  "a": 1\n}\n```');
    expect(page).toContain(
      "| `device.id` | `string` | `identifier` | **Segment:** context.device.id<br>**PostHog:** $device_id | Device ID. |",
    );
    expect(page).toContain(
      "| `locale` | `string` | `free_form` | **Segment:** context.locale | Locale. |",
    );
  });

  it("splits protocol lists cleanly without merging follow-up guidance", () => {
    expect(
      formatSchemaDescription("Header: Segment a; PostHog b; Mixpanel c. Do not filter alone."),
    ).toEqual([
      "Header:",
      "",
      "- Segment a",
      "- PostHog b",
      "- Mixpanel c.",
      "",
      "Do not filter alone.",
    ]);
  });

  it("matches raw packages/schema/tables/*.json cell-by-cell without calling production cell()", () => {
    const committed = readFileSync(
      new URL("../src/content/docs/reference/schema.md", import.meta.url),
      "utf8",
    );

    const intro = committed
      .slice(committed.indexOf("-->") + 3, committed.indexOf("## `events` table"))
      .trim();
    expect(intro).toBe(
      "Tables: [`events`](/hapsu/reference/schema/#events-table) · [`identity_edges`](/hapsu/reference/schema/#identity_edges-table).",
    );

    const expectedLimits = (f: SchemaField) =>
      [
        f.maxLength !== undefined ? `max ${f.maxLength} characters` : "",
        f.maxBytes !== undefined ? `max ${f.maxBytes} bytes` : "",
        f.maxDepth !== undefined ? `max depth ${f.maxDepth}` : "",
      ]
        .filter(Boolean)
        .join(", ");

    const expectedPathSources = (p: SchemaPath) => {
      const raw: readonly (readonly [string, string | null])[] = [
        ["Segment", p.segment],
        ["PostHog", p.posthog],
        ["Mixpanel", p.mixpanel],
      ];
      const entries = raw.filter((e): e is readonly [string, string] => e[1] !== null);
      if (entries.length === 0) return "—";
      if (entries.every(([, v]) => v === "added by Hapsu")) {
        return `Added by Hapsu (${entries.map(([k]) => k).join(", ")})`;
      }
      return entries
        .map(([k, v]) => `**${k}:** ${v.replace(/\s*\n\s*/g, " ").trim()}`)
        .join("<br>");
    };

    for (const tableName of ["events", "identity_edges"]) {
      const json = JSON.parse(
        readFileSync(
          new URL(`../../packages/schema/tables/${tableName}.json`, import.meta.url),
          "utf8",
        ),
      ) as SchemaTable;

      const tableSection = sectionOf(committed, `## \`${tableName}\` table`);
      expect(decodeMdCell(tableSection.split("\n")[2] ?? "")).toBe(
        json.description.replace(/\s+/g, " ").trim(),
      );

      const allFields: [SchemaField, boolean][] = [
        ...json.systemColumns.map((f): [SchemaField, boolean] => [f, true]),
        ...json.fields.map((f): [SchemaField, boolean] => [f, false]),
      ];

      const catalogRows = tableRowsAfter(
        tableSection,
        "| Column | Type | Nullable | Description |",
      );
      expect(catalogRows, `${tableName} column count`).toHaveLength(allFields.length);

      for (const [idx, [field, isSystem]] of allFields.entries()) {
        const decoded = (catalogRows[idx] ?? []).map(decodeMdCell);
        const expectedCol = `\`${field.name}\`${isSystem ? " *(system)*" : ""}`;
        const expectedNull = field.required ? "`NOT NULL`" : "`NULL`";
        expect(decoded[0], `${tableName}.${field.name} name`).toBe(expectedCol);
        expect(decoded[1], `${tableName}.${field.name} type`).toBe(`\`${field.type}\``);
        expect(decoded[2], `${tableName}.${field.name} null`).toBe(expectedNull);

        const enumPrefix = field.enum ? `${field.enum.map((v) => `\`${v}\``).join(" / ")}. ` : "";
        const valLink = field.enumDescriptions
          ? `[Values](/hapsu/reference/schema/#${tableName}${field.name}-values)`
          : "";
        const pathLink = field.paths
          ? `[Paths](/hapsu/reference/schema/#${tableName}${field.name}-paths)`
          : "";
        const detailLink = `[Details](/hapsu/reference/schema/#${tableName}${field.name})`;

        if ((decoded[3] ?? "").includes(detailLink)) {
          // Finding 3: exact equality on complete intended source lead (including distinct_id).
          const expectedLinks = [detailLink, valLink, pathLink].filter(Boolean).join(" · ");
          expect(decoded[3], `${tableName}.${field.name} catalog lead`).toBe(
            `${enumPrefix}${expectedSchemaLead(field.description)} ${expectedLinks}`,
          );

          const detailSection = sectionOf(tableSection, `#### \`${tableName}.${field.name}\``);
          const detailLines = detailSection.split("\n");
          const lim = expectedLimits(field);
          const expectedMeta = [
            `\`${field.type}\``,
            expectedNull,
            ...(lim ? [lim] : []),
            ...(field.pii && field.pii !== "none" ? [`personal data: \`${field.pii}\``] : []),
            ...(field.enumDescriptions
              ? [`[Allowed values](/hapsu/reference/schema/#${tableName}${field.name}-values)`]
              : []),
            ...(field.paths
              ? [`[Documented paths](/hapsu/reference/schema/#${tableName}${field.name}-paths)`]
              : []),
          ].join(" · ");
          expect(detailLines[2], `${tableName}.${field.name} detail metadata`).toBe(expectedMeta);

          // Finding 3: assert exact repeated `**Allowed values:**` line in detail blocks.
          const allowedLines = detailLines.filter((l) => l.startsWith("**Allowed values:**"));
          if (field.enum) {
            expect(allowedLines, `${tableName}.${field.name} allowed values`).toEqual([
              `**Allowed values:** ${field.enum.map((v) => `\`${v}\``).join(" / ")}`,
            ]);
          } else {
            expect(allowedLines).toEqual([]);
          }

          // Exact prose reconstruction (preserving operators, negation, and case).
          const bodyBeforeExample =
            detailSection
              .split("\n**Example:**")[0]
              ?.split("\n")
              .slice(3)
              .filter((l) => !l.startsWith("**Allowed values:**"))
              .join("\n") ?? "";
          expect(
            reconstructProse(bodyBeforeExample, "; "),
            `${tableName}.${field.name} full desc`,
          ).toBe(field.description.replace(/\s+/g, " ").trim());

          if (field.example !== undefined && field.example !== null) {
            if (typeof field.example === "object") {
              const jsonBlock = /```json\n([\s\S]*?)\n```/.exec(detailSection)?.[1];
              expect(jsonBlock, `${tableName}.${field.name} json example`).toBeTruthy();
              expect(JSON.parse(jsonBlock ?? "")).toEqual(field.example);
            } else {
              expect(detailSection).toContain(`**Example:** \`${String(field.example)}\``);
            }
          }
        } else {
          const lim = expectedLimits(field);
          const extra = [
            lim,
            field.pii && field.pii !== "none" ? `personal data: ${field.pii}` : "",
            field.example !== undefined && field.example !== null
              ? `example: \`${typeof field.example === "string" ? field.example : JSON.stringify(field.example)}\``
              : "",
          ].filter(Boolean);
          const suffix = extra.length > 0 ? ` (${extra.join("; ")})` : "";
          const links = [valLink, pathLink].filter(Boolean).join(" · ");
          const expectedCell =
            `${enumPrefix}${field.description.replace(/\s+/g, " ").trim()}${suffix}` +
            (links ? ` ${links}` : "");
          expect(decoded[3], `${tableName}.${field.name} catalog cell`).toBe(expectedCell);
        }

        if (field.enumDescriptions) {
          const enumSection = sectionOf(tableSection, `### \`${tableName}.${field.name}\` values`);
          const enumRows = tableRowsAfter(enumSection, "| Value | Meaning |").map((r) =>
            r.map(decodeMdCell),
          );
          const expectedVals = field.enum ?? Object.keys(field.enumDescriptions);
          expect(enumRows).toEqual(
            expectedVals.map((v) => [
              `\`${v}\``,
              (field.enumDescriptions?.[v] ?? "").replace(/\s+/g, " ").trim(),
            ]),
          );
        }

        if (field.paths) {
          const pathsSection = sectionOf(tableSection, `### \`${tableName}.${field.name}\` paths`);
          const pathRows = tableRowsAfter(
            pathsSection,
            "| Path | Type | Personal data | Mapped from | Description |",
          ).map((r) => r.map(decodeMdCell));
          expect(pathRows).toEqual(
            field.paths.map((p) => {
              const pii = p.pii ?? field.pii;
              return [
                `\`${p.path}\``,
                `\`${p.type}\``,
                pii ? `\`${pii}\`` : "—",
                expectedPathSources(p),
                p.description.replace(/\s+/g, " ").trim(),
              ];
            }),
          );
        }
      }
    }
  });
});
