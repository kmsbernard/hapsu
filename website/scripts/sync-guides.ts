/**
 * Copies the repository Markdown listed in pages.ts into src/content/docs/synced/ for the site.
 * The output is gitignored and rebuilt on every run; edit docs/guides/*.md (or README.md) instead.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SYNCED_DIR, SYNCED_PAGES, type SyncedPage } from "./pages.ts";
import { indexSource, renderPage, type SourceIndex } from "./sync-lib.ts";

const websiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = path.resolve(websiteDir, "..");
const outDir = path.join(websiteDir, "src/content/docs", SYNCED_DIR);

export function buildIndexes(
  read: (repoPath: string) => string,
  pages: readonly SyncedPage[] = SYNCED_PAGES,
): Map<string, SourceIndex> {
  const bySource = new Map<string, SyncedPage[]>();
  for (const page of pages) bySource.set(page.source, [...(bySource.get(page.source) ?? []), page]);
  const indexes = new Map<string, SourceIndex>();
  for (const [source, list] of bySource) indexes.set(source, indexSource(read(source), list));
  return indexes;
}

/** Returns file name -> content for every synced page. */
export function renderAll(): Map<string, string> {
  const read = (repoPath: string) => readFileSync(path.join(repoRoot, repoPath), "utf8");
  const indexes = buildIndexes(read);
  const files = new Map<string, string>();
  for (const [source, index] of indexes) {
    for (const range of index.ranges) {
      const content = renderPage(range, index, {
        source,
        page: range.page.slug,
        indexes,
        exists: (p) => existsSync(path.join(repoRoot, p)),
        isDirectory: (p) => statSync(path.join(repoRoot, p)).isDirectory(),
      });
      files.set(`${range.page.slug.replaceAll("/", "--")}.md`, content);
    }
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = renderAll();
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const [name, content] of files) writeFileSync(path.join(outDir, name), content);
  // Starlight serves public/favicon.svg as the favicon; the brand mark is the source.
  mkdirSync(path.join(websiteDir, "public"), { recursive: true });
  copyFileSync(
    path.join(repoRoot, "assets/brand/hapsu-mark.svg"),
    path.join(websiteDir, "public/favicon.svg"),
  );
  console.log(`synced ${files.size} pages into ${path.relative(repoRoot, outDir)}`);
}
