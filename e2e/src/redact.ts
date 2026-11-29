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
