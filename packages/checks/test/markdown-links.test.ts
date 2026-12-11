import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import GithubSlugger from "github-slugger";
import { describe, expect, it } from "vitest";
import { BASE, REFERENCE_PAGES, SITE_URL, SYNCED_PAGES } from "../../../website/scripts/pages.ts";
import { isHistoricalFile, markdownFiles, repoRoot } from "./repo.ts";

function plainHeading(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*_]+/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function headingSlugs(markdown: string): Set<string> {
  const slugger = new GithubSlugger();
  const slugs = new Set<string>();
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const atx = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!atx?.[2]) continue;
    slugs.add(slugger.slug(plainHeading(atx[2])));
  }
  return slugs;
}

const slugCache = new Map<string, Set<string>>();

function slugsOf(abs: string): Set<string> {
  const cached = slugCache.get(abs);
  if (cached) return cached;
  const slugs = headingSlugs(readFileSync(abs, "utf8"));
  slugCache.set(abs, slugs);
  return slugs;
}

function destinations(markdown: string): string[] {
  const found: string[] = [];
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const bare = line.replace(/`[^`]*`/g, "");
    for (const hit of bare.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (hit[1]) found.push(hit[1]);
    }
  }
  return found;
}

function isExternal(dest: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(dest);
}

const SITE_DOCS = "website/src/content/docs/";
const SITE_SLUGS: ReadonlySet<string> = new Set(
  [...SYNCED_PAGES, ...REFERENCE_PAGES].map((page) => page.slug),
);
const SITE_FILES: ReadonlySet<string> = new Set([
  "index.md",
  "llms.txt",
  "llms-small.txt",
  "llms-full.txt",
  ...[...SITE_SLUGS].map((slug) => `${slug}.md`),
]);

/**
 * A docs site page links to other pages by URL path (`/hapsu/<slug>/`), not by file. The path must
 * name a page or file the site builds; anchors are checked by the links validator in its build.
 */
function isSitePath(dest: string): boolean {
  const sitePath = dest.replace(/#.*$/, "");
  if (!sitePath.startsWith(`${BASE}/`)) return false;
  const rest = sitePath.slice(BASE.length + 1);
  if (rest === "" || SITE_FILES.has(rest)) return true;
  // Astro builds pages with `trailingSlash: "always"`.
  return rest.endsWith("/") && SITE_SLUGS.has(rest.slice(0, -1));
}

describe("internal markdown links", () => {
  it("accepts a docs site path only when the site builds it", () => {
    const rows: [string, boolean][] = [
      ["/hapsu/", true],
      ["/hapsu/send/sdks/", true],
      ["/hapsu/reference/cli/#x", true],
      ["/hapsu/start/quick-start.md", true],
      ["/hapsu/llms.txt", true],
      ["/hapsu/send/sdks", false],
      ["/hapsu/missing/", false],
      ["/hapsu/missing.md", false],
      ["/send/sdks/", false],
    ];
    for (const [dest, expected] of rows) expect(isSitePath(dest), dest).toBe(expected);
  });

  it("resolve to a file, and anchors resolve with github-slugger", () => {
    const broken: string[] = [];
    for (const rel of markdownFiles({ skipPoc: true })) {
      const abs = path.join(repoRoot, rel);
      const markdown = readFileSync(abs, "utf8");
      for (const dest of destinations(markdown)) {
        if (isExternal(dest)) {
          if (
            dest === `${SITE_URL}${BASE}` ||
            dest.startsWith(`${SITE_URL}${BASE}/`) ||
            dest.startsWith(`${SITE_URL}${BASE}#`)
          ) {
            const sitePath = dest.slice(SITE_URL.length);
            if (!isSitePath(sitePath)) broken.push(`${rel} -> ${dest}`);
          }
          continue;
        }
        if (rel.startsWith(SITE_DOCS) && dest.startsWith("/")) {
          if (!isSitePath(dest)) broken.push(`${rel} -> ${dest}`);
          continue;
        }
        const decoded = decodeURI(dest);
        const hashAt = decoded.indexOf("#");
        const filePart = hashAt === -1 ? decoded : decoded.slice(0, hashAt);
        const anchor = hashAt === -1 ? "" : decoded.slice(hashAt + 1);
        const target = filePart.length === 0 ? abs : path.resolve(path.dirname(abs), filePart);
        if (
          target === path.join(repoRoot, "docs/work-plan.md") &&
          (isHistoricalFile(rel) ||
            (rel.startsWith("docs/reviews/") && rel !== "docs/reviews/README.md"))
        )
          continue;
        if (!existsSync(target)) {
          broken.push(`${rel} -> ${dest}`);
          continue;
        }
        if (anchor.length === 0 || !/\.mdx?$/.test(target)) continue;
        const slug = decodeURIComponent(anchor);
        if (!slugsOf(target).has(slug)) broken.push(`${rel} -> ${dest}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
