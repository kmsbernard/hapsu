/**
 * Generates the reference pages from the code, so the site can never drift from it:
 *
 *   src/content/docs/reference/cli.md        <- `hapsu help <command>` (packages/cli)
 *   src/content/docs/reference/mcp-tools.md  <- tools/list of apps/mcp (ToolRegistry over ALL_TOOLS)
 *   src/content/docs/reference/schema.md     <- packages/schema/tables/*.json
 *
 * Cross-links inside pages that target underscore-containing headings (such as `run_sql` or
 * `events.distinct_id`) use site paths (`/hapsu/reference/...#<slug>`) rather than `#<slug>` so
 * `packages/checks/test/markdown-links.test.ts` (which strips underscores GitHub-style) and
 * `starlight-links-validator` (which checks Starlight's exact heading IDs) both validate them.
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
import { type CliHelp, commandNames, renderCliPage } from "./reference-cli.ts";
import { renderToolsPage, type ToolListing } from "./reference-mcp.ts";
import { renderSchemaPage, type SchemaTable } from "./reference-schema.ts";

export {
  type CliBlock,
  type CliHelp,
  commandNames,
  extractOptionDefault,
  type KeyValueEntry,
  parseCliHelp,
  parseTwoColumnList,
  renderCliPage,
} from "./reference-cli.ts";
export {
  cell,
  code,
  codeCell,
  escapeAnglesOutsideCode,
  findTopLevelColon,
  markdownText,
  splitSentences,
  splitTopLevel,
  stripParentheticals,
  wordCount,
} from "./reference-format.ts";
export {
  formatToolDescription,
  type JsonSchema,
  parameterRows,
  renderToolsPage,
  summarizeToolDescription,
  type ToolListing,
  typeOf,
} from "./reference-mcp.ts";
export {
  formatSchemaDescription,
  linkGuideTopic,
  needsDetailSection,
  renderSchemaPage,
  type SchemaField,
  type SchemaPath,
  type SchemaTable,
  summarizeSchemaField,
} from "./reference-schema.ts";

const websiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(websiteDir, "..");
const outDir = path.join(websiteDir, "src/content/docs/reference");

// ---------------------------------------------------------------------------------------------
// Loading from the code

export async function loadCli(): Promise<CliHelp> {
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

export async function loadTools(): Promise<ToolListing[]> {
  const { ALL_TOOLS, ToolRegistry } = await import("../../apps/mcp/src/tools/index.ts");
  return new ToolRegistry(ALL_TOOLS).list() as ToolListing[];
}

export function loadTables(): SchemaTable[] {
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
