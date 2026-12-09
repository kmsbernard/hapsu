/**
 * Instance names and every resource name derived from one.
 *
 * Until the operational streams are frozen (work plan gate G2), every deployment is disposable,
 * so only one naming scheme is allowed, the same one poc/lib/provision/provision.py uses:
 *
 *   hapsu-<label>-<6 random characters>      e.g. hapsu-d1-k3x9qa
 *
 * `<label>` is 1-12 lowercase letters or digits; the suffix is 6. Teardown refuses any name of
 * another shape, so it can never reach production names (`events_stream`, `hapsu-ingest`) or
 * the hand-deployed `hapsu-*-staging` Workers, and it refuses the protected account resources names
 * (`assertTeardownAllowed`). Init and upgrade use the same decision (`assertInstanceOperationAllowed`)
 * for a flag, a generated name, a config preselect, and an interactive answer. The pattern and
 * that list live in instance-guard.ts.
 * TODO(N1): issue N1 (#57) replaces the pattern; move the guard with it.
 * Every resource of an instance starts with the instance name (with `_` for `-` where
 * Pipelines forbids hyphens), so `provision.py list` also reports what an instance left behind.
 */

import { randomInt } from "node:crypto";
import { UsageError } from "../io.ts";
import { INSTANCE_RE, teardownNameDecision } from "./instance-guard.ts";

export {
  E2E_FALLBACK_RE,
  fallbackTeardownTarget,
  IMPORT_FALLBACK_RE,
  INSTANCE_RE,
  PROTECTED_INSTANCE_NAMES,
  teardownNameDecision,
} from "./instance-guard.ts";
export const LABEL_RE = /^[a-z0-9]{1,12}$/;
export const NAMING_RULE =
  "hapsu-<label>-<6 chars>: <label> is 1-12 lowercase letters or digits, then 6 lowercase " +
  "letters or digits (for example hapsu-d1-k3x9qa)";

/** Iceberg namespace of both tables; the MCP and jobs Workers default to it too. */
export const NAMESPACE = "hapsu";
export const TABLES = ["events", "identity_edges"] as const;
export type Table = (typeof TABLES)[number];
export const APPS = ["ingest", "mcp", "jobs"] as const;
export type App = (typeof APPS)[number];

export interface InstanceNames {
  readonly instance: string;
  readonly bucket: string;
  readonly stream: Readonly<Record<Table, string>>;
  readonly sink: Readonly<Record<Table, string>>;
  readonly pipeline: Readonly<Record<Table, string>>;
  readonly worker: Readonly<Record<App, string>>;
  /** Workflows of the jobs Worker (account-wide namespace, so they carry the instance). */
  readonly ttlWorkflow: string;
  readonly gdprWorkflow: string;
  readonly importWorkflow: string;
  /** Every Workflow the jobs Worker declares. */
  readonly workflows: readonly string[];
  /** Workers Rate Limiting namespace IDs of the ingest Worker, unique per instance. */
  readonly rateLimitNamespaces: {
    readonly key: string;
    readonly ip: string;
    readonly bytes: string;
  };
}

/** Throws a UsageError unless `name` matches the instance naming scheme. */
export function checkInstanceName(name: string): string {
  const n = name.trim();
  if (!INSTANCE_RE.test(n)) {
    throw new UsageError(
      `refusing instance name "${name}": expected ${NAMING_RULE}. Production names are not ` +
        "allowed before the stream schema freeze.",
    );
  }
  return n;
}

/**
 * The name `hapsu teardown` may delete. Refuses a protected account resources instance and any
 * name outside the instance pattern, before a request is made.
 */
export function assertTeardownAllowed(name: string): string {
  const decision = teardownNameDecision(name);
  if (!decision.ok && decision.reason === "protected") {
    throw new UsageError(
      `refusing to tear down "${decision.name}": it is listed in protected account resources and must not be deleted`,
    );
  }
  return checkInstanceName(name);
}

/**
 * The name `hapsu init` or `hapsu upgrade` may target. Same decision as teardown:
 * a section 7 name is refused even when it also fails the instance pattern.
 */
export function assertInstanceOperationAllowed(
  name: string,
  operation: "init" | "upgrade",
): string {
  const decision = teardownNameDecision(name);
  if (!decision.ok && decision.reason === "protected") {
    throw new UsageError(
      `refusing to ${operation} "${decision.name}": it is listed in protected account resources and must not be modified`,
    );
  }
  return checkInstanceName(name);
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Throws a UsageError unless `label` matches the instance label rule. */
export function checkLabel(label: string): string {
  if (!LABEL_RE.test(label)) {
    throw new UsageError(
      `--label "${label}": use 1-12 lowercase letters or digits, for example d1`,
    );
  }
  return label;
}

export function newInstanceName(
  label: string,
  random: (max: number) => number = randomInt,
): string {
  checkLabel(label);
  let suffix = "";
  for (let i = 0; i < 6; i++) suffix += ALPHABET[random(ALPHABET.length)];
  return `hapsu-${label}-${suffix}`;
}

/** FNV-1a, for a stable per-instance number; not a security function. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.codePointAt(0) as number;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function instanceNames(name: string): InstanceNames {
  const instance = checkInstanceName(name);
  const ident = instance.replaceAll("-", "_");
  const per = (suffix: string) =>
    Object.fromEntries(TABLES.map((t) => [t, `${ident}_${t}_${suffix}`])) as Record<Table, string>;
  // Rate limiter namespace IDs are positive integers unique in the account. The staging and
  // local configs use 4101-4203; instances take three consecutive IDs from 1,000,000 up.
  const base = 1_000_000 + (fnv1a(instance) % 600_000_000) * 3;
  return {
    instance,
    bucket: instance,
    stream: per("stream"),
    sink: per("sink"),
    pipeline: per("pipeline"),
    worker: {
      ingest: `${instance}-ingest`,
      mcp: `${instance}-mcp`,
      jobs: `${instance}-jobs`,
    },
    ttlWorkflow: `${instance}-jobs-ttl`,
    gdprWorkflow: `${instance}-jobs-gdpr`,
    importWorkflow: `${instance}-jobs-import`,
    workflows: [`${instance}-jobs-ttl`, `${instance}-jobs-gdpr`, `${instance}-jobs-import`],
    rateLimitNamespaces: { key: String(base), ip: String(base + 1), bytes: String(base + 2) },
  };
}

/** True when `resourceName` belongs to instance `name` (used to filter account listings). */
export function belongsTo(resourceName: string, name: string): boolean {
  const ident = name.replaceAll("-", "_");
  return (
    resourceName === name ||
    resourceName.startsWith(`${name}-`) ||
    resourceName.startsWith(`${ident}_`)
  );
}
