/**
 * What the engine comparison (basin.ts) needs to know about a query's outermost SELECT: its output
 * columns, which of them are `approx_distinct` estimates, its sort keys and its LIMIT.
 *
 * This is not a SQL parser. Whatever it does not recognize comes back as unknown (`null`), and the
 * comparison is then exact: an unreadable query is never compared more loosely.
 */

/** Stands for a character inside a string, a quoted name or parentheses. */
const HIDDEN = "\u0000";

export interface SqlShape {
  /** Output columns in order; null when they cannot be listed (`SELECT *`). */
  readonly columns: readonly { readonly name: string | null; readonly approx: boolean }[] | null;
  /** Output column index of each ORDER BY key; null without an ORDER BY or if a key is no output column. */
  readonly orderBy: readonly number[] | null;
  readonly limit: number | null;
  /** The statement without its LIMIT; null when it has none. */
  readonly withoutLimit: string | null;
}

const UNKNOWN: SqlShape = { columns: null, orderBy: null, limit: null, withoutLimit: null };

/**
 * `clean`: the SQL with comments blanked. `mask`: the same with everything inside quotes and
 * parentheses hidden, so only top-level keywords and commas are left. Offsets stay equal.
 */
function scan(sql: string): { clean: string; mask: string } | null {
  let clean = "";
  let mask = "";
  let depth = 0;
  for (let i = 0; i < sql.length; ) {
    const c = sql[i] as string;
    if (sql.startsWith("--", i) || sql.startsWith("/*", i)) {
      const block = c === "/";
      const found = sql.indexOf(block ? "*/" : "\n", i);
      if (block && found === -1) return null;
      const end = found === -1 ? sql.length : found + (block ? 2 : 0);
      clean += " ".repeat(end - i);
      mask += " ".repeat(end - i);
      i = end;
    } else if (c === "'" || c === '"') {
      const close = sql.indexOf(c, i + 1);
      if (close === -1) return null;
      clean += sql.slice(i, close + 1);
      mask += depth > 0 ? HIDDEN.repeat(close + 1 - i) : `${c}${HIDDEN.repeat(close - i - 1)}${c}`;
      i = close + 1;
    } else {
      if (c === ")") depth--;
      if (depth < 0) return null;
      clean += c;
      mask += depth > 0 ? HIDDEN : c;
      if (c === "(") depth++;
      i++;
    }
  }
  return depth === 0 ? { clean, mask } : null;
}

/** Top-level comma-separated items of `[from, to)`. */
function items(text: { clean: string; mask: string }, from: number, to: number) {
  const out: { clean: string; mask: string }[] = [];
  let start = from;
  for (let i = from; i <= to; i++) {
    if (i < to && text.mask[i] !== ",") continue;
    const raw = text.mask.slice(start, i);
    const lead = raw.length - raw.trimStart().length;
    const end = start + raw.trimEnd().length;
    out.push({
      clean: text.clean.slice(start + lead, Math.max(start + lead, end)),
      mask: text.mask.slice(start + lead, Math.max(start + lead, end)),
    });
    start = i + 1;
  }
  return out;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** A column is an estimate only when it is the bare `approx_distinct(...)` call, not a sum or ratio. */
const APPROX =
  /^approx_distinct\s*\(\0*\)(\s*FILTER\s*\(\0*\))?(\s+(AS\s+)?([A-Za-z_]\w*|"\0*"))?$/i;

function column(item: { clean: string; mask: string }) {
  const alias =
    /\s+AS\s+([A-Za-z_]\w*)$/i.exec(item.mask) ?? /(?<=\))\s+([A-Za-z_]\w*)$/.exec(item.mask);
  const bare = /^(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)$/.exec(item.mask);
  return {
    name: (alias?.[1] ?? bare?.[1])?.toLowerCase() ?? null,
    expression: squash(alias ? item.clean.slice(0, alias.index) : item.clean),
    approx: APPROX.test(item.mask),
  };
}

export function sqlShape(sql: string): SqlShape {
  const text = scan(sql);
  if (!text) return UNKNOWN;
  const { mask } = text;
  const at = (re: RegExp) => [...mask.matchAll(re)];
  // A top-level set operation has several SELECTs: its columns and order are not read here.
  const selects = at(/\bSELECT\b(\s+(DISTINCT|ALL)\b)?/gi);
  const select = selects[0];
  if (selects.length !== 1 || !select || /^\s*EXPLAIN\b/i.test(mask)) return UNKNOWN;
  const bodyStart = select.index + select[0].length;
  const order = at(/\bORDER\s+BY\b/gi).at(-1);
  const limitMatch = /\bLIMIT\s+(\d+)\s*$/i.exec(mask);
  const limitAt = limitMatch?.index ?? mask.length;

  const from = at(/(?<!\bDISTINCT\s+)\bFROM\b/gi).find((m) => m.index > bodyStart);
  const listed = items(text, bodyStart, from?.index ?? order?.index ?? limitAt);
  const star = listed.some((item) => item.mask === "" || /(^|\.)\*/.test(item.mask));
  const columns = star ? null : listed.map(column);

  let orderBy: number[] | null = null;
  if (columns && order) {
    const keys = items(text, order.index + order[0].length, limitAt).map(({ clean }) => {
      const key = squash(
        clean.replace(/\s+NULLS\s+(FIRST|LAST)\s*$/i, "").replace(/\s+(ASC|DESC)\s*$/i, ""),
      );
      if (/^\d+$/.test(key)) return Number(key) <= columns.length ? Number(key) - 1 : -1;
      const matches = (test: (c: ReturnType<typeof column>) => boolean) =>
        columns.flatMap((c, i) => (test(c) ? [i] : []));
      const named = matches((c) => c.name === key.toLowerCase());
      const found = named.length > 0 ? named : matches((c) => c.expression === key);
      return found.length === 1 ? (found[0] as number) : -1;
    });
    if (keys.every((k) => k >= 0)) orderBy = keys;
  }
  return {
    columns: columns?.map(({ name, approx }) => ({ name, approx })) ?? null,
    orderBy,
    limit: limitMatch ? Number(limitMatch[1]) : null,
    withoutLimit: limitMatch ? sql.slice(0, limitAt).trimEnd() : null,
  };
}
