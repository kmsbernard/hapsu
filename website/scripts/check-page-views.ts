/**
 * Checks the built site against the page view switch (issue #250); runs after `astro build`.
 *
 * - Counting off (no HAPSU_DOCS_INGEST_URL / HAPSU_DOCS_WRITE_KEY): no page has the counter,
 *   the note or its script, and no file in dist/ holds the SDK. This is what local and pull
 *   request builds produce, so CI's docs build proves they send nothing.
 * - Counting on: every page has exactly one counter for the configured instance, the visible
 *   note, and the script that loads it.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE_VIEW_NOTE, type PageViewConfig, pageViewConfig } from "../src/page-views/config.ts";

const COUNTER_ATTR = "data-hapsu-page-views";
const SCRIPT_NAME = "PageViewFooter";
/** Strings only the bundled posthog-js contains (its cookieless sentinel and storage probe). */
const SDK_MARKERS = ["$posthog_cookieless", "__mplssupport__"];

/** Problems found in the built files (path relative to dist/ -> content); empty when the build is right. */
export function pageViewProblems(
  files: ReadonlyMap<string, string>,
  config: PageViewConfig | null,
): string[] {
  const problems: string[] = [];
  const pages = [...files.keys()].filter((file) => file.endsWith(".html"));
  if (pages.length === 0) problems.push("no HTML page in the build");
  if (config === null) {
    for (const [file, text] of files) {
      if (file.includes(SCRIPT_NAME))
        problems.push(`${file}: page view script built while counting is off`);
      if (text.includes(COUNTER_ATTR))
        problems.push(`${file}: page view counter present while counting is off`);
      if (file.endsWith(".html") && text.includes(PAGE_VIEW_NOTE.slice(0, 40))) {
        problems.push(`${file}: page view note present while counting is off`);
      }
      if (file.endsWith(".js") && SDK_MARKERS.some((marker) => text.includes(marker))) {
        problems.push(`${file}: analytics SDK bundled while counting is off`);
      }
    }
    return problems;
  }
  for (const file of pages) {
    const text = files.get(file) ?? "";
    const counters = text.split(`${COUNTER_ATTR} `).length - 1;
    if (counters !== 1) problems.push(`${file}: ${counters} page view counters, expected 1`);
    if (!text.includes(`data-ingest-url="${config.ingestUrl}"`)) {
      problems.push(`${file}: counter does not point at ${config.ingestUrl}`);
    }
    if (!text.includes(PAGE_VIEW_NOTE)) problems.push(`${file}: page view note missing`);
    if (!new RegExp(`<script type="module" src="[^"]*${SCRIPT_NAME}[^"]*"`).test(text)) {
      problems.push(`${file}: page view script missing`);
    }
  }
  return problems;
}

function readTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(html|js)$/.test(entry.name)) continue;
    const full = path.join(entry.parentPath, entry.name);
    files.set(path.relative(root, full), readFileSync(full, "utf8"));
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
  const config = pageViewConfig(process.env);
  const problems = pageViewProblems(readTree(dist), config);
  if (problems.length > 0) {
    console.error(`page view check failed:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(
    config
      ? `page view check: every page counts views for ${config.ingestUrl}`
      : "page view check: counting is off, no page loads an analytics SDK",
  );
}
