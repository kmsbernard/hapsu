import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export function relPath(abs: string): string {
  return path.relative(repoRoot, abs).split(path.sep).join("/");
}

export function walk(dir: string, accept: (rel: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist" || name === ".venv") continue;
    const abs = path.join(dir, name);
    const rel = relPath(abs);
    if (rel.includes("/src/generated") || rel.startsWith("packages/schema/streams")) continue;
    // Docs site build output and its gitignored copies of docs/guides (website/scripts/sync-guides.ts).
    if (rel === "website/.astro" || rel === "website/src/content/docs/synced") continue;
    if (statSync(abs).isDirectory()) walk(abs, accept, out);
    else if (accept(rel)) out.push(rel);
  }
  return out;
}

export function markdownFiles(options: { readonly skipPoc: boolean }): string[] {
  return walk(repoRoot, (rel) => {
    if (!/\.mdx?$/.test(rel)) return false;
    if (options.skipPoc && (rel.startsWith("poc/") || rel.includes("/poc/"))) return false;
    return true;
  });
}

/** Brief amendment rows, checkpoints, completed work, and PoC reports. */
export function isHistoricalFile(rel: string): boolean {
  return (
    rel.startsWith("poc/") ||
    rel.startsWith("docs/checkpoints/") ||
    rel === "docs/completed-work.md"
  );
}

export function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];
    if (ch === "\\" && next === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch ?? "";
  }
  cells.push(current.trim());
  return cells;
}

export function withoutFences(markdown: string): string {
  return markdown
    .split(/^(?:`{3,}|~{3,}).*$/m)
    .filter((_, index) => index % 2 === 0)
    .join("\n");
}
