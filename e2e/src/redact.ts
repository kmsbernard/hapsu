/**
 * Redacts credentials, tokens, account IDs and auth headers before anything reaches logs,
 * console output, or the E2E JSON report.
 */

const ACCOUNT_PATH_RE = /accounts\/[0-9a-f]{32}/gi;
const R2_HOST_RE = /https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com/gi;
const WRITE_KEY_RE = /\bhk_[0-9a-f]{32,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const BASIC_RE = /\bBasic\s+[A-Za-z0-9+/=]{16,}/gi;

const MIN_SECRET_LENGTH = 6;

export class Redactor {
  private readonly literals = new Map<string, string>();

  constructor(initial: Readonly<Record<string, string | undefined>> = {}) {
    for (const [label, value] of Object.entries(initial)) {
      this.add(label, value);
    }
  }

  /** Register a secret literal (and optional derived forms) to be scrubbed everywhere. */
  add(label: string, value: string | undefined): void {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.length < MIN_SECRET_LENGTH) return;
    this.literals.set(trimmed, `<${label}>`);
  }

  /** Register a write key along with its HTTP Basic auth encoding (`base64("<key>:")`). */
  addWriteKey(writeKey: string | undefined): void {
    if (!writeKey) return;
    this.add("write-key", writeKey);
    const basic = Buffer.from(`${writeKey}:`).toString("base64");
    this.add("write-key-basic", basic);
  }

  /** Scrub all known secret literals and credential patterns from a string. */
  scrubText(text: string): string {
    let out = text;
    // Longest literals first so a substring secret cannot partially corrupt a longer one.
    const ordered = [...this.literals.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [literal, placeholder] of ordered) {
      out = out.split(literal).join(placeholder);
    }
    out = out
      .replace(ACCOUNT_PATH_RE, "accounts/<account-id>")
      .replace(R2_HOST_RE, "https://<account-id>.r2.cloudflarestorage.com")
      .replace(WRITE_KEY_RE, "<write-key>")
      .replace(BEARER_RE, "Bearer <redacted>")
      .replace(BASIC_RE, "Basic <redacted>");
    return out;
  }

  /**
   * Indexes of lines that hold part of a registered literal broken by a line break or by
   * whitespace (a wrapped token). Contiguous literals are left to `scrubText`. Matching runs on a
   * whitespace-free mirror of the lines, so any split point is found.
   */
  linesWithSplitLiterals(lines: readonly string[]): Set<number> {
    const hit = new Set<number>();
    let compact = "";
    const owner: number[] = [];
    // Walk UTF-16 code units, not code points: `indexOf` on `compact` returns code-unit
    // offsets, so `owner` must get one entry per code unit (an astral character such as an
    // emoji is two). Invariant: owner.length === compact.length.
    for (const [i, line] of lines.entries()) {
      for (let c = 0; c < line.length; c++) {
        const unit = line[c] as string;
        if (/\s/.test(unit)) continue;
        compact += unit;
        owner.push(i);
      }
    }
    for (const literal of this.literals.keys()) {
      const needle = literal.replace(/\s+/g, "");
      if (needle.length < MIN_SECRET_LENGTH) continue;
      let from = 0;
      for (;;) {
        const at = compact.indexOf(needle, from);
        if (at === -1) break;
        from = at + 1;
        const first = owner[at] as number;
        const last = owner[at + needle.length - 1] as number;
        if (first === last && (lines[first] ?? "").includes(literal)) continue;
        for (let i = first; i <= last; i++) hit.add(i);
      }
    }
    return hit;
  }

  /** Recursively scrub strings inside any JSON-serializable value. */
  scrubValue<T>(value: T): T {
    if (typeof value === "string") {
      return this.scrubText(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.scrubValue(item)) as T;
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) {
        out[this.scrubText(key)] = this.scrubValue(val);
      }
      return out as T;
    }
    return value;
  }
}

// ---------------------------------------------------------------------------------------------
// Raw CLI diagnostics (a failed `hapsu init` stderr tail, issue #114). Stricter than `scrubText`,
// which also runs on report data where a long identifier such as an event_id must survive.
// ---------------------------------------------------------------------------------------------

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CSI = String.fromCharCode(0x9b);
/** OSC `ESC ] … (BEL | ESC \)`, also unterminated to end of line. */
const OSC_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}\\n]*(?:${BEL}|${ESC}\\\\)?`, "g");
/** CSI `ESC [` (or 8-bit CSI) parameters, intermediates, final byte; includes `ESC[?25l`. */
const CSI_RE = new RegExp(`(?:${ESC}\\[|${CSI})[0-?]*[ -/]*[@-~]`, "g");
/** Any other escape: `ESC` + intermediates + one final character (e.g. `ESC c`, `ESC 7`). */
const ESC_OTHER_RE = new RegExp(`${ESC}[ -/]*[0-~]?`, "g");
/** Remaining C0/C1 controls except tab and newline. */
const CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
  "g",
);

/** A name that marks its value as a credential. Matched anywhere in the name, case-insensitive. */
const SENSITIVE_NAME =
  "(?:[A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|pass|pwd|auth|key|credential|cookie|signature|sig)[A-Za-z0-9_.-]*)";
const SENSITIVE_NAME_RE = new RegExp(`^${SENSITIVE_NAME}$`, "i");
const SENSITIVE_QUERY_KEY_RE =
  /(key|token|secret|auth|pass|password|sig|signature|credential|apikey)/i;

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;
const QUERY_PARAM_RE = /([?&;])([^=&#\s;]+)=([^&#\s;]*)/g;
/** `"name": "value"` with a JSON-escaped value (`\"`, `\\`). */
const JSON_PAIR_RE = new RegExp(`"(${SENSITIVE_NAME})"(\\s*:\\s*)"(?:[^"\\\\\\n]|\\\\.)*"`, "gi");
/** `'name': 'value'` (JS object literals in stack traces). */
const SINGLE_QUOTED_PAIR_RE = new RegExp(`'(${SENSITIVE_NAME})'(\\s*:\\s*)'[^'\\n]*'`, "gi");
const AUTH_HEADER_RE =
  /\b((?:Proxy-)?Authorization|X-Auth-Key|X-Auth-Email|X-Api-Key|Set-Cookie|Cookie)(\s*[:=]\s*)[^\r\n]*/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Digest|Token)(\s+)[A-Za-z0-9._~+/=%-]+/gi;
/** `NAME=value`, `NAME: value`, `NAME="va\"lue"`, `NAME='value'`. */
const ASSIGNMENT_RE = new RegExp(
  `\\b(${SENSITIVE_NAME})(\\s*[=:]\\s*)("(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|[^\\s,;}&)\\]]+)`,
  "gi",
);
const POSTHOG_KEY_RE = /\bph[a-z]_[A-Za-z0-9_-]{4,}/g;
const LONG_SECRET_RE = /[A-Za-z0-9_+=-]{32,}/g;
/** A line that introduces a credential whose value may wrap onto the next line. */
const CREDENTIAL_LEAD_RE =
  /(bearer|basic|authorization|token|secret|pass|pwd|auth|key|credential)/i;
/** A next line that looks like nothing but the rest of a raw token. */
const TOKEN_CONTINUATION_RE = /^\s*[A-Za-z0-9._~+/=%-]{4,}\s*$/;

const REDACTED_LINE = "<redacted-line>";

/** Default bound of a kept CLI stderr tail: last 30 lines, at most 2,000 characters. */
export const CLI_TAIL_MAX_LINES = 30;
export const CLI_TAIL_MAX_CHARS = 2000;

/** Removes terminal control sequences so they cannot split a secret past the matchers. */
export function stripTerminalControls(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(OSC_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_OTHER_RE, "")
    .replace(CONTROL_RE, "");
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function scrubCliLine(line: string, redactor: Redactor): string {
  return redactor
    .scrubText(line)
    .replace(URL_USERINFO_RE, "$1[REDACTED]@")
    .replace(QUERY_PARAM_RE, (whole, sep: string, key: string) =>
      SENSITIVE_QUERY_KEY_RE.test(safeDecode(key)) ? `${sep}${key}=[REDACTED]` : whole,
    )
    .replace(JSON_PAIR_RE, '"$1"$2"<redacted>"')
    .replace(SINGLE_QUOTED_PAIR_RE, "'$1'$2'<redacted>'")
    .replace(AUTH_HEADER_RE, "$1$2<redacted>")
    .replace(AUTH_SCHEME_RE, "$1$2<redacted>")
    .replace(ASSIGNMENT_RE, (whole, name: string, sep: string) =>
      SENSITIVE_NAME_RE.test(name) ? `${name}${sep}<redacted>` : whole,
    )
    .replace(POSTHOG_KEY_RE, "<posthog-key>")
    .replace(LONG_SECRET_RE, "<redacted-secret>");
}

/**
 * Bounded, conservatively redacted tail of a CLI's stderr, for a failure report (issue #114).
 *
 * 1. Terminal controls (CSI incl. private modes, OSC, other escapes, C0/C1) are removed first.
 * 2. A registered literal broken across lines or by whitespace wipes every line it touches.
 * 3. Each line loses: registered literals and `scrubText` patterns, URL userinfo, sensitive
 *    query values (keys percent-decoded before the check), JSON or quoted `"name":"value"`
 *    pairs with escaped quotes, auth headers, `Bearer`/`Basic` values of any length,
 *    credential-named assignments (incl. bare `KEY`, `PASS`, `PWD`, `AUTH`), PostHog keys, and
 *    any run of 32 or more token characters.
 * 4. Every token-shaped line in an unbroken run right after a line that introduces a credential
 *    (incl. bare `KEY`, `PASS`, `PWD`, `AUTH`) is wiped, so a value wrapped over several lines
 *    loses all its continuation lines.
 * 5. Only then is the result cut to `maxLines` / `maxChars`, so a cut cannot expose a fragment.
 */
export function scrubCliTail(
  text: string,
  redactor: Redactor,
  maxLines: number = CLI_TAIL_MAX_LINES,
  maxChars: number = CLI_TAIL_MAX_CHARS,
): string {
  const raw = stripTerminalControls(text).split("\n");
  const wipe = redactor.linesWithSplitLiterals(raw);
  for (let i = 0; i < raw.length; i++) {
    if (!CREDENTIAL_LEAD_RE.test(raw[i] as string)) continue;
    // Sticky: wipe the whole run of continuation lines, not only the first one.
    let j = i + 1;
    while (j < raw.length && TOKEN_CONTINUATION_RE.test(raw[j] as string)) {
      wipe.add(j);
      j++;
    }
  }
  const lines = raw
    .map((line, i) => (wipe.has(i) ? REDACTED_LINE : scrubCliLine(line, redactor).trimEnd()))
    .filter((line) => line.trim().length > 0);
  const tail = lines.slice(-maxLines).join("\n");
  return tail.length > maxChars ? `…${tail.slice(tail.length - maxChars + 1)}` : tail;
}
