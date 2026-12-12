// Shared helpers for the RevenueCat L2 trigger scripts.
// No network. Callers pass fetch in when a live call is actually allowed.
// Credential values are read from credentials.env only, never from the environment.

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const API_ORIGIN = "https://api.revenuecat.com";
export const WEBHOOK_COLLECTION = "/v2/projects";
export const INGEST_WEBHOOK_PATH = "/webhooks/revenuecat";
export const MIN_PURCHASES_JS = "1.15.0";
export const SDK_PACKAGE = "@revenuecat/purchases-js";
export const STATE_MARKER_FILENAME = "revenuecat-l2-state.json";

/** Committed recorder fake. Matches harness/credentials.json webhooks.revenuecat[0].token. */
export const RECORDER_FAKE_BEARER_VALUE = "Bearer FAKE_WEBHOOK_TOKEN_revenuecat";

export const CREDENTIAL_NAMES = {
  projectId: "HAPSU_HARNESS_REVENUECAT_PROJECT_ID",
  secretApiKey: "HAPSU_HARNESS_REVENUECAT_SECRET_API_KEY",
  testStoreApiKey: "HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY",
  webhookId: "HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID",
  webhookAuthorization: "HAPSU_HARNESS_REVENUECAT_WEBHOOK_AUTHORIZATION",
  signingSecret: "HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET",
} as const;

export const CREDENTIAL_NAME_LIST = Object.values(CREDENTIAL_NAMES);

export const L2_ACTIONS = [
  "create_project",
  "keys",
  "tunnel",
  "webhook",
  "test_store_purchase",
] as const;

export type L2Action = (typeof L2_ACTIONS)[number];

/**
 * Labels tried, in order, on the Test Store purchase modal.
 * The Test Store doc says the modal has a success control, a failure control, and a cancel
 * control, and it does not name them. "Test valid purchase" is the native SDK alert label
 * (react-native-purchases PR 1724). The purchases-js label is unverified until the first run.
 */
export const SUCCESS_BUTTON_LABELS = [
  "Test valid purchase",
  "Test Valid Purchase",
  "Successful purchase",
] as const;

const PLACEHOLDER_RE = /^<[^>]+>$/;
const DENY_APPROVER = /^(todo|changeme|placeholder|unknown|tbd)$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,255}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface ScriptResult {
  readonly exitCode: number;
  readonly stdout: string;
}

export function repoRoot(): string {
  return path.resolve(import.meta.dirname, "../../../../../");
}

export function resolveStateDir(options: {
  readonly flag?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
}): string {
  if (options.flag && options.flag.length > 0) return path.resolve(options.flag);
  const fromEnv = options.env.HAPSU_HARNESS_STATE_DIR;
  if (fromEnv && fromEnv.length > 0) return path.resolve(fromEnv);
  const xdg = options.env.XDG_STATE_HOME;
  if (xdg && xdg.length > 0) return path.resolve(xdg, "hapsu-harness");
  return path.resolve(options.home, ".local", "state", "hapsu-harness");
}

export function isInsideRepo(dir: string, root = repoRoot()): boolean {
  const resolved = path.resolve(dir);
  const repo = path.resolve(root);
  return resolved === repo || resolved.startsWith(repo + path.sep);
}

export function parseCredentialsEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (/^[A-Z0-9_]+$/.test(key) && value.length > 0) result[key] = value;
  }
  return result;
}

export function fileMode(file: string): number | undefined {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return undefined;
  }
}

export function modeIsPrivate(mode: number): boolean {
  return (mode & 0o077) === 0;
}

export interface CredentialFile {
  readonly path: string;
  readonly exists: boolean;
  readonly mode: number | undefined;
  readonly privateOk: boolean;
  readonly values: Record<string, string>;
  readonly error?: string | undefined;
}

export function readCredentialFile(file: string): CredentialFile {
  const mode = fileMode(file);
  if (mode === undefined) {
    return { path: file, exists: false, mode: undefined, privateOk: false, values: {} };
  }
  if (!modeIsPrivate(mode)) {
    return {
      path: file,
      exists: true,
      mode,
      privateOk: false,
      values: {},
      error: `credentials.env mode ${mode.toString(8).padStart(3, "0")} is wider than 0600`,
    };
  }
  const values = parseCredentialsEnv(readFileSync(file, "utf8"));
  return { path: file, exists: true, mode, privateOk: true, values };
}

const SAFE_VALUE = /^[A-Za-z0-9._~+/=-]+$/;

export function credentialValueOk(key: string, value: string): boolean {
  if (value.length === 0 || value.length > 5000) return false;
  if (key === CREDENTIAL_NAMES.webhookAuthorization) return bearerMatchesRecorder(value);
  if (key === CREDENTIAL_NAMES.secretApiKey && !value.startsWith("sk_")) return false;
  return SAFE_VALUE.test(value);
}

export function writeCredentialValues(
  file: string,
  updates: Readonly<Record<string, string>>,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  for (const [key, value] of Object.entries(updates)) {
    if (!(CREDENTIAL_NAME_LIST as readonly string[]).includes(key)) {
      return {
        ok: false,
        detail: "refusing to store a name that is not a RevenueCat L2 credential",
      };
    }
    if (!credentialValueOk(key, value)) {
      return { ok: false, detail: `refusing to store ${key}: empty or unsupported characters` };
    }
  }
  const dir = path.dirname(file);
  if (!statExists(dir)) return { ok: false, detail: "harness state directory does not exist" };
  const existing = fileMode(file);
  let text = "";
  if (existing !== undefined) {
    if (!modeIsPrivate(existing)) {
      return {
        ok: false,
        detail: `credentials.env mode ${existing.toString(8).padStart(3, "0")} is wider than 0600`,
      };
    }
    text = readFileSync(file, "utf8");
  }
  const lines = text.split(/\r?\n/);
  const seen = new Set<string>();
  const next = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return line;
    const key = trimmed.slice(0, eq).trim();
    const replacement = updates[key];
    if (replacement !== undefined) {
      seen.add(key);
      return `${key}=${replacement}`;
    }
    return line;
  });
  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) next.push(`${key}=${value}`);
  }
  while (next.length > 0 && next[next.length - 1] === "") next.pop();
  next.push("");
  const tmp = path.join(
    dir,
    `.credentials.env.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  writeFileSync(tmp, next.join("\n"), { mode: 0o600, flag: "w" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
  return { ok: true };
}

export function removeCredentialKey(
  file: string,
  keyToRemove: string,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  if (!(CREDENTIAL_NAME_LIST as readonly string[]).includes(keyToRemove)) {
    return {
      ok: false,
      detail: "refusing to remove a name that is not a RevenueCat L2 credential",
    };
  }
  const existing = fileMode(file);
  if (existing === undefined) return { ok: true };
  if (!modeIsPrivate(existing)) {
    return {
      ok: false,
      detail: `credentials.env mode ${existing.toString(8).padStart(3, "0")} is wider than 0600`,
    };
  }
  try {
    const text = readFileSync(file, "utf8");
    const next = text.split(/\r?\n/).filter((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) return true;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) return true;
      return trimmed.slice(0, eq).trim() !== keyToRemove;
    });
    while (next.length > 0 && next[next.length - 1] === "") next.pop();
    next.push("");
    const dir = path.dirname(file);
    const tmp = path.join(
      dir,
      `.credentials.env.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    writeFileSync(tmp, next.join("\n"), { mode: 0o600, flag: "w" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    chmodSync(file, 0o600);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : "failed to update credentials.env",
    };
  }
}

export interface OwnershipMarker {
  readonly version: 1;
  readonly status: "active" | "uncertain_create";
  readonly name: string;
  readonly created_at: string;
  readonly detail?: string | undefined;
}

export type OwnershipMarkerRead =
  | { readonly kind: "none" }
  | { readonly kind: "ok"; readonly marker: OwnershipMarker }
  | { readonly kind: "corrupt"; readonly detail: string };

export function readOwnershipMarker(stateDir: string): OwnershipMarkerRead {
  const file = path.join(stateDir, STATE_MARKER_FILENAME);
  if (!statExists(file)) return { kind: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return { kind: "corrupt", detail: `${STATE_MARKER_FILENAME} is not valid JSON` };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "corrupt", detail: `${STATE_MARKER_FILENAME} must be a JSON object` };
  }
  const row = parsed as Record<string, unknown>;
  if (
    row.version !== 1 ||
    (row.status !== "active" && row.status !== "uncertain_create") ||
    typeof row.name !== "string" ||
    typeof row.created_at !== "string"
  ) {
    return { kind: "corrupt", detail: `${STATE_MARKER_FILENAME} has invalid fields` };
  }
  return {
    kind: "ok",
    marker: {
      version: 1,
      status: row.status,
      name: row.name,
      created_at: row.created_at,
      ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
    },
  };
}

export function writeOwnershipMarker(
  stateDir: string,
  marker: OwnershipMarker,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const file = path.join(stateDir, STATE_MARKER_FILENAME);
  const tmp = path.join(
    stateDir,
    `.${STATE_MARKER_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600, flag: "w" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    chmodSync(file, 0o600);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : `failed to write ${STATE_MARKER_FILENAME}`,
    };
  }
}

export function clearOwnershipMarker(
  stateDir: string,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const file = path.join(stateDir, STATE_MARKER_FILENAME);
  try {
    rmSync(file, { force: true });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : `failed to remove ${STATE_MARKER_FILENAME}`,
    };
  }
}

function statExists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  const sorted = [...secrets]
    .filter((secret) => secret.length >= 8)
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) out = out.split(secret).join("<redacted>");
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer <redacted>");
  out = out.replace(/\b(?:sk|dk)_[A-Za-z0-9_]{8,}/g, "<redacted>");
  return out;
}

const SECRET_KEY_RE = /secret|authorization|api_key|token|password/i;

export function redactJson(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => redactJson(item, secrets));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY_RE.test(key) ? "<redacted>" : redactJson(item, secrets);
    }
    return out;
  }
  return value;
}

export function secretValues(values: Readonly<Record<string, string>>): string[] {
  const out = new Set<string>();
  for (const value of Object.values(values)) {
    if (value.length >= 8) out.add(value);
    const bearer = /^Bearer\s+(\S+)$/i.exec(value);
    if (bearer?.[1] && bearer[1].length >= 8) out.add(bearer[1]);
  }
  return [...out];
}

export interface ApprovalOk {
  readonly ok: true;
  readonly approvedBy: "PM" | "maintainer";
  readonly maxCost: number;
  readonly runningTotal: number;
}

export interface ApprovalNo {
  readonly ok: false;
  readonly detail: string;
}

export function evaluateApproval(raw: unknown, action: string): ApprovalOk | ApprovalNo {
  if (!L2_ACTIONS.includes(action as L2Action)) {
    return { ok: false, detail: `unknown action ${action}` };
  }
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, detail: "approvals.json is missing or is not a JSON object" };
  }
  const root = raw as Record<string, unknown>;
  if (root.version !== 1) {
    return { ok: false, detail: "approvals.json version must be 1" };
  }
  const record = root.revenuecat_l2;
  if (typeof record !== "object" || record === null) {
    return { ok: false, detail: "approvals.json has no revenuecat_l2 record" };
  }
  const row = record as Record<string, unknown>;
  const by = typeof row.approved_by === "string" ? row.approved_by.trim() : "";
  if (by.length === 0 || PLACEHOLDER_RE.test(by) || DENY_APPROVER.test(by)) {
    return { ok: false, detail: "revenuecat_l2.approved_by is missing or a placeholder" };
  }
  // Keep accepting legacy "PM" records alongside "maintainer" for backwards compatibility.
  const canonical = by.toLowerCase();
  if (canonical !== "pm" && canonical !== "maintainer") {
    return {
      ok: false,
      detail: "revenuecat_l2.approved_by must be maintainer",
    };
  }
  const at = typeof row.approved_at === "string" ? row.approved_at.trim() : "";
  if (at.length === 0 || PLACEHOLDER_RE.test(at) || Number.isNaN(Date.parse(at))) {
    return { ok: false, detail: "revenuecat_l2.approved_at must be a date" };
  }
  const maxCost = row.max_cost_usd_per_month;
  const running = row.running_total_usd_per_month;
  if (typeof maxCost !== "number" || !Number.isFinite(maxCost) || maxCost < 0) {
    return { ok: false, detail: "revenuecat_l2.max_cost_usd_per_month must be a number >= 0" };
  }
  if (typeof running !== "number" || !Number.isFinite(running) || running < 0) {
    return {
      ok: false,
      detail: "revenuecat_l2.running_total_usd_per_month must be a number >= 0",
    };
  }
  if (running > 100 && canonical !== "maintainer") {
    return {
      ok: false,
      detail: "running total above the project's cost ceiling requires approved_by maintainer",
    };
  }
  if (!Array.isArray(row.actions) || !row.actions.every((item) => typeof item === "string")) {
    return { ok: false, detail: "revenuecat_l2.actions must be an array of strings" };
  }
  if (!row.actions.includes(action)) {
    return { ok: false, detail: `revenuecat_l2.actions does not include ${action}` };
  }
  return {
    ok: true,
    approvedBy: canonical === "pm" ? "PM" : "maintainer",
    maxCost,
    runningTotal: running,
  };
}

export function readApprovals(file: string): {
  readonly raw: unknown;
  readonly missing: boolean;
  readonly detail?: string;
} {
  if (!statExists(file))
    return { raw: undefined, missing: true, detail: "approvals.json is missing" };
  try {
    return { raw: JSON.parse(readFileSync(file, "utf8")) as unknown, missing: false };
  } catch {
    return { raw: undefined, missing: false, detail: "approvals.json is not JSON" };
  }
}

export type ProjectAuth =
  | { readonly ok: true; readonly projectId: string }
  | {
      readonly ok: false;
      readonly status: "BLOCKED_ENV" | "BLOCKED_CREDENTIALS";
      readonly detail: string;
    };

export interface LoadedState {
  readonly stateDir: string;
  readonly credentials: CredentialFile;
  readonly approvalsFile: string;
  readonly approvalsRaw: unknown;
  readonly approvalsDetail?: string | undefined;
  readonly projectAuth: ProjectAuth;
}

export function loadState(
  stateDir: string,
): LoadedState | { readonly error: string; readonly status: "BLOCKED_ENV" } {
  if (isInsideRepo(stateDir)) {
    return { error: "state dir must not be inside the repo", status: "BLOCKED_ENV" };
  }
  if (!statExists(stateDir)) {
    return { error: "harness state directory does not exist", status: "BLOCKED_ENV" };
  }
  const credentials = readCredentialFile(path.join(stateDir, "credentials.env"));
  const approvals = readApprovals(path.join(stateDir, "approvals.json"));
  const projectAuth = authorizeScratchProject(
    path.join(stateDir, "projects.json"),
    credentials.privateOk ? credentials.values[CREDENTIAL_NAMES.projectId] : undefined,
  );
  return {
    stateDir,
    credentials,
    approvalsFile: path.join(stateDir, "approvals.json"),
    approvalsRaw: approvals.raw,
    ...(approvals.detail !== undefined ? { approvalsDetail: approvals.detail } : {}),
    projectAuth,
  };
}

const VALID_PROJECT_ROLES = new Set<string>(["scratch", "seeded", "sample"]);

export function authorizeScratchProject(file: string, projectId: string | undefined): ProjectAuth {
  if (!statExists(file)) {
    return { ok: false, status: "BLOCKED_ENV", detail: "projects.json is missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return { ok: false, status: "BLOCKED_ENV", detail: "projects.json is not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, status: "BLOCKED_ENV", detail: "projects.json must be a JSON object" };
  }
  const root = parsed as { version?: unknown; projects?: unknown };
  if (root.version !== 1) {
    return { ok: false, status: "BLOCKED_ENV", detail: "projects.json version must be 1" };
  }
  if (!Array.isArray(root.projects)) {
    return {
      ok: false,
      status: "BLOCKED_ENV",
      detail: "projects.json must contain a projects array",
    };
  }
  const seenProjectIds = new Map<string, string>();
  const seenServiceRoles = new Set<string>();
  const rcEntries: { readonly role: string; readonly host: string; readonly projectId: string }[] =
    [];
  for (let i = 0; i < root.projects.length; i++) {
    const entry = root.projects[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return {
        ok: false,
        status: "BLOCKED_ENV",
        detail: `projects.json projects[${i}] must be an object`,
      };
    }
    const row = entry as Record<string, unknown>;
    const service = typeof row.service === "string" ? row.service.trim() : "";
    const role = typeof row.role === "string" ? row.role.trim() : "";
    const host = typeof row.host === "string" ? row.host.trim() : "";
    const pid = typeof row.project_id === "string" ? row.project_id.trim() : "";
    if (!service || !VALID_PROJECT_ROLES.has(role) || !/^https?:\/\//i.test(host)) {
      return {
        ok: false,
        status: "BLOCKED_ENV",
        detail: `projects.json projects[${i}] has invalid service, role, or host`,
      };
    }
    if (!pid || PLACEHOLDER_RE.test(pid)) {
      return {
        ok: false,
        status: "BLOCKED_ENV",
        detail: `projects.json projects[${i}] has missing or placeholder project_id`,
      };
    }
    const pidKey = `${service}:${pid}`;
    if (seenProjectIds.has(pidKey)) {
      return {
        ok: false,
        status: "BLOCKED_ENV",
        detail: `projects.json lists ${service} project under multiple roles`,
      };
    }
    seenProjectIds.set(pidKey, role);
    const srKey = `${service}:${role}`;
    if (seenServiceRoles.has(srKey)) {
      return {
        ok: false,
        status: "BLOCKED_ENV",
        detail: `projects.json has duplicate ${service} ${role} entry`,
      };
    }
    seenServiceRoles.add(srKey);
    if (service === "revenuecat") rcEntries.push({ role, host, projectId: pid });
  }
  if (!projectId || !validId(projectId)) {
    return {
      ok: false,
      status: "BLOCKED_CREDENTIALS",
      detail: `${CREDENTIAL_NAMES.projectId} is missing or not an id`,
    };
  }
  const match = rcEntries.find((entry) => entry.projectId === projectId);
  if (!match) {
    return {
      ok: false,
      status: "BLOCKED_CREDENTIALS",
      detail:
        "project id is not listed as an authorized revenuecat scratch project in projects.json",
    };
  }
  if (match.role !== "scratch") {
    return {
      ok: false,
      status: "BLOCKED_CREDENTIALS",
      detail: `project id is listed in projects.json as revenuecat ${match.role}; only revenuecat scratch is allowed`,
    };
  }
  let hostOrigin: string;
  try {
    hostOrigin = new URL(match.host).origin;
  } catch {
    return {
      ok: false,
      status: "BLOCKED_ENV",
      detail: "revenuecat scratch entry host in projects.json is not a valid URL",
    };
  }
  if (hostOrigin !== API_ORIGIN) {
    return {
      ok: false,
      status: "BLOCKED_ENV",
      detail: `revenuecat scratch entry host in projects.json must be ${API_ORIGIN}`,
    };
  }
  return { ok: true, projectId };
}

export function lines(fields: Readonly<Record<string, string | number | boolean>>): string {
  return `${Object.entries(fields)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join("\n")}\n`;
}

export function blocked(
  status: string,
  detail: string,
  extra: Readonly<Record<string, string>> = {},
): ScriptResult {
  return {
    exitCode: 2,
    stdout: lines({ status, detail, network: "none", ...extra }),
  };
}

export function isHttpsPublicUrl(
  value: string,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly detail: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, detail: "webhook url is not a URL" };
  }
  if (url.protocol !== "https:") return { ok: false, detail: "webhook url must be https" };
  if (url.username !== "" || url.password !== "")
    return { ok: false, detail: "webhook url must not contain credentials" };
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".localhost")
  ) {
    return { ok: false, detail: "webhook url must not be local" };
  }
  if (url.pathname !== INGEST_WEBHOOK_PATH) {
    return { ok: false, detail: `webhook url path must be ${INGEST_WEBHOOK_PATH}` };
  }
  return { ok: true, url };
}

export function validId(value: string): boolean {
  return ID_RE.test(value);
}

export function validName(value: string): boolean {
  return NAME_RE.test(value);
}

export interface HttpPlan {
  readonly method: "GET" | "POST" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export function webhookCollectionUrl(projectId: string): string {
  return `${API_ORIGIN}${WEBHOOK_COLLECTION}/${encodeURIComponent(projectId)}/integrations/webhooks`;
}

export function buildCreatePlan(input: {
  readonly projectId: string;
  readonly secretApiKey: string;
  readonly webhookUrl: string;
  readonly authorizationHeader: string;
  readonly name: string;
}): HttpPlan {
  return {
    method: "POST",
    url: webhookCollectionUrl(input.projectId),
    headers: {
      Authorization: `Bearer ${input.secretApiKey}`,
      "Content-Type": "application/json",
    },
    body: {
      name: input.name,
      url: input.webhookUrl,
      authorization_header: input.authorizationHeader,
      environment: null,
      status: "active",
    },
  };
}

export function buildListPlan(projectId: string, secretApiKey: string, pageUrl?: string): HttpPlan {
  return {
    method: "GET",
    url: pageUrl ?? webhookCollectionUrl(projectId),
    headers: { Authorization: `Bearer ${secretApiKey}` },
  };
}

export function buildDeletePlan(
  projectId: string,
  webhookId: string,
  secretApiKey: string,
): HttpPlan {
  return {
    method: "DELETE",
    url: `${webhookCollectionUrl(projectId)}/${encodeURIComponent(webhookId)}`,
    headers: { Authorization: `Bearer ${secretApiKey}` },
  };
}

export function renderPlan(plan: HttpPlan, secrets: readonly string[]): string {
  const shown = {
    method: plan.method,
    url: redactText(plan.url, secrets),
    headers: redactJson(plan.headers, secrets),
    ...(plan.body !== undefined ? { body: redactJson(plan.body, secrets) } : {}),
  };
  return `${JSON.stringify(shown, null, 2)}\n`;
}

export function bearerMatchesRecorder(value: string): boolean {
  const left = Buffer.from(value);
  const right = Buffer.from(RECORDER_FAKE_BEARER_VALUE);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function defaultWebhookName(now: Date): string {
  return `hapsu-l2-${now.toISOString().slice(0, 10)}`;
}

export function versionAtLeast(actual: string, floor: string): boolean {
  const [actualMain, actualPre] = actual.split("-", 2);
  const actualParts = (actualMain ?? "").split(".").map((part) => Number(part));
  const floorParts = floor.split(".").map((part) => Number(part));
  if (
    actualParts.some((part) => !Number.isInteger(part)) ||
    floorParts.some((part) => !Number.isInteger(part))
  ) {
    return false;
  }
  const width = Math.max(actualParts.length, floorParts.length);
  for (let i = 0; i < width; i++) {
    const left = actualParts[i] ?? 0;
    const right = floorParts[i] ?? 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return actualPre === undefined || actualPre.length === 0;
}

export function matchSuccessButton(names: readonly string[]): string | undefined {
  for (const want of SUCCESS_BUTTON_LABELS) {
    const found = names.find((name) => name.trim().toLowerCase() === want.toLowerCase());
    if (found !== undefined) return found;
  }
  return undefined;
}

export function purchasePlanText(input: {
  readonly appUserId: string;
  readonly packageId: string | undefined;
  readonly approval: string;
  readonly projectAuthorized: string;
}): string {
  return lines({
    status: "dry-run",
    sdk: SDK_PACKAGE,
    min_version: MIN_PURCHASES_JS,
    app_user_id: input.appUserId,
    api_key: "<redacted>",
    calls: "Purchases.configure; Purchases.getOfferings; Purchases.purchase",
    package: input.packageId ?? "<first package of the current offering>",
    success_labels: SUCCESS_BUTTON_LABELS.join(" | "),
    approval: input.approval,
    project_authorized: input.projectAuthorized,
    network: "none",
  });
}

export function safeAppUserId(
  value: string | undefined,
  randomHex: () => string,
): string | { readonly detail: string } {
  if (value === undefined || value.length === 0) return `hapsu_l2_${randomHex()}`;
  if (value.includes("@") || !/^[A-Za-z0-9._:-]{1,80}$/.test(value)) {
    return { detail: "app user id must be synthetic: no email, only letters, digits, and ._: -" };
  }
  return value;
}

export function sameOriginPage(next: string, projectId: string): string | undefined {
  const base = webhookCollectionUrl(projectId);
  let url: URL;
  try {
    url = new URL(next, API_ORIGIN);
  } catch {
    return undefined;
  }
  if (url.origin !== API_ORIGIN) return undefined;
  if (
    !url.pathname.startsWith(
      `${WEBHOOK_COLLECTION}/${encodeURIComponent(projectId)}/integrations/webhooks`,
    )
  ) {
    return undefined;
  }
  if (url.toString() === base && !next.includes("starting_after")) return undefined;
  return url.toString();
}

export function publicIntegration(row: unknown): Record<string, unknown> | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  const src = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    "id",
    "name",
    "url",
    "environment",
    "status",
    "event_types",
    "app_id",
    "created_at",
  ]) {
    if (key in src) out[key] = src[key];
  }
  return out;
}

export function signingSecretOf(row: unknown): string | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  const value = (row as { signing_secret?: unknown }).signing_secret;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function makeTempStateDir(): string {
  const dir = path.join(
    tmpdir(),
    `hapsu-rc-l2-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

export function writeApprovals(
  dir: string,
  actions: readonly string[],
  runningTotal = 0,
  approvedBy = "PM",
): void {
  const body = {
    version: 1,
    revenuecat_l2: {
      approved_by: approvedBy,
      approved_at: "2026-12-09T00:00:00Z",
      max_cost_usd_per_month: 0,
      running_total_usd_per_month: runningTotal,
      actions,
    },
  };
  writeFileSync(path.join(dir, "approvals.json"), `${JSON.stringify(body, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function writePrivateCredentials(
  dir: string,
  values: Readonly<Record<string, string>>,
): void {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  const file = path.join(dir, "credentials.env");
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function writeScratchProject(dir: string, projectId: string): void {
  const body = {
    version: 1,
    projects: [
      {
        service: "revenuecat",
        role: "scratch",
        host: API_ORIGIN,
        project_id: projectId,
        note: "RevenueCat L2 throwaway project",
      },
    ],
  };
  writeFileSync(path.join(dir, "projects.json"), `${JSON.stringify(body, null, 2)}\n`, {
    mode: 0o600,
  });
}
