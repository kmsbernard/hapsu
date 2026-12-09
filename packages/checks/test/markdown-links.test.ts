import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import GithubSlugger from "github-slugger";
import { describe, expect, it } from "vitest";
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

describe("internal markdown links", () => {
  it("resolve to a file, and anchors resolve with github-slugger", () => {
    const broken: string[] = [];
    for (const rel of markdownFiles({ skipPoc: true })) {
      const abs = path.join(repoRoot, rel);
      const markdown = readFileSync(abs, "utf8");
      for (const dest of destinations(markdown)) {
        if (isExternal(dest)) continue;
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
        if (anchor.length === 0 || !target.endsWith(".md")) continue;
        const slug = decodeURIComponent(anchor);
        if (!slugsOf(target).has(slug)) broken.push(`${rel} -> ${dest}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
