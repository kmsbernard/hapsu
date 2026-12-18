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

/** Normalizes text into lowercase word tokens (ignoring Markdown formatting). */
function tokens(text: string): string[] {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/&lt;/g, "<")
    .replace(/\\\|/g, "|")
    .replace(/```[a-z]*\n?/g, " ")
    .replace(/^- /gm, "")
    .replace(/[*`]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9_$-]+/)
    .filter(Boolean);
}

/** Splits a GFM table row into its unescaped cell strings. */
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

/** Independent expected type string computed straight from raw JSON Schema. */
function expectedType(schema: JsonSchema): string {
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (schema.enum) return schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(" \\| ");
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

  it("forbids <details>, hidden content, smart dashes, and curly quotes via jsdom", () => {
    const cleanCli = `<div class="sl-markdown-content">
      <h2><a class="sl-anchor-link"><span class="sr-only">Section titled “hapsu keys”</span></a>hapsu keys</h2>
      <p>add --project &lt;id&gt; --yes -- -legacy-id --dry-run --allow-non-disposable</p>
      <p>{"protectedInstances": ["hapsu-prod"]} '{"days": 7}'</p>
      <p>exactly the pasted map replaces the secret: any key left out of the paste stops working, and passing checks do not prove the paste is complete.</p>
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

    // Finding 7: every hidden/collapsed variant fails DOM validation.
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
        new Map([["cli", cleanCli.replace("</div>", `${hiddenHtml}</div>`)]]),
      );
      expect(problems.length, hiddenHtml).toBeGreaterThan(0);
    }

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
    expect(formatToolDescription("One. Two. Three.")).toEqual(["One.", "", "- Two.", "- Three."]);
  });

  it("matches live ToolRegistry(ALL_TOOLS).list() cell-by-cell with zero unchecked intro claims", () => {
    const tools = new ToolRegistry(ALL_TOOLS).list();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/mcp-tools.md", import.meta.url),
      "utf8",
    );

    // Finding 4: only the schema-derived unknown-fields rule sits above the overview table.
    const intro = committed
      .slice(committed.indexOf("-->") + 3, committed.indexOf("| Tool | What it does |"))
      .trim();
    const allStrict = tools.every(
      (t) => (t.inputSchema as JsonSchema).additionalProperties === false,
    );
    expect(intro).toBe(allStrict ? "Unknown input fields are rejected." : "");

    // Overview table matches exact tool count and every cell per tool.
    const overviewRows = tableRowsAfter(
      committed,
      "| Tool | What it does | Required input | Cache | MCP Apps view |",
    );
    expect(overviewRows).toHaveLength(tools.length);

    // Finding 4 (round 1): get_status keeps all three predicates on the shared time-window bullet.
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

      // Check every cell of the overview row.
      const ov = overviewRows[idx];
      expect(ov?.[0]).toBe(`[\`${tool.name}\`](/hapsu/reference/mcp-tools/#${tool.name})`);
      expect(ov?.[1]?.length).toBeGreaterThan(0);
      // Summary tokens must come from tool.description in order.
      let pos = 0;
      const descToks = tokens(tool.description);
      for (const t of tokens(ov?.[1] ?? "")) {
        const hit = descToks.indexOf(t, pos);
        expect(hit, `${tool.name} summary token "${t}"`).toBeGreaterThanOrEqual(0);
        pos = hit + 1;
      }
      expect(ov?.[2]).toBe(reqCell);
      expect(ov?.[3]).toBe(ttl);
      expect(ov?.[4]).toBe(viewCell);

      // Check tool section metadata strip and exact description tokens.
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

      const paramsAt = section.indexOf("\n### Parameters\n");
      const descBlock = (paramsAt === -1 ? section : section.slice(0, paramsAt))
        .split("\n")
        .slice(3)
        .filter((l) => l.trim() !== "**Details:**")
        .join("\n");
      expect(tokens(descBlock), `${tool.name} exact description tokens`).toEqual(descToks);

      // Check every parameter row cell-by-cell (type, enum, required, default, description + exact bounds).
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
        const row = paramRows[pIdx];
        const desc = prop.description ?? "";
        const b = expectedBounds(prop, !expectedRangeMentioned(desc, prop.minimum, prop.maximum));
        const expectedDesc = cell([desc, b ? `(${b})` : ""].filter(Boolean).join(" "));
        expect(row, `${tool.name}.${full}`).toEqual([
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

  it("matches raw hapsu --help and hapsu help <cmd> byte-for-byte with an independent command list", async () => {
    (globalThis as { HAPSU_VERSION?: string }).HAPSU_VERSION = "0.0.0";
    const { main, mainHelp } = await import("../../packages/cli/src/main.ts");
    const rawOverview = mainHelp();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/cli.md", import.meta.url),
      "utf8",
    );

    // Independently parse commands and summaries from raw mainHelp() (not generator's commandNames).
    const cmdLines = (rawOverview.split("\nCommands:\n")[1]?.split("\n\n")[0] ?? "")
      .split("\n")
      .map((line) => /^\s{2}(\S+)\s+(.+)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ name: m[1] ?? "", summary: (m[2] ?? "").trim() }));
    expect(cmdLines.length).toBeGreaterThan(0);

    // No hand-written prose between notice comment and command summary table.
    const intro = committed
      .slice(committed.indexOf("-->") + 3, committed.indexOf("| Command | Purpose |"))
      .trim();
    expect(intro).toBe("");

    // Exact summary table match.
    const summaryRows = tableRowsAfter(committed, "| Command | Purpose |");
    expect(summaryRows).toEqual(
      cmdLines.map((c) => [`[\`hapsu ${c.name}\`](#hapsu-${c.name})`, cell(c.summary)]),
    );

    // Exact verbatim overview block match.
    const expectedOverview = rawOverview.replace(/^hapsu \S+: /, "hapsu: ").trimEnd();
    const preCommands = committed.slice(0, committed.indexOf("\n## hapsu "));
    const overviewFence = /```text\n([\s\S]*?)\n```/.exec(preCommands)?.[1];
    expect(overviewFence).toBe(expectedOverview);

    // Exact heading set and byte-for-byte `hapsu help <cmd>` match per command.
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

  it("matches raw packages/schema/tables/*.json cell-by-cell for catalogs, details, examples, enums and paths", () => {
    const committed = readFileSync(
      new URL("../src/content/docs/reference/schema.md", import.meta.url),
      "utf8",
    );

    // Finding 3: intro contains only the source-derived table links (no false get_schema parity claim).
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
      return entries.map(([k, v]) => `**${k}:** ${cell(v)}`).join("<br>");
    };

    for (const tableName of ["events", "identity_edges"]) {
      const json = JSON.parse(
        readFileSync(
          new URL(`../../packages/schema/tables/${tableName}.json`, import.meta.url),
          "utf8",
        ),
      ) as SchemaTable;

      const tableSection = sectionOf(committed, `## \`${tableName}\` table`);
      expect(tableSection.split("\n")[2]).toBe(cell(json.description));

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
        const row = catalogRows[idx];
        const expectedCol = `\`${field.name}\`${isSystem ? " *(system)*" : ""}`;
        const expectedNull = field.required ? "`NOT NULL`" : "`NULL`";
        expect(row?.[0], `${tableName}.${field.name} name`).toBe(expectedCol);
        expect(row?.[1], `${tableName}.${field.name} type`).toBe(`\`${field.type}\``);
        expect(row?.[2], `${tableName}.${field.name} null`).toBe(expectedNull);

        const enumPrefix = field.enum ? `${field.enum.map((v) => `\`${v}\``).join(" / ")}. ` : "";
        const valLink = field.enumDescriptions
          ? `[Values](/hapsu/reference/schema/#${tableName}${field.name}-values)`
          : "";
        const pathLink = field.paths
          ? `[Paths](/hapsu/reference/schema/#${tableName}${field.name}-paths)`
          : "";

        if (
          (row?.[3] ?? "").includes(`[Details](/hapsu/reference/schema/#${tableName}${field.name})`)
        ) {
          const detailLink = `[Details](/hapsu/reference/schema/#${tableName}${field.name})`;
          const expectedLinks = [detailLink, valLink, pathLink].filter(Boolean).join(" · ");
          expect(row?.[3], `${tableName}.${field.name} links`).toContain(expectedLinks);
          const leadPart = (row?.[3] ?? "")
            .slice(0, (row?.[3] ?? "").indexOf(expectedLinks))
            .trim();
          expect(leadPart.startsWith(enumPrefix), `${tableName}.${field.name} enum prefix`).toBe(
            true,
          );
          const leadBody = leadPart.slice(enumPrefix.length).trim();
          expect(leadBody.length, `${tableName}.${field.name} lead non-empty`).toBeGreaterThan(10);
          // Catalog lead must be an exact opening prefix of raw field.description (up to trailing period).
          const leadPrefix = leadBody.replace(/\.$/, "");
          expect(
            cell(field.description).startsWith(leadPrefix),
            `${tableName}.${field.name} catalog lead must start raw description`,
          ).toBe(true);

          // Detail section: metadata, full description tokens, and exact example value.
          const detailSection = sectionOf(tableSection, `#### \`${tableName}.${field.name}\``);
          const metaLine = detailSection.split("\n")[2] ?? "";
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
          expect(metaLine, `${tableName}.${field.name} detail metadata`).toBe(expectedMeta);

          const bodyBeforeExample =
            detailSection
              .split("\n**Example:**")[0]
              ?.split("\n")
              .slice(3)
              .filter((l) => !l.startsWith("**Allowed values:**"))
              .join("\n") ?? "";
          expect(tokens(bodyBeforeExample), `${tableName}.${field.name} full desc`).toEqual(
            tokens(field.description),
          );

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
            cell(`${enumPrefix}${field.description}${suffix}`) + (links ? ` ${links}` : "");
          expect(row?.[3], `${tableName}.${field.name} catalog cell`).toBe(expectedCell);
        }

        if (field.enumDescriptions) {
          const enumSection = sectionOf(tableSection, `### \`${tableName}.${field.name}\` values`);
          const enumRows = tableRowsAfter(enumSection, "| Value | Meaning |");
          const expectedVals = field.enum ?? Object.keys(field.enumDescriptions);
          expect(enumRows).toEqual(
            expectedVals.map((v) => [`\`${v}\``, cell(field.enumDescriptions?.[v] ?? "")]),
          );
        }

        if (field.paths) {
          const pathsSection = sectionOf(tableSection, `### \`${tableName}.${field.name}\` paths`);
          const pathRows = tableRowsAfter(
            pathsSection,
            "| Path | Type | Personal data | Mapped from | Description |",
          );
          expect(pathRows).toEqual(
            field.paths.map((p) => {
              const pii = p.pii ?? field.pii;
              return [
                `\`${p.path}\``,
                `\`${p.type}\``,
                pii ? `\`${pii}\`` : "—",
                expectedPathSources(p),
                cell(p.description),
              ];
            }),
          );
        }
      }
    }
  });
});
