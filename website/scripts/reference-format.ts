/**
 * Shared Markdown formatting and punctuation-boundary splitting utilities for reference pages.
 * None of these functions rewrite or invent product facts.
 */

/** Makes text safe for one Markdown table cell. */
export function cell(text: string): string {
  return escapeAnglesOutsideCode(text.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|")).trim();
}

export function code(text: string): string {
  return `\`${text}\``;
}

/** Inline code safe inside a GFM table cell (escapes `|` so it never splits columns). */
export function codeCell(text: string): string {
  return `\`${text.replace(/\|/g, "\\|")}\``;
}

/**
 * Escapes `<tag>`-like sequences outside inline backtick spans so placeholders such as `<instance>`
 * or `<MCP_TOKEN>` render visibly instead of being parsed as raw HTML elements by CommonMark.
 */
export function escapeAnglesOutsideCode(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/<(?=[A-Za-z/!])/g, "&lt;")))
    .join("");
}

/** Formats plain prose from code/JSON for a Markdown paragraph or list item. */
export function markdownText(text: string): string {
  return escapeAnglesOutsideCode(text.replace(/\s*\n\s*/g, " ")).trim();
}

/** Counts whitespace-delimited words in a plain string. */
export function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

/** Walks `text` calling `onTopLevel(index, char)` only outside quotes, backticks, and brackets. */
function scanTopLevel(
  text: string,
  trackBrackets: boolean,
  onTopLevel: (index: number, ch: string) => boolean | undefined,
): void {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let tick = false;
  let single = false;
  let dbl = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "`" && !single && !dbl) {
      tick = !tick;
      continue;
    }
    if (tick) continue;
    if (ch === '"' && !single) {
      dbl = !dbl;
      continue;
    }
    if (ch === "'" && !dbl) {
      const prev = text[i - 1] ?? "";
      const next = text[i + 1] ?? "";
      if (!single && /[A-Za-z0-9]/.test(prev) && (/[A-Za-z]/.test(next) || prev === "s")) continue;
      single = !single;
      continue;
    }
    if (single || dbl) continue;
    if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (trackBrackets && ch === "[") bracket++;
    else if (trackBrackets && ch === "]" && bracket > 0) bracket--;
    else if (trackBrackets && ch === "{") brace++;
    else if (trackBrackets && ch === "}" && brace > 0) brace--;
    else if (paren === 0 && bracket === 0 && brace === 0 && onTopLevel(i, ch) === true) return;
  }
}

/** Splits prose into sentences outside parentheses, quotes, backticks, and abbreviations. */
export function splitSentences(text: string): string[] {
  const clean = text.replace(/\s*\n\s*/g, " ").trim();
  if (clean === "") return [];
  const sentences: string[] = [];
  let start = 0;
  scanTopLevel(clean, false, (i, ch) => {
    if ((ch !== "." && ch !== "!" && ch !== "?") || clean[i + 1] !== " ") return;
    const before = clean.slice(start, i + 1);
    if (/\b(?:e\.g|i\.e|vs|etc)\.$/i.test(before)) return;
    sentences.push(before.trim());
    start = i + 2;
    while (clean[start] === " ") start++;
  });
  const tail = clean.slice(start).trim();
  if (tail !== "") sentences.push(tail);
  return sentences;
}

/** Splits on a top-level `,` or `;` followed by space or end-of-string. */
export function splitTopLevel(text: string, sep: "," | ";"): string[] {
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(text, true, (i, ch) => {
    if (ch !== sep || (text[i + 1] !== " " && text[i + 1] !== undefined)) return;
    parts.push(text.slice(start, i).trim());
    start = i + 1;
  });
  const tail = text.slice(start).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

/** Finds the first top-level `: ` outside parentheses, quotes, and backticks, or -1. */
export function findTopLevelColon(text: string): number {
  let hit = -1;
  scanTopLevel(text, false, (i, ch) => {
    if (ch === ":" && text[i + 1] === " ") {
      hit = i;
      return true;
    }
  });
  return hit;
}

/** Strips top-level parenthetical clauses `(...)` for compact table summaries only. */
export function stripParentheticals(text: string): string {
  let out = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0) out += ch;
  }
  return out
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:])/g, "$1")
    .trim();
}
