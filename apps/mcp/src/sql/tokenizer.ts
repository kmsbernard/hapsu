/**
 * Tokenizer for the SQL subset the guard accepts.
 *
 * It fails closed: any lexical construct whose meaning could differ between this tokenizer and
 * the query engine (backslash escapes, nested block comments, dollar quoting, backticks,
 * placeholders, non-ASCII outside literals) is rejected instead of guessed at. A disagreement
 * about where a string or comment ends is the classic way to smuggle a predicate past a filter.
 */

export type TokenKind = "word" | "quoted" | "string" | "number" | "op" | "eof";

export const MAX_SQL_TOKENS = 4000;
export const MAX_SQL_DEPTH = 64;

export interface Token {
  readonly kind: TokenKind;
  /**
   * Normalized text. Unquoted words are lowercased (DataFusion folds unquoted identifiers to
   * lowercase); quoted identifiers keep their exact text without quotes; strings keep their
   * value without quotes.
   */
  readonly value: string;
  /** Offset of the first character in the source. */
  readonly start: number;
  /** Offset just past the last character in the source. */
  readonly end: number;
}

export class SqlSyntaxError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
    this.name = "SqlSyntaxError";
  }
}

// Longest first, so "<=" wins over "<".
const OPERATORS = ["<>", "!=", "<=", ">=", "||", "::", "=", "<", ">", "+", "-", "*", "/", "%"];
const PUNCTUATION = new Set(["(", ")", ",", ".", ";"]);

const isWordStart = (c: string) => /[A-Za-z_]/.test(c);
const isWordPart = (c: string) => /[A-Za-z0-9_]/.test(c);
const isDigit = (c: string) => c >= "0" && c <= "9";

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;
  let nesting = 0;

  while (i < n) {
    const c = sql.charAt(i);

    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      i++;
      continue;
    }

    // Line comment.
    if (c === "-" && sql.charAt(i + 1) === "-") {
      while (i < n && sql.charAt(i) !== "\n" && sql.charAt(i) !== "\r") i++;
      continue;
    }

    // Block comment. Engines disagree on nesting, so a nested opener is rejected outright.
    if (c === "/" && sql.charAt(i + 1) === "*") {
      const start = i;
      i += 2;
      for (;;) {
        if (i >= n) throw new SqlSyntaxError("unterminated block comment", start);
        if (sql.charAt(i) === "/" && sql.charAt(i + 1) === "*") {
          throw new SqlSyntaxError("nested block comments are not allowed", i);
        }
        if (sql.charAt(i) === "*" && sql.charAt(i + 1) === "/") {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }

    if (tokens.length >= MAX_SQL_TOKENS) {
      throw new SqlSyntaxError(`SQL exceeds ${MAX_SQL_TOKENS} tokens`, i);
    }

    // String literal: '' is the only escape. A backslash is rejected because some dialects
    // treat it as an escape character and others do not.
    if (c === "'") {
      const start = i;
      let value = "";
      i++;
      for (;;) {
        if (i >= n) throw new SqlSyntaxError("unterminated string literal", start);
        const ch = sql.charAt(i);
        if (ch === "\\") {
          throw new SqlSyntaxError("backslashes are not allowed in string literals", i);
        }
        if (ch === "'") {
          if (sql.charAt(i + 1) === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += ch;
        i++;
      }
      tokens.push({ kind: "string", value, start, end: i });
      continue;
    }

    // Quoted identifier: "" is the only escape.
    if (c === '"') {
      const start = i;
      let value = "";
      i++;
      for (;;) {
        if (i >= n) throw new SqlSyntaxError("unterminated quoted identifier", start);
        const ch = sql.charAt(i);
        if (ch === '"') {
          if (sql.charAt(i + 1) === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += ch;
        i++;
      }
      if (value === "") throw new SqlSyntaxError("empty quoted identifier", start);
      tokens.push({ kind: "quoted", value, start, end: i });
      continue;
    }

    if (isDigit(c) || (c === "." && isDigit(sql.charAt(i + 1)))) {
      const start = i;
      while (i < n && isDigit(sql.charAt(i))) i++;
      if (sql.charAt(i) === ".") {
        i++;
        while (i < n && isDigit(sql.charAt(i))) i++;
      }
      if (sql.charAt(i) === "e" || sql.charAt(i) === "E") {
        let j = i + 1;
        if (sql.charAt(j) === "+" || sql.charAt(j) === "-") j++;
        if (!isDigit(sql.charAt(j))) throw new SqlSyntaxError("malformed number", start);
        i = j;
        while (i < n && isDigit(sql.charAt(i))) i++;
      }
      // "1abc" or "0x10": a number glued to a word is not something we want to interpret.
      if (i < n && isWordPart(sql.charAt(i))) throw new SqlSyntaxError("malformed number", start);
      tokens.push({ kind: "number", value: sql.slice(start, i), start, end: i });
      continue;
    }

    if (isWordStart(c)) {
      const start = i;
      while (i < n && isWordPart(sql.charAt(i))) i++;
      tokens.push({ kind: "word", value: sql.slice(start, i).toLowerCase(), start, end: i });
      continue;
    }

    if (PUNCTUATION.has(c)) {
      if (c === "(" && ++nesting > MAX_SQL_DEPTH) {
        throw new SqlSyntaxError(`SQL nesting exceeds ${MAX_SQL_DEPTH}`, i);
      }
      if (c === ")") nesting--;
      tokens.push({ kind: "op", value: c, start: i, end: i + 1 });
      i++;
      continue;
    }

    const op = OPERATORS.find((o) => sql.startsWith(o, i));
    if (op) {
      tokens.push({ kind: "op", value: op, start: i, end: i + op.length });
      i += op.length;
      continue;
    }

    throw new SqlSyntaxError(`unexpected character ${JSON.stringify(c)}`, i);
  }

  tokens.push({ kind: "eof", value: "", start: n, end: n });
  return tokens;
}
