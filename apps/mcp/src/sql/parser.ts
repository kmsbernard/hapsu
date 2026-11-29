/**
 * Recursive-descent parser for the read-only SELECT subset agents may run.
 *
 * The grammar is deliberately narrower than the engine's. Anything outside it is a syntax
 * error, which the guard turns into a rejection: for a security filter, "I do not understand
 * this query" must mean "no". Supported: WITH (non-recursive), SELECT [DISTINCT], FROM with
 * tables, derived tables and INNER/LEFT/RIGHT/FULL/CROSS joins, WHERE, GROUP BY, HAVING,
 * QUALIFY, UNION/INTERSECT/EXCEPT, ORDER BY, LIMIT, OFFSET, and the usual expressions
 * (functions, window functions, CASE, CAST, ::, IN, BETWEEN, LIKE, IS, EXISTS, subqueries,
 * typed literals, INTERVAL).
 */

import {
  MAX_SQL_DEPTH,
  MAX_SQL_TOKENS,
  SqlSyntaxError,
  type Token,
  tokenize,
} from "./tokenizer.ts";

export { SqlSyntaxError };

export interface Query {
  readonly kind: "query";
  readonly ctes: readonly Cte[];
  readonly body: SetExpr;
  readonly orderBy: readonly Expr[];
  readonly limit?: Token;
  readonly offset?: { readonly keyword: Token; readonly value: Token };
}

export interface Cte {
  readonly name: string;
  readonly query: Query;
}

export type SetExpr =
  | Select
  | { readonly kind: "setop"; readonly left: SetExpr; readonly right: SetExpr }
  | { readonly kind: "nested"; readonly query: Query };

export interface Select {
  readonly kind: "select";
  readonly items: readonly Expr[];
  readonly from: readonly FromItem[];
  readonly where?: Expr;
  readonly groupBy: readonly Expr[];
  readonly having?: Expr;
  readonly qualify?: Expr;
}

export type FromItem =
  | {
      readonly kind: "table";
      /** Name parts, normalized (e.g. ["hapsu", "events"]). */
      readonly parts: readonly string[];
      readonly alias?: string;
    }
  | { readonly kind: "derived"; readonly query: Query; readonly alias?: string }
  | {
      readonly kind: "join";
      readonly left: FromItem;
      readonly right: FromItem;
      readonly on?: Expr;
    };

export type Expr =
  | { readonly kind: "column"; readonly parts: readonly string[] }
  | { readonly kind: "star"; readonly qualifier: readonly string[] }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: string }
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean }
  /** TIMESTAMP '...', DATE '...', INTERVAL '...' [unit]. */
  | { readonly kind: "typed"; readonly type: string; readonly value: Expr }
  /** CURRENT_TIMESTAMP and friends, written without parentheses. */
  | { readonly kind: "keyword_value"; readonly name: string }
  | { readonly kind: "binary"; readonly op: string; readonly left: Expr; readonly right: Expr }
  | { readonly kind: "unary"; readonly op: string; readonly expr: Expr }
  | {
      readonly kind: "func";
      readonly name: string;
      readonly args: readonly Expr[];
      readonly filter?: Expr;
      readonly window?: {
        readonly partitionBy: readonly Expr[];
        readonly orderBy: readonly Expr[];
      };
    }
  | { readonly kind: "cast"; readonly expr: Expr; readonly type: string }
  | { readonly kind: "case"; readonly parts: readonly Expr[] }
  | { readonly kind: "subquery"; readonly query: Query }
  | { readonly kind: "exists"; readonly query: Query }
  | { readonly kind: "in_list"; readonly expr: Expr; readonly list: readonly Expr[] }
  | { readonly kind: "in_query"; readonly expr: Expr; readonly query: Query }
  | {
      readonly kind: "between";
      readonly negated: boolean;
      readonly expr: Expr;
      readonly low: Expr;
      readonly high: Expr;
    }
  /** LIKE, ILIKE, IS [NOT] NULL/TRUE/FALSE/DISTINCT FROM: kept opaque, children only. */
  | { readonly kind: "predicate"; readonly op: string; readonly args: readonly Expr[] }
  | { readonly kind: "paren"; readonly expr: Expr };

/**
 * Words that may never be used as a bare identifier or implicit alias. Treating a clause
 * keyword as an alias would let "FROM events WHERE ..." be misread, so this list errs long.
 */
const RESERVED = new Set([
  "all",
  "and",
  "anti",
  "any",
  "array",
  "as",
  "asc",
  "between",
  "by",
  "case",
  "cast",
  "cross",
  "current_date",
  "current_time",
  "current_timestamp",
  "desc",
  "distinct",
  "else",
  "end",
  "escape",
  "except",
  "exists",
  "false",
  "fetch",
  "filter",
  "following",
  "for",
  "from",
  "full",
  "group",
  "having",
  "ilike",
  "in",
  "inner",
  "intersect",
  "interval",
  "into",
  "is",
  "join",
  "lateral",
  "left",
  "like",
  "limit",
  "natural",
  "not",
  "null",
  "nulls",
  "offset",
  "on",
  "or",
  "order",
  "outer",
  "over",
  "partition",
  "preceding",
  "qualify",
  "range",
  "recursive",
  "right",
  "rows",
  "select",
  "semi",
  "similar",
  "some",
  "table",
  "then",
  "true",
  "try_cast",
  "union",
  "unnest",
  "using",
  "values",
  "when",
  "where",
  "window",
  "with",
  "within",
]);

const TYPED_LITERALS = new Set(["timestamp", "timestamptz", "date", "time"]);
const KEYWORD_VALUES = new Set(["current_timestamp", "current_date", "current_time"]);
const INTERVAL_UNITS = new Set([
  "microsecond",
  "millisecond",
  "second",
  "minute",
  "hour",
  "day",
  "week",
  "month",
  "year",
]);
const COMPARISON_OPS = new Set(["=", "<>", "!=", "<", "<=", ">", ">="]);

export function parse(sql: string): Query {
  return parseTokens(tokenize(sql));
}

/** Parses an already tokenized statement (the token list must end with the eof token). */
export function parseTokens(tokens: readonly Token[]): Query {
  if (tokens.length > MAX_SQL_TOKENS + 1) throw new SqlSyntaxError("SQL token limit exceeded", 0);
  const query = new Parser(tokens).parseStatement();
  // Iterative check also bounds left-deep binary/set/join trees before guard traversal.
  const pending: { value: unknown; depth: number }[] = [{ value: query, depth: 0 }];
  while (pending.length) {
    const entry = pending.pop();
    if (!entry || entry.value === null || typeof entry.value !== "object") continue;
    if (entry.depth > MAX_SQL_DEPTH) throw new SqlSyntaxError("SQL AST depth limit exceeded", 0);
    for (const value of Object.values(entry.value)) {
      pending.push({ value, depth: entry.depth + (Array.isArray(entry.value) ? 0 : 1) });
    }
  }
  return query;
}

class Parser {
  private pos = 0;
  private depth = 0;

  private nested<T>(parse: () => T): T {
    if (++this.depth > MAX_SQL_DEPTH) {
      throw new SqlSyntaxError("SQL recursion depth limit exceeded", this.peek().start);
    }
    try {
      return parse();
    } finally {
      this.depth--;
    }
  }

  constructor(private readonly tokens: readonly Token[]) {}

  // --- token helpers -------------------------------------------------------------------------

  private peek(offset = 0): Token {
    const t = this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
    if (!t) throw new SqlSyntaxError("unexpected end of input", 0);
    return t;
  }

  private next(): Token {
    const t = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }

  private isWord(word: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "word" && t.value === word;
  }

  private isOp(op: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "op" && t.value === op;
  }

  private acceptWord(word: string): boolean {
    if (!this.isWord(word)) return false;
    this.next();
    return true;
  }

  private acceptOp(op: string): boolean {
    if (!this.isOp(op)) return false;
    this.next();
    return true;
  }

  private expectWord(word: string): Token {
    if (!this.isWord(word)) this.fail(`expected ${word.toUpperCase()}`);
    return this.next();
  }

  private expectOp(op: string): Token {
    if (!this.isOp(op)) this.fail(`expected "${op}"`);
    return this.next();
  }

  private fail(message: string): never {
    const t = this.peek();
    const found = t.kind === "eof" ? "end of input" : JSON.stringify(t.value);
    throw new SqlSyntaxError(`${message} at position ${t.start}, found ${found}`, t.start);
  }

  /** An identifier: a non-reserved word or a quoted identifier. */
  private isIdentifier(offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "quoted" || (t.kind === "word" && !RESERVED.has(t.value));
  }

  private identifier(): string {
    if (!this.isIdentifier()) this.fail("expected an identifier");
    return this.next().value;
  }

  // --- statements ----------------------------------------------------------------------------

  parseStatement(): Query {
    if (!this.isWord("select") && !this.isWord("with") && !this.isOp("(")) {
      this.fail("only SELECT or WITH ... SELECT queries are allowed");
    }
    const query = this.parseQuery();
    while (this.acceptOp(";")) {
      if (this.peek().kind !== "eof") this.fail("only one statement is allowed");
    }
    if (this.peek().kind !== "eof") this.fail("unexpected token after the end of the query");
    return query;
  }

  private parseQuery(): Query {
    return this.nested(() => this.parseQueryInner());
  }

  private parseQueryInner(): Query {
    const ctes: Cte[] = [];
    if (this.acceptWord("with")) {
      if (this.isWord("recursive")) this.fail("WITH RECURSIVE is not allowed");
      do {
        const name = this.identifier();
        if (this.isOp("(")) this.fail("CTE column lists are not supported");
        this.expectWord("as");
        this.expectOp("(");
        const query = this.parseQuery();
        this.expectOp(")");
        ctes.push({ name, query });
      } while (this.acceptOp(","));
    }

    const body = this.parseSetExpr();
    const orderBy: Expr[] = [];
    if (this.acceptWord("order")) {
      this.expectWord("by");
      orderBy.push(...this.parseOrderItems());
    }
    let limit: Token | undefined;
    let offset: Query["offset"];
    if (this.acceptWord("limit")) {
      if (this.peek().kind !== "number") this.fail("LIMIT must be an integer literal");
      limit = this.next();
    }
    if (this.isWord("offset")) {
      const keyword = this.next();
      if (this.peek().kind !== "number") this.fail("OFFSET must be an integer literal");
      offset = { keyword, value: this.next() };
      if (this.isWord("limit")) this.fail("write LIMIT before OFFSET");
    }
    return {
      kind: "query",
      ctes,
      body,
      orderBy,
      ...(limit ? { limit } : {}),
      ...(offset ? { offset } : {}),
    };
  }

  private parseSetExpr(): SetExpr {
    let left = this.parseSetPrimary();
    while (this.isWord("union") || this.isWord("intersect") || this.isWord("except")) {
      this.next();
      if (!this.acceptWord("all")) this.acceptWord("distinct");
      const right = this.parseSetPrimary();
      left = { kind: "setop", left, right };
    }
    return left;
  }

  private parseSetPrimary(): SetExpr {
    if (this.acceptOp("(")) {
      const query = this.parseQuery();
      this.expectOp(")");
      return { kind: "nested", query };
    }
    return this.parseSelect();
  }

  private parseSelect(): Select {
    this.expectWord("select");
    if (!this.acceptWord("distinct")) this.acceptWord("all");
    if (this.isWord("on")) this.fail("DISTINCT ON is not supported");

    const items: Expr[] = [];
    do {
      items.push(this.parseSelectItem());
    } while (this.acceptOp(","));

    const from: FromItem[] = [];
    if (this.acceptWord("from")) {
      do {
        from.push(this.parseJoinedTable());
      } while (this.acceptOp(","));
    }

    let where: Expr | undefined;
    if (this.acceptWord("where")) where = this.parseExpr();

    const groupBy: Expr[] = [];
    if (this.acceptWord("group")) {
      this.expectWord("by");
      do {
        groupBy.push(this.parseExpr());
      } while (this.acceptOp(","));
    }

    let having: Expr | undefined;
    if (this.acceptWord("having")) having = this.parseExpr();

    let qualify: Expr | undefined;
    if (this.acceptWord("qualify")) qualify = this.parseExpr();

    if (this.isWord("window")) this.fail("named WINDOW clauses are not supported");

    return {
      kind: "select",
      items,
      from,
      groupBy,
      ...(where ? { where } : {}),
      ...(having ? { having } : {}),
      ...(qualify ? { qualify } : {}),
    };
  }

  private parseSelectItem(): Expr {
    if (this.acceptOp("*")) return { kind: "star", qualifier: [] };
    // qualifier.* (one to three parts)
    for (const len of [1, 2, 3]) {
      if (this.isQualifiedStar(len)) {
        const qualifier: string[] = [];
        for (let k = 0; k < len; k++) {
          qualifier.push(this.identifier());
          this.expectOp(".");
        }
        this.expectOp("*");
        return { kind: "star", qualifier };
      }
    }
    const expr = this.parseExpr();
    this.parseOptionalAlias();
    return expr;
  }

  private isQualifiedStar(len: number): boolean {
    for (let k = 0; k < len; k++) {
      if (!this.isIdentifier(k * 2) || !this.isOp(".", k * 2 + 1)) return false;
    }
    return this.isOp("*", len * 2);
  }

  private parseOptionalAlias(): string | undefined {
    if (this.acceptWord("as")) return this.identifier();
    if (this.isIdentifier()) return this.identifier();
    return undefined;
  }

  // --- FROM ----------------------------------------------------------------------------------

  private parseJoinedTable(): FromItem {
    let left = this.parseTableFactor();
    for (;;) {
      if (this.isWord("natural")) this.fail("NATURAL joins are not supported");
      let isCross = false;
      if (this.acceptWord("cross")) {
        isCross = true;
      } else if (this.acceptWord("inner")) {
        // INNER JOIN
      } else if (this.isWord("left") || this.isWord("right") || this.isWord("full")) {
        this.next();
        if (this.isWord("semi") || this.isWord("anti"))
          this.fail("SEMI/ANTI joins are not supported");
        this.acceptWord("outer");
      } else if (!this.isWord("join")) {
        return left;
      }
      this.expectWord("join");
      if (this.isWord("lateral")) this.fail("LATERAL is not supported");
      const right = this.parseTableFactor();
      let on: Expr | undefined;
      if (!isCross) {
        if (this.isWord("using")) this.fail("JOIN ... USING is not supported; use ON");
        this.expectWord("on");
        on = this.parseExpr();
      }
      left = { kind: "join", left, right, ...(on ? { on } : {}) };
    }
  }

  private parseTableFactor(): FromItem {
    if (this.acceptOp("(")) {
      if (!this.isWord("select") && !this.isWord("with") && !this.isOp("(")) {
        this.fail("parenthesized joins are not supported");
      }
      const query = this.parseQuery();
      this.expectOp(")");
      const alias = this.parseTableAlias();
      return { kind: "derived", query, ...(alias !== undefined ? { alias } : {}) };
    }
    if (this.isWord("lateral") || this.isWord("unnest") || this.isWord("values")) {
      this.fail(`${this.peek().value.toUpperCase()} is not supported in FROM`);
    }
    const parts = [this.identifier()];
    while (this.acceptOp(".")) parts.push(this.identifier());
    if (parts.length > 3) this.fail("table names have at most three parts");
    if (this.isOp("(")) this.fail("table functions are not allowed");
    const alias = this.parseTableAlias();
    return { kind: "table", parts, ...(alias !== undefined ? { alias } : {}) };
  }

  private parseTableAlias(): string | undefined {
    const alias = this.parseOptionalAlias();
    if (alias !== undefined && this.isOp("("))
      this.fail("table alias column lists are not supported");
    return alias;
  }

  // --- expressions ---------------------------------------------------------------------------

  parseExpr(): Expr {
    return this.nested(() => this.parseOr());
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.acceptWord("or")) left = { kind: "binary", op: "or", left, right: this.parseAnd() };
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.acceptWord("and"))
      left = { kind: "binary", op: "and", left, right: this.parseNot() };
    return left;
  }

  private parseNot(): Expr {
    if (this.isWord("not") && !this.isWord("exists", 1)) {
      this.next();
      return { kind: "unary", op: "not", expr: this.nested(() => this.parseNot()) };
    }
    return this.parseComparison();
  }

  /** Comparison and the other predicate forms. They do not chain: "a = b = c" is rejected. */
  private parseComparison(): Expr {
    const left = this.parseConcat();
    const t = this.peek();

    if (t.kind === "op" && COMPARISON_OPS.has(t.value)) {
      this.next();
      const right = this.parseConcat();
      this.rejectChainedPredicate();
      return { kind: "binary", op: t.value, left, right };
    }

    if (this.isWord("is")) {
      this.next();
      const negated = this.acceptWord("not");
      let result: Expr;
      if (this.acceptWord("null")) {
        result = { kind: "predicate", op: negated ? "is not null" : "is null", args: [left] };
      } else if (this.isWord("true") || this.isWord("false")) {
        result = { kind: "predicate", op: `is ${this.next().value}`, args: [left] };
      } else if (this.acceptWord("distinct")) {
        this.expectWord("from");
        result = { kind: "predicate", op: "is distinct from", args: [left, this.parseConcat()] };
      } else {
        this.fail("expected NULL, TRUE, FALSE or DISTINCT FROM after IS");
      }
      this.rejectChainedPredicate();
      return result;
    }

    const negated = this.isWord("not") && !this.isWord("exists", 1);
    const keywordOffset = negated ? 1 : 0;
    if (this.isWord("between", keywordOffset)) {
      if (negated) this.next();
      this.next();
      const low = this.parseConcat();
      this.expectWord("and");
      const high = this.parseConcat();
      this.rejectChainedPredicate();
      return { kind: "between", negated, expr: left, low, high };
    }
    if (this.isWord("in", keywordOffset)) {
      if (negated) this.next();
      this.next();
      this.expectOp("(");
      let result: Expr;
      if (this.isWord("select") || this.isWord("with")) {
        result = { kind: "in_query", expr: left, query: this.parseQuery() };
      } else {
        const list: Expr[] = [];
        do {
          list.push(this.parseExpr());
        } while (this.acceptOp(","));
        result = { kind: "in_list", expr: left, list };
      }
      this.expectOp(")");
      this.rejectChainedPredicate();
      return negated ? { kind: "unary", op: "not", expr: result } : result;
    }
    if (this.isWord("like", keywordOffset) || this.isWord("ilike", keywordOffset)) {
      if (negated) this.next();
      const op = this.next().value;
      const pattern = this.parseConcat();
      if (this.isWord("escape")) this.fail("LIKE ... ESCAPE is not supported");
      this.rejectChainedPredicate();
      return { kind: "predicate", op: negated ? `not ${op}` : op, args: [left, pattern] };
    }
    if (negated) this.fail("expected BETWEEN, IN, LIKE or ILIKE after NOT");
    if (this.isWord("similar")) this.fail("SIMILAR TO is not supported");
    return left;
  }

  private rejectChainedPredicate(): void {
    const t = this.peek();
    if (
      (t.kind === "op" && COMPARISON_OPS.has(t.value)) ||
      this.isWord("is") ||
      this.isWord("between") ||
      this.isWord("in") ||
      this.isWord("like") ||
      this.isWord("ilike") ||
      (this.isWord("not") && !this.isWord("exists", 1))
    ) {
      this.fail("chained comparisons are ambiguous; add parentheses");
    }
  }

  private parseConcat(): Expr {
    let left = this.parseAdditive();
    while (this.acceptOp("||"))
      left = { kind: "binary", op: "||", left, right: this.parseAdditive() };
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.isOp("+") || this.isOp("-")) {
      const op = this.next().value;
      left = { kind: "binary", op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (this.isOp("*") || this.isOp("/") || this.isOp("%")) {
      const op = this.next().value;
      left = { kind: "binary", op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.isOp("-") || this.isOp("+")) {
      const op = this.next().value;
      return { kind: "unary", op, expr: this.nested(() => this.parseUnary()) };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();
    while (this.acceptOp("::")) expr = { kind: "cast", expr, type: this.parseTypeName() };
    return expr;
  }

  private parseTypeName(): string {
    const t = this.peek();
    if (t.kind !== "word") this.fail("expected a type name");
    this.next();
    let name = t.value;
    if (this.acceptOp("(")) {
      const args: string[] = [];
      do {
        if (this.peek().kind !== "number") this.fail("expected a number in the type");
        args.push(this.next().value);
      } while (this.acceptOp(","));
      this.expectOp(")");
      name += `(${args.join(",")})`;
    }
    return name;
  }

  private parsePrimary(): Expr {
    const t = this.peek();

    if (t.kind === "string") {
      this.next();
      return { kind: "string", value: t.value };
    }
    if (t.kind === "number") {
      this.next();
      return { kind: "number", value: t.value };
    }

    if (t.kind === "op" && t.value === "(") {
      this.next();
      if (this.isWord("select") || this.isWord("with")) {
        const query = this.parseQuery();
        this.expectOp(")");
        return { kind: "subquery", query };
      }
      const expr = this.parseExpr();
      this.expectOp(")");
      return { kind: "paren", expr };
    }

    if (t.kind === "word") {
      switch (t.value) {
        case "null":
          this.next();
          return { kind: "null" };
        case "true":
        case "false":
          this.next();
          return { kind: "bool", value: t.value === "true" };
        case "not":
          if (this.isWord("exists", 1)) {
            this.next();
            return { kind: "unary", op: "not", expr: this.nested(() => this.parsePrimary()) };
          }
          break;
        case "exists": {
          this.next();
          this.expectOp("(");
          const query = this.parseQuery();
          this.expectOp(")");
          return { kind: "exists", query };
        }
        case "case":
          return this.parseCase();
        case "cast":
        case "try_cast": {
          this.next();
          this.expectOp("(");
          const expr = this.parseExpr();
          this.expectWord("as");
          const type = this.parseTypeName();
          this.expectOp(")");
          return { kind: "cast", expr, type };
        }
        case "interval":
          return this.parseInterval();
        case "left":
        case "right":
          // String functions that share a name with join keywords.
          if (this.isOp("(", 1)) return this.parseFunction();
          break;
      }

      if (KEYWORD_VALUES.has(t.value) && !this.isOp("(", 1)) {
        this.next();
        return { kind: "keyword_value", name: t.value };
      }
      if (TYPED_LITERALS.has(t.value) && this.peek(1).kind === "string") {
        this.next();
        const value = this.next();
        return { kind: "typed", type: t.value, value: { kind: "string", value: value.value } };
      }
    }

    if (this.isIdentifier() || (t.kind === "word" && KEYWORD_VALUES.has(t.value))) {
      if (t.kind === "word" && this.isOp("(", 1)) return this.parseFunction();
      const parts = [this.identifier()];
      while (this.acceptOp(".")) parts.push(this.identifier());
      if (parts.length > 4) this.fail("column references have at most four parts");
      if (this.isOp("(")) this.fail("qualified function names are not supported");
      return { kind: "column", parts };
    }

    this.fail("expected an expression");
  }

  private parseInterval(): Expr {
    this.expectWord("interval");
    const t = this.peek();
    if (t.kind !== "string" && t.kind !== "number") this.fail("expected an INTERVAL literal");
    this.next();
    const value: Expr =
      t.kind === "string" ? { kind: "string", value: t.value } : { kind: "number", value: t.value };
    let type = "interval";
    if (this.peek().kind === "word" && INTERVAL_UNITS.has(this.peek().value.replace(/s$/, ""))) {
      type += ` ${this.next().value}`;
    }
    return { kind: "typed", type, value };
  }

  private parseCase(): Expr {
    this.expectWord("case");
    const parts: Expr[] = [];
    if (!this.isWord("when")) parts.push(this.parseExpr());
    if (!this.isWord("when")) this.fail("expected WHEN");
    while (this.acceptWord("when")) {
      parts.push(this.parseExpr());
      this.expectWord("then");
      parts.push(this.parseExpr());
    }
    if (this.acceptWord("else")) parts.push(this.parseExpr());
    this.expectWord("end");
    return { kind: "case", parts };
  }

  private parseFunction(): Expr {
    const name = this.next().value;
    this.expectOp("(");
    const args: Expr[] = [];
    if (this.acceptOp("*")) {
      args.push({ kind: "star", qualifier: [] });
    } else if (!this.isOp(")")) {
      this.acceptWord("distinct");
      do {
        args.push(this.parseExpr());
      } while (this.acceptOp(","));
      if (this.isWord("order")) this.fail("ORDER BY inside function arguments is not supported");
    }
    this.expectOp(")");
    if (this.isWord("within")) this.fail("WITHIN GROUP is not supported");

    let filter: Expr | undefined;
    if (this.acceptWord("filter")) {
      this.expectOp("(");
      this.expectWord("where");
      filter = this.parseExpr();
      this.expectOp(")");
    }

    let window: { partitionBy: Expr[]; orderBy: Expr[] } | undefined;
    if (this.acceptWord("over")) {
      if (!this.isOp("(")) this.fail("named windows are not supported");
      this.next();
      const partitionBy: Expr[] = [];
      const orderBy: Expr[] = [];
      if (this.acceptWord("partition")) {
        this.expectWord("by");
        do {
          partitionBy.push(this.parseExpr());
        } while (this.acceptOp(","));
      }
      if (this.acceptWord("order")) {
        this.expectWord("by");
        orderBy.push(...this.parseOrderItems());
      }
      if (this.isWord("rows") || this.isWord("range")) this.parseFrame();
      this.expectOp(")");
      window = { partitionBy, orderBy };
    }

    return {
      kind: "func",
      name,
      args,
      ...(filter ? { filter } : {}),
      ...(window ? { window } : {}),
    };
  }

  private parseFrame(): void {
    this.next(); // ROWS | RANGE
    const bound = () => {
      if (this.acceptWord("unbounded")) {
        if (!this.acceptWord("preceding")) this.expectWord("following");
      } else if (this.acceptWord("current")) {
        this.expectWord("row");
      } else {
        if (this.peek().kind !== "number") this.fail("expected a frame bound");
        this.next();
        if (!this.acceptWord("preceding")) this.expectWord("following");
      }
    };
    if (this.acceptWord("between")) {
      bound();
      this.expectWord("and");
      bound();
    } else {
      bound();
    }
  }

  private parseOrderItems(): Expr[] {
    const items: Expr[] = [];
    do {
      items.push(this.parseExpr());
      if (!this.acceptWord("asc")) this.acceptWord("desc");
      if (this.acceptWord("nulls")) {
        if (!this.acceptWord("first")) this.expectWord("last");
      }
    } while (this.acceptOp(","));
    return items;
  }
}
