import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cell,
  commandNames,
  parameterRows,
  renderCliPage,
  renderSchemaPage,
  renderToolsPage,
  type SchemaTable,
  typeOf,
} from "../scripts/generate-reference.ts";

describe("cell", () => {
  it("keeps a value on one line and escapes what would break a table or HTML", () => {
    expect(cell(" a |\n b <tag> 1 < 2 ")).toBe("a \\| b &lt;tag> 1 < 2");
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
  it("lists required flags, bounds, defaults and nested fields", () => {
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
      "| `limit` | integer | no | Rows. (1-100; default `10`) |",
      "| `steps` | array of object | yes | (at least 2 items) |",
      "| `steps[].event` | string | yes | (at most 9 characters) |",
      "| `range` | object | no |  |",
      "| `range.from` | string | no | (at least 1 characters) |",
    ]);
  });
});

describe("renderToolsPage", () => {
  it("shows cache time, view and 'No input.' for a tool without parameters", () => {
    const page = renderToolsPage([
      {
        name: "a_tool",
        description: "Does A.",
        inputSchema: { type: "object" },
        cacheTtlSeconds: 300,
        ui: { view: "chart" },
      },
      {
        name: "b_tool",
        description: "Does B.",
        inputSchema: { type: "object" },
        cacheTtlSeconds: 45,
      },
      {
        name: "c_tool",
        description: "Does C.",
        inputSchema: { type: "object" },
        cacheTtlSeconds: null,
      },
    ]);
    expect(page).toContain("| `a_tool` | 5 minutes | `chart` |");
    expect(page).toContain("| `b_tool` | 45 seconds |  |");
    expect(page).toContain("| `c_tool` | not cached |  |");
    expect(page).toContain(
      "## a_tool\n\nDoes A.\n\n**Cache:** 5 minutes · **MCP Apps view:** `chart`\n\nNo input.",
    );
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

  it("drops the version so the page does not change with every release", () => {
    const page = renderCliPage({
      overview,
      commands: [{ name: "auth", help: "Usage: hapsu auth\n" }],
    });
    expect(page).toContain("```text\nhapsu: command-line tool\n");
    expect(page).not.toContain("1.2.3");
    expect(page).toContain("## hapsu auth\n\n```text\nUsage: hapsu auth\n```");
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
    ],
  };

  it("writes catalog rows in the layout doc-columns checks, plus value tables", () => {
    const page = renderSchemaPage([table]);
    expect(page).toContain(
      "## `demo` table\n\nDemo table.\n\n| Column | Type | Nullable | Description |",
    );
    expect(page).toContain("| `__ts` *(system)* | `timestamp` | `NOT NULL` | Added at write. |");
    expect(page).toContain(
      "| `kind` | `string` | `NULL` | `a` / `b`. Kind. (max 8 characters; example: `a`) |",
    );
    expect(page).toContain(
      "### `demo.kind` values\n\n| Value | Meaning |\n|---|---|\n| `a` | First. |\n| `b` | Second. |",
    );
  });

  it("covers every column of the real tables", () => {
    const committed = readFileSync(
      new URL("../src/content/docs/reference/schema.md", import.meta.url),
      "utf8",
    );
    for (const name of ["events", "identity_edges"]) {
      const json = JSON.parse(
        readFileSync(new URL(`../../packages/schema/tables/${name}.json`, import.meta.url), "utf8"),
      ) as SchemaTable;
      for (const field of [...json.systemColumns, ...json.fields]) {
        expect(committed).toContain(`| \`${field.name}\``);
      }
    }
  });
});
