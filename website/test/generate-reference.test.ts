import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cell,
  codeCell,
  commandNames,
  extractOptionDefault,
  formatSchemaDescription,
  formatToolDescription,
  linkGuideTopic,
  loadCli,
  loadTables,
  loadTools,
  needsDetailSection,
  parameterRows,
  parseCliHelp,
  renderCliPage,
  renderSchemaPage,
  renderToolsPage,
  type SchemaTable,
  summarizeToolDescription,
  typeOf,
  wordCount,
} from "../scripts/generate-reference.ts";

/** Normalizes prose for order-preserving word-token comparisons (ignores Markdown/HTML wrappers). */
function proseTokens(text: string): string[] {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?(?:details|summary|code)>/gi, " ")
    .replace(/&lt;/g, "<")
    .replace(/\\\|/g, "|")
    .replace(/^:::.*$/gm, " ")
    .replace(/```[a-z]*\n?/g, " ")
    .replace(/[*`]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9_$-]+/)
    .filter(Boolean);
}

/** Verifies every token in `needle` appears in `haystack` in order. */
function expectSubsequence(haystack: readonly string[], needle: readonly string[], label: string) {
  let pos = 0;
  for (const token of needle) {
    const found = haystack.indexOf(token, pos);
    expect(found, `${label}: missing token "${token}" after index ${pos}`).toBeGreaterThanOrEqual(
      0,
    );
    pos = found + 1;
  }
}

/** Finds any unexpected raw HTML-like `<tag>` outside fenced blocks and inline code spans. */
function unexpectedHtmlTags(markdown: string): string[] {
  const allowed = /^<(?:\/?(?:details|summary|code)|br\s*\/?|!--)/i;
  const bad: string[] = [];
  let inFence = false;
  for (const [idx, line] of markdown.split("\n").entries()) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const withoutCode = line.replace(/`[^`]*`/g, "");
    for (const match of withoutCode.matchAll(/<[A-Za-z/!][^>\n]*>/g)) {
      if (!allowed.test(match[0])) bad.push(`line ${idx + 1}: ${match[0]}`);
    }
  }
  return bad;
}

describe("cell and codeCell", () => {
  it("keeps a value on one line and escapes what would break a table or HTML", () => {
    expect(cell(" a |\n b <tag> 1 < 2 ")).toBe("a \\| b &lt;tag> 1 < 2");
  });

  it("escapes pipes inside inline code for table cells", () => {
    expect(codeCell("--key <key | key_id>")).toBe("`--key <key \\| key_id>`");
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
  it("lists required flags, defaults, bounds and nested fields", () => {
    expect(
      parameterRows({
        type: "object",
        required: ["steps"],
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 10, description: "Rows." },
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
      "| `steps` | array of object | **yes** | — | (at least 2 items) |",
      "| `steps[].event` | string | **yes** | — | (at most 9 characters) |",
      "| `range` | object | no | — |  |",
      "| `range.from` | string | no | — | (at least 1 characters) |",
    ]);
  });
});

describe("renderToolsPage", () => {
  it("shows summary links, required inputs, cache time, view and structured descriptions", () => {
    const page = renderToolsPage([
      {
        name: "a_tool",
        description:
          "Start here. Returns summary fields: alpha value (first), beta value (second), gamma value (third), and delta value (fourth). Static and free.",
        inputSchema: { type: "object" },
        cacheTtlSeconds: 300,
        ui: { view: "chart" },
      },
      {
        name: "b_tool",
        description: "Does B. Extra rule one. Extra rule two.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", description: "Target ID." } },
        },
        cacheTtlSeconds: 45,
      },
      {
        name: "c_tool",
        description: "Does C.",
        inputSchema: { type: "object" },
        cacheTtlSeconds: null,
      },
    ]);
    expect(page).toContain(
      "| [`a_tool`](/hapsu/reference/mcp-tools/#a_tool) | Returns summary fields. | — | 5 minutes | `chart` |",
    );
    expect(page).toContain(
      "| [`b_tool`](/hapsu/reference/mcp-tools/#b_tool) | Does B. | `id` | 45 seconds | — |",
    );
    expect(page).toContain(
      "| [`c_tool`](/hapsu/reference/mcp-tools/#c_tool) | Does C. | — | not cached | — |",
    );
    expect(page).toContain("**Cache:** 5 minutes · **MCP Apps view:** `chart` · **Input:** none");
    expect(page).toContain("- alpha value (first)");
    expect(page).toContain("- and delta value (fourth).");
    expect(page).toContain("Static and free.");
    expect(page).toContain("**Cache:** 45 seconds · **Required input:** `id`");
    expect(page).toContain("| `id` | string | **yes** | — | Target ID. |");
  });

  it("extracts concise tool summaries without hand-written text", () => {
    expect(
      summarizeToolDescription("Checks status: one, two, three, four, five, six, seven."),
    ).toBe("Checks status.");
    expect(formatToolDescription("One. Two. Three.")).toEqual(["One.", "", "- Two.", "- Three."]);
  });

  it("preserves every word and parameter of the real MCP tools", async () => {
    const tools = await loadTools();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/mcp-tools.md", import.meta.url),
      "utf8",
    );

    expect(unexpectedHtmlTags(committed)).toEqual([]);

    for (const tool of tools) {
      expect(committed).toContain(`## ${tool.name}`);
      expect(committed).toContain(`[ \`${tool.name}\` ]`.replace(/ /g, ""));

      const start = committed.indexOf(`## ${tool.name}\n`);
      expect(start, tool.name).toBeGreaterThanOrEqual(0);
      const nextHeading = committed.indexOf("\n## ", start + 1);
      const section =
        nextHeading === -1 ? committed.slice(start) : committed.slice(start, nextHeading);

      // Every word of the LLM description from apps/mcp appears in order inside the tool's section.
      expectSubsequence(proseTokens(section), proseTokens(tool.description), `mcp.${tool.name}`);

      const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      for (const propName of Object.keys(props)) {
        expect(section, `${tool.name}.${propName}`).toContain(`| \`${propName}\` |`);
      }
    }
  });
});

describe("CLI page", () => {
  const overview = [
    "hapsu 1.2.3: command-line tool",
    "",
    "Usage:",
    "  hapsu <command> [options]",
    "",
    "Commands:",
    "  auth   Manage auth",
    "  init   Create",
    "",
    "Options:",
    "  -h, --help  Show help",
  ].join("\n");

  const sharedTokens = [
    "Tokens (env only):",
    "  CLOUDFLARE_API_TOKEN",
    "      Deploy token.",
    "  The ingest Worker never receives a token.",
  ].join("\n");

  it("reads command names from the Commands block only", () => {
    expect(commandNames(overview)).toEqual(["auth", "init"]);
  });

  it("drops the version, extracts option defaults, and deduplicates verbatim shared blocks", () => {
    const page = renderCliPage({
      overview,
      commands: [
        {
          name: "auth",
          help: [
            "Usage:",
            "  hapsu auth [--timeout <s>]",
            "",
            "Manage auth for <instance>.",
            "",
            "Options:",
            "  --timeout <s>  Wait seconds (1-60, default 10).",
            "",
            sharedTokens,
            "",
            "Exit status: 0 ok.",
          ].join("\n"),
        },
        {
          name: "init",
          help: [
            "Usage:",
            "  hapsu init",
            "",
            "Safety: never touch protected instances.",
            "",
            sharedTokens,
            "",
            "Exit status: 0 ok.",
          ].join("\n"),
        },
      ],
    });
    expect(page).toContain("hapsu: command-line tool");
    expect(page).not.toContain("1.2.3");
    expect(page).toContain("Manage auth for &lt;instance>.");
    expect(page).toContain("| `--timeout <s>` | `10` | Wait seconds (1-60). |");
    expect(page).toContain(":::caution[Safety]\nNever touch protected instances.\n:::");
    expect(page).toContain("## Shared concepts");
    expect(page).toContain("### Tokens");
    // Shared block appears once in Shared concepts, not repeated under both commands.
    expect(page.match(/The ingest Worker never receives a token\./g)).toHaveLength(1);
    expect(page.match(/see \[Tokens\]\(#tokens\)/g)).toHaveLength(2);
  });

  it("keeps diverging token blocks inline instead of linking to a mismatched shared block", () => {
    const page = renderCliPage({
      overview,
      commands: [
        { name: "auth", help: `Usage:\n  hapsu auth\n\n${sharedTokens}\n` },
        {
          name: "init",
          help: "Usage:\n  hapsu init\n\nTokens (env only):\n  OTHER_TOKEN\n      Different.\n",
        },
      ],
    });
    expect(page).not.toContain("## Shared concepts");
    expect(page).toContain("CLOUDFLARE_API_TOKEN");
    expect(page).toContain("OTHER_TOKEN");
  });

  it("extracts concise option defaults without dropping surrounding caveats", () => {
    expect(extractOptionDefault("Budget per day (default 100GB, at most ~$6/day).")).toEqual({
      defaultValue: "100GB",
      cleaned: "Budget per day (at most ~$6/day).",
    });
    expect(extractOptionDefault("Lookback (1-720, default 24).")).toEqual({
      defaultValue: "24",
      cleaned: "Lookback (1-720).",
    });
    expect(
      extractOptionDefault("Block until done (default in interactive TTY; else detach)."),
    ).toEqual({
      defaultValue: null,
      cleaned: "Block until done (default in interactive TTY; else detach).",
    });
  });

  it("preserves every command, option, safety rule, and word of the real CLI help", async () => {
    const cli = await loadCli();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/cli.md", import.meta.url),
      "utf8",
    );

    expect(unexpectedHtmlTags(committed)).toEqual([]);

    const sharedAt = committed.indexOf("\n## Shared concepts\n");
    expect(sharedAt).toBeGreaterThan(0);
    const sharedSection = committed.slice(sharedAt);

    // Deduplicated shared blocks appear once in Shared concepts, not repeated under every command.
    expect(
      committed.match(/The ingest Worker never receives a token: only its write keys\./g),
    ).toHaveLength(1);
    expect(committed.match(/Every instance uses a single form:/g)).toHaveLength(1);

    // Long keys migrate walkthrough is collapsed into <details> with all safety caveats preserved.
    expect(committed).toContain(
      "<summary><code>hapsu keys migrate</code> — full details</summary>",
    );
    expect(committed).toContain("any key left out of the paste stops working");
    expect(committed).toContain("passing checks do not prove the paste is complete");

    for (const cmd of cli.commands) {
      expect(committed).toContain(`| [\`hapsu ${cmd.name}\`](#hapsu-${cmd.name}) |`);
      const start = committed.indexOf(`## hapsu ${cmd.name}\n`);
      expect(start, cmd.name).toBeGreaterThanOrEqual(0);
      const next = committed.indexOf("\n## ", start + 1);
      const section = next === -1 ? committed.slice(start) : committed.slice(start, next);

      // Combine the command's own section with Shared concepts when the command links to it,
      // then verify every block from `hapsu help <cmd>` has all of its tokens preserved.
      const combined = `${section}\n${sharedSection}`;
      const combinedTokens = proseTokens(combined);
      for (const block of parseCliHelp(cmd.help)) {
        if (block.kind === "usage") {
          for (const line of block.lines) {
            expect(section, `${cmd.name} usage`).toContain(line.trim());
          }
        } else if (block.kind === "options") {
          for (const entry of block.entries) {
            expect(section, `${cmd.name} option ${entry.key}`).toContain(codeCell(entry.key));
            const fullDesc = entry.paragraphs.join(" ");
            const { defaultValue, cleaned } = extractOptionDefault(fullDesc);
            const rowLine = section
              .split("\n")
              .find((l) => l.startsWith(`| ${codeCell(entry.key)} |`));
            expect(rowLine, `${cmd.name} option row ${entry.key}`).toBeTruthy();
            const rowTokens = proseTokens(rowLine ?? "");
            if (defaultValue !== null) {
              expectSubsequence(
                rowTokens,
                proseTokens(defaultValue),
                `${cmd.name} ${entry.key} default`,
              );
            }
            expectSubsequence(rowTokens, proseTokens(cleaned), `${cmd.name} ${entry.key}`);
          }
        } else if (
          block.kind === "subcommands" ||
          block.kind === "arguments" ||
          block.kind === "table"
        ) {
          for (const entry of block.entries) {
            expect(section, `${cmd.name} entry ${entry.key}`).toContain(codeCell(entry.key));
            expectSubsequence(
              proseTokens(section),
              proseTokens(entry.paragraphs.join(" ")),
              `${cmd.name} ${entry.key}`,
            );
          }
        } else if (
          block.kind === "prose" ||
          block.kind === "caution" ||
          block.kind === "exit-status"
        ) {
          expectSubsequence(
            proseTokens(section),
            proseTokens(block.text),
            `${cmd.name} ${block.kind}`,
          );
        } else if (block.kind === "tokens") {
          for (const entry of block.entries) {
            expectSubsequence(
              combinedTokens,
              proseTokens(entry.paragraphs.join(" ")),
              `${cmd.name} token ${entry.key}`,
            );
          }
          for (const note of block.notes) {
            expectSubsequence(combinedTokens, proseTokens(note), `${cmd.name} token note`);
          }
        } else if (block.kind === "instance-names") {
          expectSubsequence(
            combinedTokens,
            proseTokens(block.lines.join(" ")),
            `${cmd.name} instance-names`,
          );
        }
      }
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
      },
    ],
  };

  it("writes compact catalog rows matching doc-columns, detail sections, and live guide links", () => {
    const page = renderSchemaPage([table]);
    expect(page).toContain(
      "## `demo` table\n\nDemo table.\n\n| Column | Type | Nullable | Description |",
    );
    expect(page).toContain("| `__ts` *(system)* | `timestamp` | `NOT NULL` | Added at write. |");
    expect(page).toContain(
      "| `kind` | `string` | `NULL` | `a` / `b`. Kind. (max 8 characters; example: `a`) [Values](/hapsu/reference/schema/#demokind-values) |",
    );
    expect(page).toContain(
      "| `payload` | `json` | `NOT NULL` | Structured payload sent by the client. [Details](/hapsu/reference/schema/#demopayload) |",
    );
    expect(page).toContain("#### `demo.payload`");
    expect(page).toContain("see [SDK & webhook guides](/hapsu/send/sdks/)");
    expect(page).toContain('```json\n{\n  "a": 1\n}\n```');
    expect(page).toContain(
      "### `demo.kind` values\n\n| Value | Meaning |\n|---|---|\n| `a` | First. |\n| `b` | Second. |",
    );
  });

  it("turns guide-topic pointers into links and splits protocol lists cleanly", () => {
    expect(linkGuideTopic("Webhook sources: see the source's guide topic.")).toBe(
      "Webhook sources: see [SDK & webhook guides](/hapsu/send/sdks/).",
    );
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

  it("covers every column, description, enum, and context path of the real tables", () => {
    const committed = readFileSync(
      new URL("../src/content/docs/reference/schema.md", import.meta.url),
      "utf8",
    );
    const tables = loadTables();

    expect(unexpectedHtmlTags(committed)).toEqual([]);
    // No unresolved MCP-only "see the source's guide topic" pointers remain on the web page.
    expect(committed).not.toMatch(/see the source's guide topic/i);

    const committedTokens = proseTokens(committed);

    for (const tbl of tables) {
      const allFields = [...tbl.systemColumns, ...tbl.fields];
      for (const field of allFields) {
        expect(committed, `${tbl.table}.${field.name}`).toContain(`| \`${field.name}\``);

        // Long columns stay concise in the catalog table and keep every word in column details.
        if (needsDetailSection(field)) {
          const rowLine = committed.split("\n").find((l) => l.startsWith(`| \`${field.name}\``));
          expect(rowLine, `${tbl.table}.${field.name} row`).toBeTruthy();
          expect(wordCount(rowLine ?? ""), `${tbl.table}.${field.name} row concise`).toBeLessThan(
            65,
          );
        }

        // Full description words (after resolving guide-topic link text) appear in order.
        const expectedDesc = linkGuideTopic(field.description);
        expectSubsequence(
          committedTokens,
          proseTokens(expectedDesc),
          `${tbl.table}.${field.name} desc`,
        );

        if (field.enumDescriptions) {
          for (const [val, desc] of Object.entries(field.enumDescriptions)) {
            expect(committed).toContain(`| \`${val}\` |`);
            expectSubsequence(
              committedTokens,
              proseTokens(linkGuideTopic(desc)),
              `${tbl.table}.${field.name}.${val}`,
            );
          }
        }

        if (field.paths) {
          for (const p of field.paths) {
            expect(committed).toContain(`| \`${p.path}\` |`);
            expectSubsequence(
              committedTokens,
              proseTokens(linkGuideTopic(p.description)),
              `${tbl.table}.${field.name}.${p.path}`,
            );
          }
        }
      }
    }
  });
});
