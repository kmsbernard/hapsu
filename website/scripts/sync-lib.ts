/**
 * Pure functions behind `sync-guides.ts`: cut a repository Markdown file into site pages,
 * rewrite its links for the site, and turn GitHub alerts into Starlight asides.
 *
 * Decisions the plan did not spell out:
 * - Anchors are matched with github-slugger on the heading's plain text, the same way GitHub and
 *   Astro build heading ids. Slugs are recomputed per page, because a repeated heading gets a
 *   numeric suffix that depends on what came before it in the same document.
 * - A link to a synced file without an anchor goes to the page that starts at the top of the file.
 *   If no page does (README.md), or the anchor is in a part that is not on the site, the link goes
 *   to the file on GitHub, with the anchor kept.
 * - A link to any other repository path goes to GitHub: `tree/` for a directory, `blob/` otherwise,
 *   `raw.githubusercontent.com` for an image. Absolute and external links are left alone.
 * - Relative `href=`/`src=` in raw HTML is not rewritten. It fails the sync instead, so it can
 *   never ship as a broken link.
 */

import path from "node:path";
import GithubSlugger from "github-slugger";
import { BASE, REPO_URL, SITE_URL, type SyncedPage } from "./pages.ts";

const RAW_URL = "https://raw.githubusercontent.com/kmsbernard/hapsu/main";
/** Indent, fence run and the rest of the line. A backtick fence has no backtick in its info string. */
const FENCE = /^(\s*)(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
/**
 * An attribute that loads or links a relative URL: quoted or unquoted, with optional whitespace
 * around `=`. Attributes are matched without their tag, because a tag can span lines.
 * U+E000 marks inline code masked by rewriteLinks.
 */
const RELATIVE_ATTRIBUTE =
  /(?:^|\s)(?:href|src|srcset)\s*=\s*(?:["']|(?=[^\s"'=<>`\uE000]))(?![a-z][a-z0-9+.-]*:|\/\/|#)/i;

export interface Heading {
  /** 0-based line number in the source file. */
  readonly line: number;
  readonly level: number;
  readonly text: string;
  /** Slug in the whole source file (how GitHub and the source's own links name it). */
  readonly sourceSlug: string;
}

export interface PageRange {
  readonly page: SyncedPage;
  /** First line of the page body (0-based, inclusive). */
  readonly start: number;
  /** End line (exclusive). */
  readonly end: number;
}

export interface SourceIndex {
  readonly lines: readonly string[];
  readonly headings: readonly Heading[];
  readonly ranges: readonly PageRange[];
  /** sourceSlug -> { page slug, slug of that heading on its page } */
  readonly anchors: ReadonlyMap<string, { readonly page: string; readonly anchor: string }>;
}

export function plainHeading(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*_]+/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

/**
 * Heading text as the site renders it, which is what Starlight slugs. Unlike plainHeading
 * (GitHub's anchors, as packages/checks reads them), underscores inside code stay.
 */
export function siteHeading(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split(/(`[^`]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part.slice(1, -1)
        : part
            .replace(/\*+/g, "")
            .replace(/(^|[^\w])_+|_+(?=[^\w]|$)/g, "$1")
            .replace(/<[^>]+>/g, ""),
    )
    .join("")
    .trim();
}

/**
 * Marks every line inside a fenced code block (fence lines included).
 *
 * As in CommonMark, a block closes only on a run of the same character that is at least as long as
 * the opening run, has nothing but whitespace after it, and is indented at most 3 spaces. That
 * limit is relative to the enclosing list item, which is not tracked here: a fence opened deeper
 * than 3 spaces is taken to sit in a list item, and its limit counts from its own indent.
 */
export function fencedLines(lines: readonly string[]): boolean[] {
  let open: { readonly char: string; readonly length: number; readonly maxIndent: number } | null =
    null;
  return lines.map((line) => {
    const [, indent = "", run = "", rest = ""] = FENCE.exec(line) ?? [];
    if (open === null) {
      if (run === "") return false;
      open = {
        char: run.charAt(0),
        length: run.length,
        maxIndent: indent.length > 3 ? indent.length + 3 : 3,
      };
      return true;
    }
    if (
      run.startsWith(open.char) &&
      run.length >= open.length &&
      indent.length <= open.maxIndent &&
      rest.trim() === ""
    ) {
      open = null;
    }
    return true;
  });
}

export function headingsOf(lines: readonly string[]): Heading[] {
  const fenced = fencedLines(lines);
  const slugger = new GithubSlugger();
  const out: Heading[] = [];
  lines.forEach((line, i) => {
    if (fenced[i]) return;
    const atx = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!atx?.[1] || !atx[2]) return;
    out.push({
      line: i,
      level: atx[1].length,
      text: atx[2],
      sourceSlug: slugger.slug(plainHeading(atx[2])),
    });
  });
  return out;
}

function lineOf(lines: readonly string[], fenced: readonly boolean[], text: string, what: string) {
  const hits = lines.flatMap((line, i) => (!fenced[i] && line === text ? [i] : []));
  if (hits.length !== 1) {
    throw new Error(`${what}: expected exactly one line "${text}", found ${hits.length}`);
  }
  return hits[0] as number;
}

/** Splits one source file into the line ranges of its pages and maps every anchor to its page. */
export function indexSource(markdown: string, pages: readonly SyncedPage[]): SourceIndex {
  const lines = markdown.split("\n");
  const fenced = fencedLines(lines);
  const headings = headingsOf(lines);
  const h1 = headings.find((h) => h.level === 1);
  const ranges = pages.map((page) => {
    const start =
      page.from === undefined
        ? (h1?.line ?? -1) + 1
        : lineOf(lines, fenced, page.from, `${page.slug} from`);
    const end =
      page.until === undefined
        ? lines.length
        : lineOf(lines, fenced, page.until, `${page.slug} until`);
    if (end <= start) throw new Error(`${page.slug}: "until" comes before "from"`);
    return { page, start, end };
  });
  const anchors = new Map<string, { page: string; anchor: string }>();
  for (const range of ranges) {
    const slugger = new GithubSlugger();
    for (const h of headings) {
      if (h.line < range.start || h.line >= range.end) continue;
      if (range.page.dropFirstHeading && h.line === range.start) {
        anchors.set(h.sourceSlug, { page: range.page.slug, anchor: "" });
        continue;
      }
      anchors.set(h.sourceSlug, {
        page: range.page.slug,
        anchor: slugger.slug(siteHeading(h.text)),
      });
    }
  }
  return { lines, headings, ranges, anchors };
}

export interface LinkContext {
  /** Repository-relative source of the page being written. */
  readonly source: string;
  /** Slug of the page being written. */
  readonly page: string;
  readonly indexes: ReadonlyMap<string, SourceIndex>;
  /** True when the repository path is a directory. */
  readonly isDirectory: (repoPath: string) => boolean;
  /** True when the repository path exists. */
  readonly exists: (repoPath: string) => boolean;
}

function isExternal(dest: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(dest);
}

function isImage(repoPath: string): boolean {
  return /\.(?:png|jpe?g|gif|svg|webp|avif)$/i.test(repoPath);
}

/** Rewrites one link destination written in `ctx.source` for the site. */
export function rewriteDestination(dest: string, ctx: LinkContext, image = false): string {
  if (dest.startsWith(`${SITE_URL}${BASE}/`)) return dest.slice(SITE_URL.length);
  if (isExternal(dest)) return dest;
  const hashAt = dest.indexOf("#");
  const filePart = hashAt === -1 ? dest : dest.slice(0, hashAt);
  const anchor = hashAt === -1 ? "" : decodeURIComponent(dest.slice(hashAt + 1));
  const target =
    filePart === ""
      ? ctx.source
      : path.posix.normalize(path.posix.join(path.posix.dirname(ctx.source), decodeURI(filePart)));
  if (target.startsWith("../"))
    throw new Error(`${ctx.source}: link leaves the repository: ${dest}`);
  const repoPath = target.replace(/\/$/, "");

  const index = ctx.indexes.get(repoPath);
  if (index && !image) {
    if (anchor === "") {
      const top = index.ranges.find((r) => r.page.from === undefined);
      if (top) return top.page.slug === ctx.page ? "#_top" : `${BASE}/${top.page.slug}/`;
    } else {
      const hit = index.anchors.get(anchor);
      if (hit) {
        if (hit.anchor === "") return hit.page === ctx.page ? "#_top" : `${BASE}/${hit.page}/`;
        return hit.page === ctx.page ? `#${hit.anchor}` : `${BASE}/${hit.page}/#${hit.anchor}`;
      }
      if (!index.headings.some((h) => h.sourceSlug === anchor)) {
        throw new Error(`${ctx.source}: no heading for anchor in ${dest}`);
      }
    }
  }

  if (!ctx.exists(repoPath)) throw new Error(`${ctx.source}: link target does not exist: ${dest}`);
  if (image || isImage(repoPath)) return `${RAW_URL}/${repoPath}`;
  const kind = ctx.isDirectory(repoPath) ? "tree" : "blob";
  return `${REPO_URL}/${kind}/main/${repoPath}${anchor ? `#${anchor}` : ""}`;
}

/**
 * Rewrites `](dest)` link and image destinations outside code fences and inline code.
 * Inline code is masked first, so a link whose text holds code (`[`x`](x.md)`) is still found.
 */
export function rewriteLinks(lines: readonly string[], ctx: LinkContext): string[] {
  const fenced = fencedLines(lines);
  return lines.map((line, i) => {
    if (fenced[i]) return line;
    const spans: string[] = [];
    const masked = line.replace(/`+[^`]*`+/g, (span) => `\uE000${spans.push(span) - 1}\uE000`);
    if (RELATIVE_ATTRIBUTE.test(masked)) {
      throw new Error(`${ctx.source}:${i + 1}: relative URL in raw HTML is not supported`);
    }
    return masked
      .replace(
        /(!?)\[((?:[^\]]|\][^(])*)\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g,
        (_m, bang: string, text: string, dest: string, title: string) =>
          `${bang}[${text}](${rewriteDestination(dest, ctx, bang === "!")}${title})`,
      )
      .replace(/\uE000(\d+)\uE000/g, (_m, n: string) => spans[Number(n)] ?? "");
  });
}

const ALERTS: Readonly<Record<string, string>> = {
  NOTE: ":::note",
  TIP: ":::tip",
  IMPORTANT: ":::caution[Important]",
  WARNING: ":::caution",
  CAUTION: ":::danger",
};

/** Turns GitHub alerts (`> [!NOTE]` blockquotes) into Starlight asides. */
export function convertAlerts(lines: readonly string[]): string[] {
  const fenced = fencedLines(lines);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const kind = fenced[i] ? undefined : /^>\s*\[!(\w+)\]\s*$/.exec(line)?.[1];
    if (!kind) {
      out.push(line);
      continue;
    }
    const open = ALERTS[kind];
    if (!open) throw new Error(`unknown GitHub alert type: ${kind}`);
    out.push(open);
    while (i + 1 < lines.length && /^>/.test(lines[i + 1] ?? "")) {
      i++;
      out.push((lines[i] ?? "").replace(/^> ?/, ""));
    }
    out.push(":::");
  }
  return out;
}

export function frontmatter(fields: Readonly<Record<string, string | false>>): string {
  const body = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value === false ? "false" : JSON.stringify(value)}`)
    .join("\n");
  return `---\n${body}\n---\n`;
}

function promoteAtxHeadings(lines: readonly string[]): string[] {
  const fenced = fencedLines(lines);
  return lines.map((line, i) => {
    if (fenced[i]) return line;
    return line.replace(
      /^(#{3,6})(\s+)/,
      (_m, hashes: string, space: string) => `${hashes.slice(1)}${space}`,
    );
  });
}

/** Builds the Markdown file for one synced page. */
export function renderPage(range: PageRange, index: SourceIndex, ctx: LinkContext): string {
  const start = range.page.dropFirstHeading ? range.start + 1 : range.start;
  let body = index.lines.slice(start, range.end);
  while (body.length > 0 && (body[0] ?? "").trim() === "") body.shift();
  while (body.length > 0 && /^(?:\s*|---)$/.test(body.at(-1) ?? "")) body.pop();
  if (range.page.promoteHeadings) body = promoteAtxHeadings(body);
  const content = convertAlerts(rewriteLinks(body, ctx));
  return `${frontmatter({
    title: range.page.title,
    description: range.page.description,
    slug: range.page.slug,
    editUrl: `${REPO_URL}/edit/main/${range.page.source}`,
  })}
<!-- Generated from ${range.page.source} by website/scripts/sync-guides.ts. Edit the source, not this file. -->

${content.join("\n")}
`;
}
