/**
 * G-13 safety checks. Each function takes file text so a test can pass an in-memory
 * mutation. Findings never include a full secret: `maskSecret` keeps a short edge.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseJsonc } from "../../cli/src/cf/jsonc.ts";

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|pdf|zip|gz|parquet|mp4|wasm)$/i;

const R2_SECRET =
  /^(?:HAPSU_CATALOG_TOKEN|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_TOKEN|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)$/;

const R2_BINDING = /r2|catalog_token|access_key/i;

export interface SecretAllowEntry {
  readonly file: string;
  readonly text: string;
  readonly reason: string;
}

export interface SecretFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly masked: string;
}

interface SecretRule {
  readonly id: string;
  readonly pattern: RegExp;
  /** Capture group that is the secret. 0 is the whole match. */
  readonly group: number;
}

const SECRET_RULES: readonly SecretRule[] = [
  { id: "posthog", pattern: /ph[cx]_[A-Za-z0-9]{20,}/g, group: 0 },
  {
    id: "github",
    pattern:
      /\b(?:ghp_[A-Za-z0-9]{36}|gho_[A-Za-z0-9]{36}|ghu_[A-Za-z0-9]{36}|ghs_[A-Za-z0-9]{36}|ghr_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})/g,
    group: 0,
  },
  {
    id: "cloudflare-assigned",
    pattern:
      /\b(?:CF_API_TOKEN|CLOUDFLARE_API_TOKEN|CLOUDFLARE_API_KEY|CF_API_KEY)\s*=\s*["']?([A-Za-z0-9_-]{20,})/gi,
    group: 1,
  },
  {
    id: "r2-assigned",
    pattern:
      /\b(?:R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY)\s*=\s*["']?([A-Za-z0-9/+=]{20,})/g,
    group: 1,
  },
  {
    id: "segment-write-key",
    pattern: /\b(?:writeKey|write_key|SEGMENT_WRITE_KEY)\s*[:=]\s*["']([A-Za-z0-9]{20,})["']/g,
    group: 1,
  },
  {
    id: "generic-token-assign",
    pattern: /\b([A-Z][A-Z0-9]{2,}_TOKEN)\s*=\s*["']?([A-Za-z0-9+/_=-]{20,})/g,
    group: 2,
  },
];

/** First and last characters only, so a failure log cannot be the secret. */
export function maskSecret(value: string): string {
  if (value.length <= 8) return `${"*".repeat(value.length)} (${value.length} chars)`;
  return `${value.slice(0, 4)}…${value.slice(-2)} (${value.length} chars)`;
}

export function trackedTextFiles(root: string): Map<string, string> {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  const out = new Map<string, string>();
  for (const rel of listed.split("\0")) {
    if (rel === "" || BINARY_EXT.test(rel)) continue;
    const buf = readFileSync(path.join(root, rel));
    if (buf.includes(0)) continue;
    out.set(rel, buf.toString("utf8"));
  }
  return out;
}

function shannon(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * A value that is long and mixed enough to be a real token, not a repeated placeholder.
 * The word FAKE is how this repo marks a stand-in key (`phc_FAKE…`, `phx_FAKE…`). A real
 * vendor token does not contain it.
 */
export function isTokenShaped(value: string): boolean {
  if (value.length < 20) return false;
  if (/(.)\1{7,}/.test(value)) return false;
  if (/fake/i.test(value)) return false;
  if (/(?:REAL|TEST|XXXX|ABCD){3,}/i.test(value)) return false;
  if (/placeholder|changeme|example|your[_-]?key|<.*>|\.{3}/i.test(value)) return false;
  return shannon(value) >= 3.5;
}

/**
 * `*_TOKEN=` is only a finding when the value is high-entropy. A hyphenated or underscored
 * label (`secret_value`, `token-value`) is a fixture name, not a credential.
 */
function isGenericTokenValue(value: string): boolean {
  if (!isTokenShaped(value)) return false;
  return !(/[a-z]{5,}/.test(value) && /[-_]/.test(value));
}

function allowed(entry: SecretAllowEntry, file: string, secret: string): boolean {
  return entry.file === file && entry.text === secret;
}

/**
 * Token-shaped strings in tracked text. Allowlist entries suppress one exact string
 * in one file. The returned text is masked.
 */
export function scanSecrets(
  files: ReadonlyMap<string, string>,
  allowlist: readonly SecretAllowEntry[],
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const [file, text] of files) {
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      for (const rule of SECRET_RULES) {
        rule.pattern.lastIndex = 0;
        for (const match of line.matchAll(rule.pattern)) {
          const secret = match[rule.group];
          if (secret === undefined) continue;
          const shaped =
            rule.id === "generic-token-assign"
              ? isGenericTokenValue(secret)
              : isTokenShaped(secret);
          if (!shaped) continue;
          if (allowlist.some((entry) => allowed(entry, file, secret))) continue;
          findings.push({
            file,
            line: index + 1,
            rule: rule.id,
            masked: maskSecret(secret),
          });
        }
      }
    }
  }
  return findings;
}

export function allowlistProblems(
  entries: readonly SecretAllowEntry[],
  files: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.reason.trim() === "") problems.push(`entry ${index} has no reason`);
    if (entry.file.trim() === "" || entry.text === "") {
      problems.push(`entry ${index} needs a file and a text`);
      continue;
    }
    const text = files.get(entry.file);
    if (text === undefined) problems.push(`entry ${index} file is not tracked: ${entry.file}`);
    else if (!text.includes(entry.text)) {
      problems.push(`entry ${index} text is not in ${entry.file}`);
    }
  }
  return problems;
}

function walkConfig(value: unknown, pathName: string, hits: string[]): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) walkConfig(item, `${pathName}[${index}]`, hits);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    const here = pathName === "" ? key : `${pathName}.${key}`;
    if (key === "r2_buckets") hits.push(here);
    if (
      (key === "binding" || key === "name") &&
      typeof child === "string" &&
      R2_BINDING.test(child)
    ) {
      hits.push(`${here}=${child}`);
    }
    if (key === "required" && Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "string" && R2_SECRET.test(item)) hits.push(`${here}:${item}`);
      }
    }
    walkConfig(child, here, hits);
  }
}

/** Paths of R2 bucket bindings and R2 token secrets in an ingest Wrangler config. */
export function r2TokenBindings(configText: string): string[] {
  const hits: string[] = [];
  walkConfig(parseJsonc(configText), "", hits);
  return hits;
}

/** The CLI always passes a literal false. provision.py is off unless --http-ingest is set. */
export function streamHttpProblems(initSource: string, provisionSource: string): string[] {
  const problems: string[] = [];
  const cli = initSource.match(/"--http-enabled",\s*"([^"]*)"/);
  if (cli?.[1] !== "false") {
    problems.push(`init.ts --http-enabled is ${cli?.[1] ?? "missing"}, not false`);
  }
  const arg = provisionSource.match(/add_argument\(\s*"--http-ingest",([^)]*)\)/);
  const body = arg?.[1] ?? "";
  if (!body.includes('action="store_true"') || /default\s*=\s*True/.test(body)) {
    problems.push("provision.py --http-ingest does not default to off");
  }
  const enabled = provisionSource.match(/"--http-enabled",\s*"true" if http_ingest else "([^"]*)"/);
  if (enabled?.[1] !== "false") {
    problems.push("provision.py enables the stream HTTP endpoint when --http-ingest is absent");
  }
  return problems;
}

/** Instance names an account-resource bullet says not to modify, delete, or purge. */
export function protectedNamesFromDocument(markdown: string): string[] {
  const names = new Set<string>();
  for (const bullet of markdown.split(/\n(?=- )/)) {
    if (!/do not (?:modify|upgrade|delete|purge)/i.test(bullet)) continue;
    for (const hit of bullet.matchAll(/`(hapsu-[a-z0-9]+(?:-[a-z0-9]+)+)`/g)) {
      const name = hit[1];
      if (name !== undefined) names.add(name);
    }
  }
  return [...names].sort();
}

export function protectedListProblems(
  resources: string | readonly string[],
  codeNames: readonly string[],
): string[] {
  const documented =
    typeof resources === "string" ? protectedNamesFromDocument(resources) : [...resources].sort();
  const code = [...codeNames].sort();
  if (documented.join("\n") === code.join("\n")) return [];
  return [
    `protected account resources (${documented.join(", ") || "none"}) does not match the code list (${code.join(", ") || "none"})`,
  ];
}

/** Drop line and block comments so a commented-out call is not treated as a live guard. */
export function stripSourceComments(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return withoutBlock
    .split("\n")
    .map((line) => {
      const masked = line.replaceAll("https://", "https:**").replaceAll("http://", "http:**");
      const cut = masked.indexOf("//");
      return cut === -1 ? line : line.slice(0, cut);
    })
    .join("\n");
}

export function teardownGuardWired(source: string): boolean {
  return /\bassertTeardownAllowed\(/.test(stripSourceComments(source));
}

export function fallbackScriptWired(source: string): boolean {
  return /\bfallbackTeardownTarget\(/.test(stripSourceComments(source));
}

/**
 * Live call sites init and upgrade must keep. Each snippet is the guard call, not a comment.
 * A mutation that deletes or comments out one of them fails instanceGuardProblems.
 */
export const INSTANCE_GUARD_SITES: readonly {
  readonly file: "command" | "wizard" | "naming";
  readonly snippet: string;
  readonly label: string;
}[] = [
  {
    file: "command",
    snippet: 'assertInstanceOperationAllowed(flags.name, "init")',
    label: "init flag",
  },
  {
    file: "command",
    snippet: 'assertInstanceOperationAllowed(generated, "init")',
    label: "init generated name",
  },
  {
    file: "wizard",
    snippet: 'assertInstanceOperationAllowed(promptedName, "init")',
    label: "init prompt",
  },
  {
    file: "command",
    snippet: 'assertInstanceOperationAllowed(flags.name, "upgrade")',
    label: "upgrade flag",
  },
  {
    file: "command",
    snippet: 'assertInstanceOperationAllowed(candidate, "upgrade")',
    label: "upgrade resolved name",
  },
];

export interface InstanceGuardSources {
  readonly command: string;
  readonly wizard: string;
  readonly naming: string;
  readonly teardown: string;
  readonly fallback: string;
}

function functionBody(source: string, name: string): string | undefined {
  const match = stripSourceComments(source).match(
    new RegExp(`function ${name}\\b[\\s\\S]*?\\n\\}`),
  );
  return match?.[0];
}

/** Problems when a command path no longer calls the shared instance-name guard. */
export function instanceGuardProblems(sources: InstanceGuardSources): string[] {
  const problems: string[] = [];
  const live = {
    command: stripSourceComments(sources.command),
    wizard: stripSourceComments(sources.wizard),
    naming: stripSourceComments(sources.naming),
  };
  for (const site of INSTANCE_GUARD_SITES) {
    if (!live[site.file].includes(site.snippet)) {
      problems.push(`${site.label} does not call the guard`);
    }
  }
  if (!teardownGuardWired(sources.teardown)) problems.push("teardown does not call the guard");
  if (!teardownGuardWired(sources.command))
    problems.push("teardown flag path does not call the guard");
  if (!fallbackScriptWired(sources.fallback)) problems.push("e2e fallback does not call the guard");
  const initUpgrade = functionBody(sources.naming, "assertInstanceOperationAllowed");
  if (initUpgrade === undefined || !initUpgrade.includes("teardownNameDecision(")) {
    problems.push("init/upgrade guard does not use teardownNameDecision");
  }
  const teardown = functionBody(sources.naming, "assertTeardownAllowed");
  if (teardown === undefined || !teardown.includes("teardownNameDecision(")) {
    problems.push("teardown guard does not use teardownNameDecision");
  }
  return problems;
}

export function fallbackWorkflowWired(yaml: string, kind: "e2e" | "import"): boolean {
  return yaml.includes(`e2e/src/print-fallback-instance.ts ${kind}`);
}

const PRIVACY_FIELD =
  /booleanVar\(\s*"(PRIVACY_[A-Z0-9_]+)"[\s\S]*?DEFAULT_PRIVACY\.(collectIp|collectUserAgent|stripUrlQuery)/g;

/** Env-var defaults the ingest parser actually uses (`DEFAULT_PRIVACY` via `booleanVar`). */
export function privacyDefaultsFromParser(
  hygieneSource: string,
  configSource: string,
): Map<string, boolean> {
  const fields = new Map<string, boolean>();
  for (const hit of hygieneSource.matchAll(
    /\b(collectIp|collectUserAgent|stripUrlQuery):\s*(true|false)\b/g,
  )) {
    const field = hit[1];
    const value = hit[2];
    if (field !== undefined && value !== undefined) fields.set(field, value === "true");
  }
  const out = new Map<string, boolean>();
  for (const hit of configSource.matchAll(PRIVACY_FIELD)) {
    const name = hit[1];
    const field = hit[2];
    const value = field === undefined ? undefined : fields.get(field);
    if (name === undefined || value === undefined) {
      throw new Error("privacy parser fallback is not a DEFAULT_PRIVACY field");
    }
    out.set(name, value);
  }
  return out;
}

function tablePrivacyDefaults(privacyGuide: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const hit of privacyGuide.matchAll(
    /\|\s*`(PRIVACY_[A-Z0-9_]+)`\s*\|\s*`(true|false)`\s*\|/g,
  )) {
    const name = hit[1];
    const value = hit[2];
    if (name !== undefined && value !== undefined) out.set(name, value === "true");
  }
  return out;
}

function operationsPrivacyDefaults(operations: string): Map<string, boolean> {
  const ops = operations.match(
    /`(PRIVACY_COLLECT_IP)`,\s*`(PRIVACY_COLLECT_USER_AGENT)`,\s*`(PRIVACY_STRIP_URL_QUERY)`[\s\S]{0,500}?Defaults:\s*`(true|false)`,\s*`(true|false)`,\s*`(true|false)`/,
  );
  const out = new Map<string, boolean>();
  if (!ops) return out;
  const names = [ops[1], ops[2], ops[3]];
  const values = [ops[4], ops[5], ops[6]];
  for (const [index, name] of names.entries()) {
    const value = values[index];
    if (name !== undefined && value !== undefined) out.set(name, value === "true");
  }
  return out;
}

const PRIVACY_VARS = [
  "PRIVACY_COLLECT_IP",
  "PRIVACY_COLLECT_USER_AGENT",
  "PRIVACY_STRIP_URL_QUERY",
] as const;

export function privacyDefaultProblems(
  hygieneSource: string,
  configSource: string,
  privacyGuide: string,
  operations: string,
): string[] {
  const parser = privacyDefaultsFromParser(hygieneSource, configSource);
  const table = tablePrivacyDefaults(privacyGuide);
  const ops = operationsPrivacyDefaults(operations);
  const problems: string[] = [];
  for (const name of PRIVACY_VARS) {
    const want = parser.get(name);
    if (want === undefined) problems.push(`parser has no default for ${name}`);
    if (!table.has(name)) problems.push(`privacy guide has no default for ${name}`);
    else if (table.get(name) !== want) {
      problems.push(`${name}: parser ${String(want)} privacy guide ${String(table.get(name))}`);
    }
    if (!ops.has(name)) problems.push(`operations.md has no default for ${name}`);
    else if (ops.get(name) !== want) {
      problems.push(`${name}: parser ${String(want)} operations.md ${String(ops.get(name))}`);
    }
  }
  return problems;
}

/** `cacheTtlSeconds` literals next to a tool name. */
export function cacheTtlsFromToolSources(sources: readonly string[]): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const source of sources) {
    const name = source.match(/\bname:\s*"([a-z0-9_]+)"/)?.[1];
    const ttl = source.match(/\bcacheTtlSeconds:\s*(null|\d+)/)?.[1];
    if (name === undefined || ttl === undefined) continue;
    out.set(name, ttl === "null" ? null : Number(ttl));
  }
  return out;
}

function documentedCacheTtls(operations: string): Map<string, number | null> {
  const sentence = operations.match(/caches [\s\S]*?are not cached/)?.[0] ?? "";
  const out = new Map<string, number | null>();
  for (const hit of sentence.matchAll(/`([a-z0-9_]+)`\s*\((\d+)\s*min\)/g)) {
    const name = hit[1];
    const minutes = hit[2];
    if (name !== undefined && minutes !== undefined) out.set(name, Number(minutes) * 60);
  }
  const uncached = sentence.match(
    /((?:`[a-z0-9_]+`(?:,\s*)?)+(?:\s+and\s+`[a-z0-9_]+`)?) are not cached/,
  );
  for (const hit of uncached?.[1]?.matchAll(/`([a-z0-9_]+)`/g) ?? []) {
    const name = hit[1];
    if (name !== undefined) out.set(name, null);
  }
  return out;
}

export function cacheTtlProblems(operations: string, toolSources: readonly string[]): string[] {
  const documented = documentedCacheTtls(operations);
  const code = cacheTtlsFromToolSources(toolSources);
  const problems: string[] = [];
  const names = new Set([...documented.keys(), ...code.keys()]);
  for (const name of [...names].sort()) {
    if (!documented.has(name)) problems.push(`operations.md does not name ${name}`);
    else if (!code.has(name)) problems.push(`no cacheTtlSeconds for ${name}`);
    else if (documented.get(name) !== code.get(name)) {
      problems.push(
        `${name}: operations.md ${String(documented.get(name))} cacheTtlSeconds ${String(code.get(name))}`,
      );
    }
  }
  return problems;
}
