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

// Extra patterns for raw CLI diagnostics only (not applied to report data, where a long
// identifier such as an event_id must survive). Order matters: specific forms first.
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
const AUTH_HEADER_RE = /\b(Authorization|X-Auth-Key|X-Auth-Email|Cookie)\s*[:=]\s*[^\r\n]*/gi;
const SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|WRITE_KEY|_KEY)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi;
const POSTHOG_KEY_RE = /\bph[a-z]_[A-Za-z0-9_-]{8,}/g;
const LONG_SECRET_RE = /\b[A-Za-z0-9_-]{32,}\b/g;

/** Default bound of a kept CLI stderr tail: last 30 lines, at most 2,000 characters. */
export const CLI_TAIL_MAX_LINES = 30;
export const CLI_TAIL_MAX_CHARS = 2000;

/**
 * Bounded, strictly redacted tail of a CLI's stderr, for a failure report (issue #114).
 * Redacts the whole text first and truncates afterwards, so a cut can never expose part of a
 * secret. Beyond `Redactor.scrubText` it removes auth headers, `NAME=value` assignments whose
 * name looks like a credential, PostHog keys (`phc_`/`phx_`/...), and any run of 32 or more
 * token characters (Cloudflare API tokens, hex secrets, account IDs).
 */
export function scrubCliTail(
  text: string,
  redactor: Redactor,
  maxLines: number = CLI_TAIL_MAX_LINES,
  maxChars: number = CLI_TAIL_MAX_CHARS,
): string {
  const scrubbed = redactor
    .scrubText(text.replace(ANSI_RE, ""))
    .replace(AUTH_HEADER_RE, "$1: <redacted>")
    .replace(SECRET_ASSIGN_RE, "$1$2<redacted>")
    .replace(POSTHOG_KEY_RE, "<posthog-key>")
    .replace(LONG_SECRET_RE, "<redacted-secret>");
  const lines = scrubbed
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const tail = lines.slice(-maxLines).join("\n");
  return tail.length > maxChars ? `…${tail.slice(tail.length - maxChars + 1)}` : tail;
}
