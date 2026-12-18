/**
 * Shared Markdown formatting and text-splitting utilities for the generated reference pages.
 *
 * Every function here only reshapes whitespace, escapes Markdown/HTML hazards, or splits prose
 * along existing punctuation boundaries; none of them rewrite or invent product facts.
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

/**
 * Splits prose into sentences while respecting parentheses, single/double quotes, backticks,
 * dotted paths (`data.next_before`), decimals (`36.9`), and abbreviations (`e.g. `, `i.e. `).
 */
export function splitSentences(text: string): string[] {
  const clean = text.replace(/\s*\n\s*/g, " ").trim();
  if (clean === "") return [];

  const sentences: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let inBacktick = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i] ?? "";
    if (ch === "`" && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      // Ignore apostrophes inside words like "client's" or "tables'".
      const prev = clean[i - 1] ?? "";
      const next = clean[i + 1] ?? "";
      if (!inSingle && /[A-Za-z0-9]/.test(prev) && (/[A-Za-z]/.test(next) || prev === "s")) {
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;

    if ((ch === "." || ch === "!" || ch === "?") && clean[i + 1] === " ") {
      const before = clean.slice(start, i + 1);
      if (/\b(?:e\.g|i\.e|vs|etc)\.$/i.test(before)) continue;
      // Do not split after a version-like or decimal fragment (unlikely with trailing space, but safe).
      sentences.push(before.trim());
      let next = i + 1;
      while (clean[next] === " ") next++;
      start = next;
      i = next - 1;
    }
  }
  const tail = clean.slice(start).trim();
  if (tail !== "") sentences.push(tail);
  return sentences;
}

/**
 * Splits a string on a single-character separator (`,` or `;`) only at top level (outside
 * parentheses, quotes, and backticks).
 */
export function splitTopLevel(text: string, sep: "," | ";"): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inBacktick = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "`" && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      const prev = text[i - 1] ?? "";
      const next = text[i + 1] ?? "";
      if (!inSingle && /[A-Za-z0-9]/.test(prev) && (/[A-Za-z]/.test(next) || prev === "s")) {
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;

    if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      ch === sep &&
      (text[i + 1] === " " || text[i + 1] === undefined)
    ) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

/**
 * Finds the first top-level colon (`:` followed by space) outside parentheses, quotes, and backticks.
 * Returns -1 if none exists.
 */
export function findTopLevelColon(text: string): number {
  let parenDepth = 0;
  let inBacktick = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "`" && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      const prev = text[i - 1] ?? "";
      const next = text[i + 1] ?? "";
      if (!inSingle && /[A-Za-z0-9]/.test(prev) && (/[A-Za-z]/.test(next) || prev === "s")) {
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (parenDepth === 0 && ch === ":" && text[i + 1] === " ") {
      return i;
    }
  }
  return -1;
}

/** Strips top-level parenthetical clauses `(...)` for compact table summaries only. */
export function stripParentheticals(text: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0) out += ch;
  }
  return out
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:])/g, "$1")
    .trim();
}
