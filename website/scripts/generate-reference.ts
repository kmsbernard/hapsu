/**
 * Generates the reference pages from the code, so the site can never drift from it:
 *
 *   src/content/docs/reference/cli.md        <- `hapsu help <command>` (packages/cli)
 *   src/content/docs/reference/mcp-tools.md  <- tools/list of apps/mcp (ToolRegistry over ALL_TOOLS)
 *   src/content/docs/reference/schema.md     <- packages/schema/tables/*.json
 *
 * `--check` fails when a committed page differs from what the code gives.
 * `--check-html` validates the built reference HTML under `website/dist/reference/` (smartypants
 * off, literal flags/JSON/SQL, and visible `keys migrate` warnings outside closed `<details>`).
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

export async function loadCli(): Promise<CliHelp> {
  (globalThis as { HAPSU_VERSION?: string }).HAPSU_VERSION = "0.0.0";
  const { main, mainHelp } = await import("../../packages/cli/src/main.ts");
  const overview = mainHelp();
  const commands: { name: string; help: string }[] = [];
  for (const name of commandNames(overview)) {
    let stdout = "";
    let stderr = "";
    const exit = await main(["help", name], {
      env: {},
      stdout: (t: string) => {
        stdout += t;
      },
      stderr: (t: string) => {
        stderr += t;
      },
      interactive: false,
      prompt: async () => "",
      readStdin: async () => "",
      now: () => new Date(0),
      sleep: async () => {},
      fetch: (async () => {
        throw new Error("no network while generating docs");
      }) as typeof fetch,
    });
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

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&amp;/g, "&");
}

function visibleMarkdownText(html: string): string | null {
  const start = html.indexOf('class="sl-markdown-content"');
  if (start === -1) return null;
  const after = html.slice(html.indexOf(">", start) + 1);
  const end = after.indexOf("</main>");
  const body = (end === -1 ? after : after.slice(0, end))
    .replace(/<span[^>]*class="[^"]*\bsr-only\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<details(?![^>]*\bopen\b)[^>]*>([\s\S]*?)<\/details>/gi, (_m, inner: string) => {
      const summary = /<summary[^>]*>[\s\S]*?<\/summary>/i.exec(inner)?.[0] ?? "";
      return summary;
    });
  return decodeHtmlEntities(body.replace(/<[^>]+>/g, " "));
}

/** Validates built HTML of the three reference pages for literal flags/JSON/SQL and visible warnings. */
export function builtReferenceHtmlProblems(pages: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [slug, html] of pages) {
    const visibleText = visibleMarkdownText(html);
    if (visibleText === null) {
      problems.push(`${slug}: missing .sl-markdown-content`);
      continue;
    }
    if (/\u2013[a-z-]/i.test(visibleText)) problems.push(`${slug}: en-dash before flag`);
    if (/[\u2018\u2019\u201c\u201d]/.test(visibleText)) {
      problems.push(`${slug}: curly quotation mark in reference body`);
    }

    if (slug === "cli") {
      const literals = [
        "add --project <id> --yes -- -legacy-id",
        "--dry-run",
        "--allow-non-disposable",
        '{"protectedInstances": ["hapsu-prod"]}',
        '{"days": 7}',
        "exactly the pasted map replaces the secret",
        "any key left out of the paste stops working",
        "passing checks do not prove the paste is complete",
      ];
      for (const lit of literals) {
        if (!visibleText.includes(lit)) problems.push(`cli: missing visible literal ${lit}`);
      }
      for (const jsonText of ['{"protectedInstances": ["hapsu-prod"]}', '{"days": 7}']) {
        if (visibleText.includes(jsonText)) JSON.parse(jsonText);
      }
    } else if (slug === "mcp-tools") {
      for (const lit of [
        "time_basis = 'reset_past'",
        "distinct_id_kind IN ('user', 'anonymous', 'unknown')",
      ]) {
        if (!visibleText.includes(lit)) problems.push(`mcp-tools: missing literal ${lit}`);
      }
    } else if (slug === "schema") {
      for (const lit of [
        "source_protocol = 'revenuecat'",
        "distinct_id_kind IN ('user', 'anonymous', 'unknown')",
        "distinct_id = '$posthog_cookieless'",
      ]) {
        if (!visibleText.includes(lit)) problems.push(`schema: missing literal ${lit}`);
      }
    }
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check-html")) {
    const dist = path.join(websiteDir, "dist/reference");
    const htmlPages = new Map(
      ["cli", "mcp-tools", "schema"].map((slug) => [
        slug,
        readFileSync(path.join(dist, slug, "index.html"), "utf8"),
      ]),
    );
    const problems = builtReferenceHtmlProblems(htmlPages);
    if (problems.length > 0) {
      console.error(`Built reference HTML check failed:\n- ${problems.join("\n- ")}`);
      process.exit(1);
    }
    console.log("built reference HTML checks passed");
    process.exit(0);
  }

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
