// State directory schemas and validation for ~/.local/state/hapsu-harness/ (§9.5, §9.6).
// Pure Web-Standard logic (no Node fs imports) so validation is reusable everywhere.

export type ProjectRole = "scratch" | "seeded" | "sample";

export interface HarnessProjectEntry {
  /** Service identifier matching a ServiceHarness (e.g. "posthog", "mixpanel", "segment"). */
  readonly service: string;
  /** Role of this vendor project/source. A project ID may appear under at most one role. */
  readonly role: ProjectRole;
  /** API / ingest host for this project's region (e.g. "https://us.posthog.com"). */
  readonly host: string;
  /** Vendor project ID (or source ID for services partitioned by source). */
  readonly project_id: string;
  /** Optional export/app host when distinct from the ingest host. */
  readonly export_host?: string | undefined;
  /** Optional human note (plan tier, org name, etc. — never secrets). */
  readonly note?: string | undefined;
}

export interface ProjectsConfig {
  readonly version: 1;
  readonly projects: readonly HarnessProjectEntry[];
}

export interface ApprovalsConfig {
  readonly version: 1;
  readonly import_level_3?:
    | {
        readonly approved_by: string;
        readonly approved_at: string;
        readonly max_cost_usd_per_run: number;
        readonly note?: string | undefined;
      }
    | undefined;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

const VALID_ROLES = new Set<string>(["scratch", "seeded", "sample"]);
const PLACEHOLDER_RE = /^<[^>]+>$/;

export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER_RE.test(value.trim());
}

/**
 * Validates `projects.json` (§9.5):
 * - Every entry has valid `service`, `role`, `host`, and `project_id`.
 * - No `(service, project_id)` appears under more than one role (preflight fails otherwise).
 * - No `(service, role)` is duplicated.
 */
export function validateProjectsConfig(raw: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, errors: ["projects.json must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    errors.push(`projects.json version must be 1, got ${String(obj.version)}`);
  }
  if (!Array.isArray(obj.projects)) {
    return { ok: false, errors: [...errors, "projects.json must contain a `projects` array"] };
  }

  const seenProjectIds = new Map<string, string>();
  const seenServiceRoles = new Set<string>();

  for (let i = 0; i < obj.projects.length; i++) {
    const item = obj.projects[i];
    if (typeof item !== "object" || item === null) {
      errors.push(`projects[${i}] must be an object`);
      continue;
    }
    const entry = item as Record<string, unknown>;
    const service = typeof entry.service === "string" ? entry.service.trim() : "";
    const role = typeof entry.role === "string" ? entry.role.trim() : "";
    const host = typeof entry.host === "string" ? entry.host.trim() : "";
    const projectId = typeof entry.project_id === "string" ? entry.project_id.trim() : "";

    if (!service) errors.push(`projects[${i}].service must be a non-empty string`);
    if (!VALID_ROLES.has(role)) {
      errors.push(`projects[${i}].role must be one of scratch|seeded|sample, got "${role}"`);
    }
    if (!host || !/^https?:\/\//i.test(host)) {
      errors.push(`projects[${i}].host must be an http(s) URL`);
    }
    if (!projectId || isPlaceholderValue(projectId)) {
      errors.push(`projects[${i}].project_id must be a real non-placeholder string`);
    }

    if (service && projectId) {
      const pidKey = `${service}:${projectId}`;
      const existingRole = seenProjectIds.get(pidKey);
      if (existingRole !== undefined) {
        errors.push(
          `Project "${projectId}" for service "${service}" is listed under multiple roles ("${existingRole}" and "${role}")`,
        );
      } else {
        seenProjectIds.set(pidKey, role);
      }
    }

    if (service && role) {
      const srKey = `${service}:${role}`;
      if (seenServiceRoles.has(srKey)) {
        errors.push(`Duplicate role "${role}" for service "${service}"`);
      } else {
        seenServiceRoles.add(srKey);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Validates `approvals.json`, rejecting placeholders or non-numeric ceilings. */
export function validateApprovalsConfig(raw: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, errors: ["approvals.json must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    errors.push(`approvals.json version must be 1, got ${String(obj.version)}`);
  }
  if (obj.import_level_3 !== undefined) {
    if (typeof obj.import_level_3 !== "object" || obj.import_level_3 === null) {
      errors.push("approvals.json import_level_3 must be an object");
    } else {
      const imp = obj.import_level_3 as Record<string, unknown>;
      const by = typeof imp.approved_by === "string" ? imp.approved_by.trim() : "";
      const at = typeof imp.approved_at === "string" ? imp.approved_at.trim() : "";
      const cap = imp.max_cost_usd_per_run;
      if (!by || isPlaceholderValue(by)) {
        errors.push("approvals.json import_level_3.approved_by must be a non-placeholder string");
      }
      if (!at || isPlaceholderValue(at) || Number.isNaN(Date.parse(at))) {
        errors.push("approvals.json import_level_3.approved_at must be a valid date string");
      }
      if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) {
        errors.push("approvals.json import_level_3.max_cost_usd_per_run must be a positive number");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Parses `credentials.env` (`NAME=value` lines, ignoring blank lines and `#` comments).
 * Never logs or echoes values in errors.
 */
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
    if (/^[A-Z0-9_]+$/.test(key) && value.length > 0) {
      result[key] = value;
    }
  }
  return result;
}
