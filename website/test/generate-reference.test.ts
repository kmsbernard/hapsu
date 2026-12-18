import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALL_TOOLS, ToolRegistry } from "../../apps/mcp/src/tools/index.ts";
import astroConfig from "../astro.config.ts";
import {
  builtReferenceHtmlProblems,
  cell,
  codeCell,
  commandNames,
  extractOptionDefault,
  formatSchemaDescription,
  formatToolDescription,
  type JsonSchema,
  needsDetailSection,
  parameterRows,
  renderCliPage,
  renderSchemaPage,
  renderToolsPage,
  type SchemaTable,
  summarizeToolDescription,
  typeOf,
  wordCount,
} from "../scripts/generate-reference.ts";

/** Normalizes text into lowercase word tokens (ignoring Markdown/HTML formatting). */
function tokens(text: string): string[] {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?(?:details|summary|code)>/gi, " ")
    .replace(/&lt;/g, "<")
    .replace(/\\\|/g, "|")
    .replace(/^:::[a-z]*(?:\[([^\]]+)\])?/gm, " $1 ")
    .replace(/```[a-z]*\n?/g, " ")
    .replace(/[*`]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9_$-]+/)
    .filter(Boolean);
}

/** Verifies every token in `needle` appears in `haystack` in order. */
function expectSubsequence(haystack: readonly string[], needle: readonly string[], label: string) {
  let pos = 0;
  for (const tok of needle) {
    const found = haystack.indexOf(tok, pos);
    expect(found, `${label}: missing token "${tok}" after ${pos}`).toBeGreaterThanOrEqual(0);
    pos = found + 1;
  }
}

/** Verifies every token in `raw` appears in `rendered` with at least the same multiplicity. */
function expectTokenMultiset(
  rendered: readonly string[],
  raw: readonly string[],
  label: string,
  ignoreTokens: ReadonlySet<string> = new Set(),
) {
  const counts = new Map<string, number>();
  for (const tok of rendered) counts.set(tok, (counts.get(tok) ?? 0) + 1);
  for (const tok of raw) {
    if (ignoreTokens.has(tok)) continue;
    const left = counts.get(tok) ?? 0;
    expect(left, `${label}: missing raw token "${tok}"`).toBeGreaterThan(0);
    counts.set(tok, left - 1);
  }
}

/** Extracts a Markdown section starting at `headingLine` up to the next heading of same/higher level. */
function sectionOf(markdown: string, headingLine: string): string {
  const level = /^(#+)\s/.exec(headingLine)?.[1]?.length ?? 2;
  const start = markdown.indexOf(`${headingLine}\n`);
  expect(start, `missing heading: ${headingLine}`).toBeGreaterThanOrEqual(0);
  const rest = markdown.slice(start + headingLine.length + 1);
  const endRe = new RegExp(`\\n#{1,${level}} `);
  const endMatch = endRe.exec(rest);
  return endMatch
    ? markdown.slice(start, start + headingLine.length + 1 + endMatch.index)
    : markdown.slice(start);
}

/** Finds unexpected raw HTML tags outside fenced blocks and inline code spans. */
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
    const bare = line.replace(/`[^`]*`/g, "");
    for (const hit of bare.matchAll(/<[A-Za-z/!][^>\n]*>/g)) {
      if (!allowed.test(hit[0])) bad.push(`line ${idx + 1}: ${hit[0]}`);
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

describe("built HTML and smartypants guard", () => {
  it("disables Astro smartypants so flags, JSON and SQL stay literal", () => {
    expect(astroConfig.markdown?.smartypants).toBe(false);
  });

  it("flags smart-dash regressions, curly quotes, and hidden keys migrate warnings", () => {
    const cleanCli = `<div class="sl-markdown-content">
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

    const brokenCli = cleanCli
      .replace("--dry-run", "\u2013dry-run")
      .replace(
        '{"protectedInstances": ["hapsu-prod"]}',
        "{\u201cprotectedInstances\u201d: [\u201chapsu-prod\u201d]}",
      )
      .replace(
        "<p>exactly the pasted map replaces the secret: any key left out of the paste stops working, and passing checks do not prove the paste is complete.</p>",
        "<details><summary>migrate</summary><p>exactly the pasted map replaces the secret: any key left out of the paste stops working, and passing checks do not prove the paste is complete.</p></details>",
      );
    const problems = builtReferenceHtmlProblems(new Map([["cli", brokenCli]]));
    expect(problems).toContain("cli: en-dash before flag");
    expect(problems).toContain("cli: curly quotation mark in reference body");
    expect(problems).toContain(
      "cli: missing visible literal exactly the pasted map replaces the secret",
    );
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
  it("shows summary links, required inputs, cache time, view, strictness and grouped lists", () => {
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

  it("matches live ToolRegistry(ALL_TOOLS).list() independently per tool and per parameter row", () => {
    const tools = new ToolRegistry(ALL_TOOLS).list();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/mcp-tools.md", import.meta.url),
      "utf8",
    );
    expect(unexpectedHtmlTags(committed)).toEqual([]);
    expect(committed).toContain("Unknown input fields are rejected.");

    // Finding 4: get_status keeps all three predicates attached to their shared time-window qualifier.
    const statusSection = sectionOf(committed, "## get_status");
    const qualifierLine = statusSection
      .split("\n")
      .find((l) => l.includes("retained and recent 7-UTC-calendar-day"));
    expect(qualifierLine, "get_status shared qualifier bullet").toBeTruthy();
    expect(qualifierLine).toContain("time_basis = 'reset_past'");
    expect(qualifierLine).toContain("context.hapsu.sender_inferred = true");
    expect(qualifierLine).toContain("unlisted non-empty sdk_name values");

    const checkProps = (section: string, toolName: string, schema: JsonSchema, prefix = "") => {
      const req = new Set(schema.required ?? []);
      for (const [name, prop] of Object.entries(schema.properties ?? {})) {
        const full = `${prefix}${name}`;
        const row = section.split("\n").find((l) => l.startsWith(`| \`${full}\` |`));
        expect(row, `${toolName}.${full} row`).toBeTruthy();
        const cols = (row ?? "").split(" | ");
        expect(cols[2]?.trim(), `${toolName}.${full} required`).toBe(
          req.has(name) ? "**yes**" : "no",
        );
        if (prop.default !== undefined) {
          expect(cols[3]?.trim(), `${toolName}.${full} default`).toBe(
            `\`${JSON.stringify(prop.default)}\``,
          );
        }
        if (prop.description) {
          expectSubsequence(
            tokens(row ?? ""),
            tokens(prop.description),
            `${toolName}.${full} desc`,
          );
        }
        for (const num of [
          prop.minimum,
          prop.maximum,
          prop.minLength,
          prop.maxLength,
          prop.minItems,
          prop.maxItems,
          prop.items?.minLength,
          prop.items?.maxLength,
          prop.items?.maxItems,
          ...(prop.items?.items?.anyOf ?? []).map((v) => v.maxLength),
        ]) {
          if (num !== undefined)
            expect(row, `${toolName}.${full} bound ${num}`).toContain(String(num));
        }
        if (prop.properties) checkProps(section, toolName, prop, `${full}.`);
        if (prop.items?.properties) checkProps(section, toolName, prop.items, `${full}[].`);
      }
    };

    for (const tool of tools) {
      const ttl =
        tool.cacheTtlSeconds === null
          ? "not cached"
          : tool.cacheTtlSeconds % 60 === 0
            ? `${tool.cacheTtlSeconds / 60} minutes`
            : `${tool.cacheTtlSeconds} seconds`;
      const overviewRow = committed
        .split("\n")
        .find((l) =>
          l.startsWith(`| [\`${tool.name}\`](/hapsu/reference/mcp-tools/#${tool.name}) |`),
        );
      expect(overviewRow, `${tool.name} overview row`).toBeTruthy();
      expect(overviewRow).toContain(`| ${ttl} |`);
      expect(overviewRow).toContain(tool.ui?.view ? `\`${tool.ui.view}\` |` : "— |");

      const section = sectionOf(committed, `## ${tool.name}`);
      expectSubsequence(tokens(section), tokens(tool.description), `mcp.${tool.name}`);
      checkProps(section, tool.name, tool.inputSchema as JsonSchema);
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
    "  auth     Manage auth",
    "  init     Create",
    "  upgrade  Redeploy",
    "  status   Inspect",
    "  keys     Manage keys",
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

  const sharedInstances = ["Instance names:", "  hapsu-<label> only."].join("\n");

  it("reads command names from the Commands block only", () => {
    expect(commandNames(overview)).toEqual(["auth", "init", "upgrade", "status", "keys"]);
  });

  it("drops version, extracts defaults, and deduplicates shared blocks with safe anchors", () => {
    const page = renderCliPage({
      overview,
      commands: [
        {
          name: "init",
          help: [
            "Usage:\n  hapsu init [--timeout <s>]",
            "Manage <instance>.",
            "Options:\n  --timeout <s>  Wait seconds (1-60, default 10).",
            sharedInstances,
            sharedTokens,
            "Exit status: 0 ok.",
          ].join("\n\n"),
        },
        {
          name: "upgrade",
          help: [
            "Usage:\n  hapsu upgrade",
            "Safety: never touch protected instances.",
            sharedInstances,
            sharedTokens,
            "Exit status: 0 ok.",
          ].join("\n\n"),
        },
        {
          name: "keys",
          help: "Usage:\n  hapsu keys\n\nRequires the deploy token; see `hapsu init --help`.\n",
        },
      ],
    });
    expect(page).toContain("hapsu: command-line tool");
    expect(page).not.toContain("1.2.3");
    expect(page).toContain("| `--timeout <s>` | `10` | Wait seconds (1-60). |");
    expect(page).toContain(":::caution[Safety]\nNever touch protected instances.\n:::");
    expect(page).toContain("### Shared tokens");
    expect(page).toContain("### Shared instance names");
    expect(page.match(/The ingest Worker never receives a token\./g)).toHaveLength(1);
    expect(page).toContain("see [Shared tokens](#shared-tokens)");
  });

  it("never redirects 'see hapsu init --help' to Shared tokens when init diverged, and avoids duplicate Instance names headings", () => {
    const page = renderCliPage({
      overview,
      commands: [
        {
          name: "init",
          help: "Usage:\n  hapsu init\n\nTokens (env only):\n  INIT_ONLY_TOKEN\n      Init token.\n\nInstance names:\n  custom init naming.\n",
        },
        {
          name: "upgrade",
          help: `Usage:\n  hapsu upgrade\n\n${sharedInstances}\n\n${sharedTokens}\n`,
        },
        {
          name: "status",
          help: `Usage:\n  hapsu status\n\n${sharedInstances}\n\n${sharedTokens}\n`,
        },
        {
          name: "keys",
          help: "Usage:\n  hapsu keys\n\nRequires the deploy token; see `hapsu init --help`.\n",
        },
      ],
    });
    const keysSection = sectionOf(page, "## hapsu keys");
    expect(keysSection).toContain("see `hapsu init --help`");
    expect(keysSection).not.toContain("#shared-tokens");
    // Diverging inline heading (`### Instance names`) never collides with `### Shared instance names`.
    expect(page.match(/^### Instance names$/gm)).toHaveLength(1);
    expect(page.match(/^### Shared instance names$/gm)).toHaveLength(1);
  });

  it("extracts concise option defaults without dropping surrounding caveats", () => {
    expect(extractOptionDefault("Budget per day (default 100GB, at most ~$6/day).")).toEqual({
      defaultValue: "100GB",
      cleaned: "Budget per day (at most ~$6/day).",
    });
    expect(
      extractOptionDefault("Block until done (default in interactive TTY; else detach)."),
    ).toEqual({
      defaultValue: null,
      cleaned: "Block until done (default in interactive TTY; else detach).",
    });
  });

  it("matches raw hapsu --help and hapsu help <cmd> output independently without reusing the CLI parser", async () => {
    (globalThis as { HAPSU_VERSION?: string }).HAPSU_VERSION = "0.0.0";
    const { main, mainHelp } = await import("../../packages/cli/src/main.ts");
    const rawOverview = mainHelp();
    const committed = readFileSync(
      new URL("../src/content/docs/reference/cli.md", import.meta.url),
      "utf8",
    );
    const cliReadme = readFileSync(
      new URL("../../packages/cli/README.md", import.meta.url),
      "utf8",
    );

    expect(unexpectedHtmlTags(committed)).toEqual([]);
    // Finding 8: install commands match packages/cli/README.md.
    expect(cliReadme).toContain("npx @hapsu/cli@next");
    expect(cliReadme).toContain("npm install -g @hapsu/cli@next");

    // Overview checks (tagline, usage, global options, command summaries).
    const firstCmdAt = committed.indexOf("\n## hapsu ");
    const overviewPart = committed.slice(0, firstCmdAt);
    expectTokenMultiset(
      tokens(overviewPart),
      tokens(
        rawOverview
          .replace(/^hapsu \S+: /, "hapsu: ")
          .replace(/\b(?:Usage|Commands|Options):/g, ""),
      ),
      "cli overview",
    );

    // Finding 1: keys migrate replacement warnings are visible with any closed <details> removed.
    const keysSection = sectionOf(committed, "## hapsu keys");
    const visibleKeys = keysSection.replace(/<details(?:\s[^>]*)?>[\s\S]*?<\/details>/gi, "");
    for (const warning of [
      "exactly the pasted map replaces the secret",
      "any key left out of the paste stops working",
      "passing checks do not prove the paste is complete",
      "hidden prompt, or stdin without a terminal; never a flag",
      "refused when it has no public URL",
      "On an instance that already has the variable, migrate only adds the pasted keys.",
    ]) {
      expect(visibleKeys, `visible keys warning: ${warning}`).toContain(warning);
    }

    const sharedTokensSection = sectionOf(committed, "### Shared tokens");
    const sharedInstancesSection = sectionOf(committed, "### Shared instance names");

    // Independently execute `hapsu help <cmd>` for every command and compare raw chunks directly.
    for (const name of commandNames(rawOverview)) {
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
      const sectionTokens = tokens(section);
      const hasDefaultCol = section.includes("| Default |");

      for (const rawChunk of rawHelp.trim().split(/\n\n+/)) {
        const firstLine = rawChunk.split("\n")[0]?.trim() ?? "";

        if (firstLine.startsWith("Tokens") && firstLine.endsWith(":")) {
          expect(section, `${name} links to Shared tokens`).toContain("#shared-tokens");
          expect(sharedTokensSection, `Shared tokens names ${name}`).toContain(`\`hapsu ${name}\``);
          expectTokenMultiset(
            tokens(sharedTokensSection),
            tokens(rawChunk.replace(/^Tokens\s*\(/, "(")),
            `${name} shared tokens`,
          );
          continue;
        }
        if (firstLine === "Instance names:") {
          expect(section, `${name} links to Shared instance names`).toContain(
            "#shared-instance-names",
          );
          expect(sharedInstancesSection, `Shared instance names lists ${name}`).toContain(
            `\`hapsu ${name}\``,
          );
          expectTokenMultiset(
            tokens(sharedInstancesSection),
            tokens(rawChunk.replace(/^Instance names:/, "")),
            `${name} shared instances`,
          );
          continue;
        }
        if (
          rawChunk.startsWith("Requires the deploy token") &&
          section.includes("#shared-tokens")
        ) {
          expect(
            sharedTokensSection,
            "init must be in Shared tokens when auth notes redirect there",
          ).toContain("`hapsu init`");
          expectTokenMultiset(
            sectionTokens,
            tokens(rawChunk.replace("see `hapsu init --help`", "see Shared tokens")),
            `${name} auth note`,
          );
          continue;
        }

        // Compare every raw token in the chunk directly against this command's section.
        // Only the word `default` is allowed to be absorbed by the table's `Default` column header,
        // and the bare `Usage:` heading becomes a fenced ```sh block.
        const rawForCompare = firstLine === "Usage:" ? rawChunk.slice("Usage:".length) : rawChunk;
        expectTokenMultiset(
          sectionTokens,
          tokens(rawForCompare),
          `${name} chunk "${firstLine.slice(0, 40)}"`,
          hasDefaultCol ? new Set(["default"]) : new Set(),
        );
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

  it("writes compact catalog rows matching doc-columns, detail blocks, and per-path privacy classes", () => {
    const page = renderSchemaPage([table]);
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
    expect(page).toContain("see the source's guide topic");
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

  it("matches raw packages/schema/tables/*.json independently per table, column, enum row, and context path row", () => {
    const committed = readFileSync(
      new URL("../src/content/docs/reference/schema.md", import.meta.url),
      "utf8",
    );
    expect(unexpectedHtmlTags(committed)).toEqual([]);

    for (const tableName of ["events", "identity_edges"]) {
      const json = JSON.parse(
        readFileSync(
          new URL(`../../packages/schema/tables/${tableName}.json`, import.meta.url),
          "utf8",
        ),
      ) as SchemaTable;

      const tableSection = sectionOf(committed, `## \`${tableName}\` table`);
      expectSubsequence(tokens(tableSection), tokens(json.description), `${tableName} table desc`);

      for (const field of [...json.systemColumns, ...json.fields]) {
        const catalogRow = tableSection
          .split("\n")
          .find((l) => l.startsWith(`| \`${field.name}\``));
        expect(catalogRow, `${tableName}.${field.name} catalog row`).toBeTruthy();

        const scope = needsDetailSection(field)
          ? (() => {
              expect(
                wordCount(catalogRow ?? ""),
                `${tableName}.${field.name} compact row`,
              ).toBeLessThan(65);
              return sectionOf(tableSection, `#### \`${tableName}.${field.name}\``);
            })()
          : (catalogRow ?? "");

        expectSubsequence(
          tokens(scope),
          tokens(field.description),
          `${tableName}.${field.name} desc`,
        );
        if (field.pii && field.pii !== "none") {
          expect(scope, `${tableName}.${field.name} pii`).toContain(field.pii);
        }
        if (field.maxLength !== undefined) expect(scope).toContain(String(field.maxLength));
        if (field.maxBytes !== undefined) expect(scope).toContain(String(field.maxBytes));
        if (field.maxDepth !== undefined) expect(scope).toContain(String(field.maxDepth));

        if (field.enumDescriptions) {
          const enumSection = sectionOf(tableSection, `### \`${tableName}.${field.name}\` values`);
          for (const [val, desc] of Object.entries(field.enumDescriptions)) {
            const row = enumSection.split("\n").find((l) => l.startsWith(`| \`${val}\` |`));
            expect(row, `${tableName}.${field.name}.${val} row`).toBeTruthy();
            expectSubsequence(tokens(row ?? ""), tokens(desc), `${tableName}.${field.name}.${val}`);
          }
        }

        if (field.paths) {
          const pathsSection = sectionOf(tableSection, `### \`${tableName}.${field.name}\` paths`);
          for (const p of field.paths) {
            const row = pathsSection.split("\n").find((l) => l.startsWith(`| \`${p.path}\` |`));
            expect(row, `${tableName}.${field.name}.${p.path} row`).toBeTruthy();
            const expectedPii = p.pii ?? field.pii;
            if (expectedPii) {
              expect(row, `${p.path} effective pii`).toContain(`| \`${expectedPii}\` |`);
            }
            for (const src of [p.segment, p.posthog, p.mixpanel]) {
              if (src && src !== "added by Hapsu") {
                expectSubsequence(tokens(row ?? ""), tokens(src), `${p.path} source`);
              }
            }
            expectSubsequence(tokens(row ?? ""), tokens(p.description), `${p.path} desc`);
          }
        }
      }
    }
  });
});
