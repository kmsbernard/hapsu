/**
 * The pages hold no relative or site links: packages/checks resolves Markdown links against the
 * repository and slugs headings GitHub's way, which differs from the site for names like `run_sql`.
 *
 * Generates the reference pages from the code, so the site can never drift from it:
 *
 *   src/content/docs/reference/cli.md        <- `hapsu help <command>` (packages/cli)
 *   src/content/docs/reference/mcp-tools.md  <- tools/list of apps/mcp (ToolRegistry over ALL_TOOLS)
 *   src/content/docs/reference/schema.md     <- packages/schema/tables/*.json
 *
 * The pages are committed. `--check` fails when a committed page differs from what the code gives
 * (same pattern as `@hapsu/schema generate --check`). Never edit them by hand.
 *
 * Runs with `node --experimental-transform-types`, because apps/mcp uses TypeScript syntax that
 * plain type stripping does not accept.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frontmatter } from "./sync-lib.ts";

const websiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(websiteDir, "..");
const outDir = path.join(websiteDir, "src/content/docs/reference");

const NOTICE = (source: string) =>
  `<!-- Generated from ${source} by website/scripts/generate-reference.ts. Do not edit; run \`pnpm --filter @hapsu/website generate\`. -->`;

/** Makes text safe for one Markdown table cell. */
export function cell(text: string): string {
  return text
    .replace(/\s*\n\s*/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/<(?=[A-Za-z/!])/g, "&lt;")
    .trim();
}

function code(text: string): string {
  return `\`${text}\``;
}

// ---------------------------------------------------------------------------------------------
// Tables (packages/schema/tables/*.json)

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
  readonly paths?: readonly {
    readonly path: string;
    readonly type: string;
    readonly segment: string | null;
    readonly posthog: string | null;
    readonly mixpanel: string | null;
    readonly description: string;
  }[];
}

export interface SchemaTable {
  readonly table: string;
  readonly stream: string;
  readonly description: string;
  readonly systemColumns: readonly SchemaField[];
  readonly fields: readonly SchemaField[];
}

function limits(field: SchemaField): string {
  const parts: string[] = [];
  if (field.maxLength !== undefined) parts.push(`max ${field.maxLength} characters`);
  if (field.maxBytes !== undefined) parts.push(`max ${field.maxBytes} bytes`);
  if (field.maxDepth !== undefined) parts.push(`max depth ${field.maxDepth}`);
  return parts.join(", ");
}

/**
 * One catalog row. The first three cells follow the layout that
 * packages/checks/test/doc-columns.test.ts reads, so the page is also checked against the schema.
 */
function catalogRow(field: SchemaField, system: boolean): string {
  const name = `${code(field.name)}${system ? " *(system)*" : ""}`;
  const values = field.enum ? `${field.enum.map(code).join(" / ")}. ` : "";
  const extra = [
    limits(field),
    field.pii && field.pii !== "none" ? `personal data: ${field.pii}` : "",
    field.example !== undefined && field.example !== null
      ? `example: ${code(typeof field.example === "string" ? field.example : JSON.stringify(field.example))}`
      : "",
  ].filter(Boolean);
  const details = extra.length > 0 ? ` (${extra.join("; ")})` : "";
  return `| ${name} | ${code(field.type)} | ${field.required ? "`NOT NULL`" : "`NULL`"} | ${cell(`${values}${field.description}${details}`)} |`;
}

export function renderSchemaPage(tables: readonly SchemaTable[]): string {
  const out: string[] = [
    frontmatter({
      title: "Tables",
      description:
        "Every column of the events and identity_edges Iceberg tables, with types, nullability, allowed values and context paths.",
      editUrl: false,
    }),
    NOTICE("packages/schema/tables/*.json"),
    "",
    'Hapsu stores data in two Apache Iceberg tables in the `hapsu` namespace. The MCP tool `get_schema` returns the same information to agents. See the [Agent & SQL guide](/hapsu/analyze/sql-guide/) for query rules and recipes; notes referencing "the source\'s guide topic" refer to the protocol sections under [Connect SDKs & webhooks](/hapsu/send/sdks/) and the SQL guide.',
  ];
  for (const table of tables) {
    out.push("", `## ${code(table.table)} table`, "", cell(table.description), "");
    out.push("| Column | Type | Nullable | Description |", "|---|---|---|---|");
    for (const field of table.systemColumns) out.push(catalogRow(field, true));
    for (const field of table.fields) out.push(catalogRow(field, false));
    for (const field of [...table.systemColumns, ...table.fields]) {
      if (field.enumDescriptions) {
        out.push("", `### ${code(`${table.table}.${field.name}`)} values`, "");
        out.push("| Value | Meaning |", "|---|---|");
        for (const value of field.enum ?? Object.keys(field.enumDescriptions)) {
          out.push(`| ${code(value)} | ${cell(field.enumDescriptions[value] ?? "")} |`);
        }
      }
      if (field.paths) {
        out.push("", `### ${code(`${table.table}.${field.name}`)} paths`, "");
        out.push(
          "| Path | Type | Segment | PostHog | Mixpanel | Description |",
          "|---|---|---|---|---|---|",
        );
        for (const p of field.paths) {
          const src = (s: string | null) => (s === null ? "" : cell(s));
          out.push(
            `| ${code(p.path)} | ${code(p.type)} | ${src(p.segment)} | ${src(p.posthog)} | ${src(p.mixpanel)} | ${cell(p.description)} |`,
          );
        }
      }
    }
  }
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// MCP tools (apps/mcp ToolRegistry.list())

export interface ToolListing {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly cacheTtlSeconds: number | null;
  readonly ui?: { readonly view: string };
}

type JsonSchema = {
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

function alreadyStatesDefault(description: string, value: unknown): boolean {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    new RegExp(`\\bdefault\\s+["'\`]?${escaped}["'\`]?\\b`, "i").test(description) ||
    new RegExp(`\\b["'\`]?${escaped}["'\`]?\\b[^.;]*\\(default\\)`, "i").test(description)
  );
}

/** Flattens object properties (and arrays of objects, as `name[].field`) into table rows. */
export function parameterRows(schema: JsonSchema, prefix = ""): string[] {
  const rows: string[] = [];
  const required = new Set(schema.required ?? []);
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    const full = `${prefix}${name}`;
    const desc = prop.description ?? "";
    const bound = alreadyStatesRange(desc, prop.minimum, prop.maximum) ? "" : bounds(prop);
    const def =
      prop.default !== undefined && !alreadyStatesDefault(desc, prop.default)
        ? `default ${code(JSON.stringify(prop.default))}`
        : "";
    const notes = [bound, def].filter(Boolean).join("; ");
    const description = [desc, notes ? `(${notes})` : ""].filter(Boolean).join(" ");
    rows.push(
      `| ${code(full)} | ${typeOf(prop)} | ${required.has(name) ? "yes" : "no"} | ${cell(description)} |`,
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

export function renderToolsPage(tools: readonly ToolListing[]): string {
  const out: string[] = [
    frontmatter({
      title: "MCP tools",
      description:
        "The tools hapsu-mcp offers over Remote MCP: what each one does, its input parameters, caching and MCP Apps view.",
      editUrl: false,
    }),
    NOTICE("apps/mcp/src/tools"),
    "",
    "`hapsu-mcp` offers these read-only tools to any MCP client. The descriptions below come directly from `tools/list` (the text agents receive). You can also invoke any tool from a terminal with `hapsu tool call <name>` (see the [CLI reference](/hapsu/reference/cli/)). Cached tools reuse non-empty responses for the duration shown.",
    "",
    "```bash",
    "# Example terminal call (needs CLOUDFLARE_ACCOUNT_ID, BASIN_SQL_TOKEN, and --name)",
    'hapsu tool call list_events \'{"days": 7, "limit": 10}\' --name hapsu-prod --pretty',
    "```",
    "",
    "| Tool | Cache | MCP Apps view |",
    "|---|---|---|",
    ...tools.map(
      (t) =>
        `| ${code(t.name)} | ${cacheText(t.cacheTtlSeconds)} | ${t.ui ? code(t.ui.view) : ""} |`,
    ),
  ];
  for (const tool of tools) {
    out.push("", `## ${tool.name}`, "", cell(tool.description), "");
    const facts = [`**Cache:** ${cacheText(tool.cacheTtlSeconds)}`];
    if (tool.ui) facts.push(`**MCP Apps view:** ${code(tool.ui.view)}`);
    out.push(facts.join(" · "), "");
    const rows = parameterRows(tool.inputSchema as JsonSchema);
    if (rows.length === 0) {
      out.push("No input.");
    } else {
      out.push("| Parameter | Type | Required | Description |", "|---|---|---|---|", ...rows);
    }
  }
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// CLI (packages/cli `hapsu help <command>`)

export interface CliHelp {
  readonly overview: string;
  readonly commands: readonly { readonly name: string; readonly help: string }[];
}

/** Command names from the "Commands:" block of `hapsu --help`. */
export function commandNames(overview: string): string[] {
  const block = overview.split(/\nCommands:\n/)[1]?.split(/\n\n/)[0] ?? "";
  return block
    .split("\n")
    .map((line) => /^\s{2}(\S+)\s/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

function commandSummaries(overview: string): Map<string, string> {
  const block = overview.split(/\nCommands:\n/)[1]?.split(/\n\n/)[0] ?? "";
  const map = new Map<string, string>();
  for (const line of block.split("\n")) {
    const hit = /^\s{2}(\S+)\s+(.+)$/.exec(line);
    if (hit?.[1] && hit[2]) map.set(hit[1], hit[2].trim());
  }
  return map;
}

export function renderCliPage(cli: CliHelp): string {
  const fence = (text: string) => ["```text", text.trimEnd(), "```"];
  const overview = cli.overview.replace(/^hapsu \S+: /, "hapsu: ");
  const summaries = commandSummaries(overview);
  const out: string[] = [
    frontmatter({
      title: "CLI",
      description: "Every hapsu command and option, exactly as `hapsu help <command>` prints it.",
      editUrl: false,
    }),
    NOTICE("packages/cli/src"),
    "",
    "Run commands without installing using `npx @hapsu/cli@next <command>`, or install globally with `npm install -g @hapsu/cli@next` and run `hapsu <command>`. Each section below is generated from `hapsu help <command>`.",
    "",
    "| Command | Purpose |",
    "|---|---|",
    ...cli.commands.map(
      (c) => `| [\`hapsu ${c.name}\`](#hapsu-${c.name}) | ${cell(summaries.get(c.name) ?? "")} |`,
    ),
    "",
    ...fence(overview),
  ];
  for (const command of cli.commands) {
    out.push("", `## hapsu ${command.name}`, "", ...fence(command.help));
  }
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// Loading from the code

async function loadCli(): Promise<CliHelp> {
  // main.ts reads a build-time constant; any fixed value works because the page drops it.
  (globalThis as { HAPSU_VERSION?: string }).HAPSU_VERSION = "0.0.0";
  const { main, mainHelp } = await import("../../packages/cli/src/main.ts");
  const overview = mainHelp();
  const commands: { name: string; help: string }[] = [];
  for (const name of commandNames(overview)) {
    let stdout = "";
    let stderr = "";
    const io = {
      env: {},
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      interactive: false,
      prompt: async () => "",
      readStdin: async () => "",
      now: () => new Date(0),
      sleep: async () => {},
      fetch: (async () => {
        throw new Error("no network while generating docs");
      }) as typeof fetch,
    };
    const exit = await main(["help", name], io);
    if (exit !== 0 || stderr !== "") throw new Error(`hapsu help ${name} failed: ${stderr}`);
    commands.push({ name, help: stdout });
  }
  return { overview, commands };
}

async function loadTools(): Promise<ToolListing[]> {
  const { ALL_TOOLS, ToolRegistry } = await import("../../apps/mcp/src/tools/index.ts");
  return new ToolRegistry(ALL_TOOLS).list() as ToolListing[];
}

function loadTables(): SchemaTable[] {
  return ["events", "identity_edges"].map(
    (name) =>
      JSON.parse(
        readFileSync(path.join(repoRoot, "packages/schema/tables", `${name}.json`), "utf8"),
      ) as SchemaTable,
  );
}

export async function renderReference(): Promise<Map<string, string>> {
  return new Map([
    ["cli.md", renderCliPage(await loadCli())],
    ["mcp-tools.md", renderToolsPage(await loadTools())],
    ["schema.md", renderSchemaPage(loadTables())],
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const pages = await renderReference();
  const stale: string[] = [];
  for (const [name, content] of pages) {
    const file = path.join(outDir, name);
    let current = "";
    try {
      current = readFileSync(file, "utf8");
    } catch {}
    if (current === content) continue;
    if (check) stale.push(path.relative(repoRoot, file));
    else writeFileSync(file, content);
  }
  if (stale.length > 0) {
    console.error(
      `Generated reference pages are out of date: ${stale.join(", ")}\nRun: pnpm --filter @hapsu/website generate`,
    );
    process.exit(1);
  }
  console.log(check ? "reference pages are up to date" : `wrote ${pages.size} reference pages`);
}
