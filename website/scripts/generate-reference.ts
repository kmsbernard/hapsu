/**
 * Generates the reference pages from the code, so the site can never drift from it:
 *
 *   src/content/docs/reference/cli.md        <- `hapsu help <command>` (packages/cli, verbatim)
 *   src/content/docs/reference/mcp-tools.md  <- tools/list of apps/mcp (ToolRegistry over ALL_TOOLS)
 *   src/content/docs/reference/schema.md     <- packages/schema/tables/*.json
 *
 * `--check` fails when a committed page differs from what the code gives.
 * `--check-html` validates the built reference HTML under `website/dist/reference/` (forbids
 * `<details>` and hidden elements, verifies smartypants is off and literal flags/JSON/SQL render).
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { cell } from "./reference-format.ts";
import { renderToolsPage, type ToolListing } from "./reference-mcp.ts";
import { renderSchemaPage, type SchemaTable } from "./reference-schema.ts";

export {
  cell,
  code,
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

// ---------------------------------------------------------------------------------------------
// CLI (verbatim `hapsu help <command>` per section, with command index table and anchors)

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
    "---",
    'title: "CLI"',
    'description: "Every hapsu command and option, exactly as `hapsu help <command>` prints it."',
    "editUrl: false",
    "---",
    "",
    "<!-- Generated from packages/cli/src by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->",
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

/**
 * Validates built HTML of the three reference pages using jsdom:
 * forbids `<details>` and hidden elements, checks smartypants did not mutate punctuation,
 * and confirms key literal flags, JSON, SQL, and safety warnings appear in the built body.
 */
export function builtReferenceHtmlProblems(pages: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [slug, html] of pages) {
    const doc = new JSDOM(html).window.document;
    const root = doc.querySelector(".sl-markdown-content");
    if (!root) {
      problems.push(`${slug}: missing .sl-markdown-content`);
      continue;
    }

    if (root.querySelector("details")) {
      problems.push(`${slug}: <details> element forbidden in reference body`);
    }
    if (root.querySelector("[hidden]")) {
      problems.push(`${slug}: [hidden] element forbidden in reference body`);
    }
    for (const el of root.querySelectorAll("[style]")) {
      const style = el.getAttribute("style") ?? "";
      if (/\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style)) {
        problems.push(`${slug}: hidden style attribute forbidden in reference body`);
      }
    }
    // Strip only Starlight's heading-anchor and code-frame screen-reader labels; forbid any other `.sr-only`.
    for (const sr of root.querySelectorAll(
      ".sl-anchor-link > .sr-only, .expressive-code .sr-only",
    )) {
      sr.remove();
    }
    if (root.querySelector(".sr-only")) {
      problems.push(`${slug}: unexpected .sr-only element in reference body`);
    }

    const bodyText = root.textContent ?? "";
    if (/\u2013[a-z-]/i.test(bodyText)) problems.push(`${slug}: en-dash before flag`);
    if (/[\u2018\u2019\u201c\u201d]/.test(bodyText)) {
      problems.push(`${slug}: curly quotation mark in reference body`);
    }
    const normalized = bodyText.replace(/\s+/g, " ");

    const requiredBySlug: Record<string, readonly string[]> = {
      cli: [
        "add --project <id> --yes -- -legacy-id",
        "--dry-run",
        "--allow-non-disposable",
        '{"protectedInstances": ["hapsu-prod"]}',
        '{"days": 7}',
        "exactly the pasted map replaces the secret",
        "any key left out of the paste stops working",
        "passing checks do not prove the paste is complete",
      ],
      "mcp-tools": [
        "time_basis = 'reset_past'",
        "distinct_id_kind IN ('user', 'anonymous', 'unknown')",
      ],
      schema: [
        "source_protocol = 'revenuecat'",
        "distinct_id_kind IN ('user', 'anonymous', 'unknown')",
        "distinct_id = '$posthog_cookieless'",
      ],
    };
    for (const lit of requiredBySlug[slug] ?? []) {
      if (!normalized.includes(lit)) problems.push(`${slug}: missing literal ${lit}`);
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
