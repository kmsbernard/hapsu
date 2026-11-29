/** Parses the JSONC Wrangler accepts: `//` and block comments, trailing commas. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(dropTrailingCommas(stripComments(text)));
}

/** Copies a string literal starting at `i` (a `"`); returns the index after it. */
function skipString(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
  return j + 1;
}

function stripComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const j = skipString(text, i);
      out += text.slice(i, j);
      i = j;
    } else if (text.startsWith("//", i)) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

function dropTrailingCommas(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const j = skipString(text, i);
      out += text.slice(i, j);
      i = j;
    } else if (text[i] === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] as string)) j++;
      if (text[j] !== "}" && text[j] !== "]") out += ",";
      i++;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}
