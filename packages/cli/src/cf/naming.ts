/**
 * Instance names and every resource name derived from one.
 *
 * Every instance uses a single naming scheme (docs/designs/instance-naming.md, issue #57):
 *
 *   hapsu-<label>      e.g. hapsu-prod, hapsu-e2ek3x9qa
 *
 * `<label>` is 1-18 lowercase letters or digits (no hyphen, no underscore) and cannot be one of
 * the reserved Worker config names (`ingest`, `mcp`, `jobs`). Disposable instances put a random
 * string in their label (`hapsu init --disposable [--label <tag>]`).
 *
 * Teardown refuses any name outside the scheme and any instance the operator protects
 * (`assertTeardownAllowed`, instance-guard.ts). Init and upgrade use the same decision
 * (`assertInstanceOperationAllowed`) for a flag, a generated name, a config preselect, and an
 * interactive answer. Ownership is checked by exact derived name or `<instance>-<app>` generated
 * name (never prefix matching), backed by explicit bucket and Worker ownership markers.
 */

import { randomInt } from "node:crypto";
import { UsageError } from "../io.ts";
import {
  DISPOSABLE_TAG_RE,
  INSTANCE_RE,
  LABEL_RE,
  type ProtectionContext,
  RESERVED_LABELS,
  teardownNameDecision,
} from "./instance-guard.ts";

export {
  DISPOSABLE_TAG_RE,
  E2E_FALLBACK_RE,
  fallbackTeardownTarget,
  IMPORT_FALLBACK_RE,
  INSTANCE_RE,
  LABEL_RE,
  RESERVED_LABELS,
  teardownNameDecision,
} from "./instance-guard.ts";

export const NAMING_RULE =
  "hapsu-<label>: <label> is 1-18 lowercase letters or digits (no hyphen or underscore, " +
  "not ingest, mcp, or jobs; for example hapsu-prod)";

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
    throw new UsageError(`refusing instance name "${name}": expected ${NAMING_RULE}.`);
  }
  return n;
}

/**
 * The name `hapsu teardown` may delete. Refuses a protected instance and any name outside
 * the instance pattern, before a request is made.
 */
export function assertTeardownAllowed(name: string, context: ProtectionContext): string {
  const decision = teardownNameDecision(name, context);
  if (!decision.ok && decision.reason !== "pattern") {
    throw new UsageError(`refusing to tear down "${decision.name}": ${decision.detail}`);
  }
  return checkInstanceName(name);
}

/**
 * The name `hapsu init`, `upgrade`, `domains add` or `cf-access enable` may target. Same decision as teardown:
 * a protected name is refused even when it also fails the instance pattern.
 */
export function assertInstanceOperationAllowed(
  name: string,
  operation:
    | "init"
    | "upgrade"
    | "attach Custom Domains to"
    | "enable Cloudflare Access on"
    | "rotate the data token of",
  context: ProtectionContext,
): string {
  const decision = teardownNameDecision(name, context);
  if (!decision.ok && decision.reason !== "pattern") {
    throw new UsageError(`refusing to ${operation} "${decision.name}": ${decision.detail}`);
  }
  return checkInstanceName(name);
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Throws a UsageError unless `label` matches the instance label rule and is not reserved. */
export function checkLabel(label: string): string {
  if (!LABEL_RE.test(label)) {
    throw new UsageError(
      `--label "${label}": use 1-18 lowercase letters or digits (no hyphen or underscore), for example prod`,
    );
  }
  if ((RESERVED_LABELS as readonly string[]).includes(label)) {
    throw new UsageError(
      `--label "${label}": "${label}" is reserved (cannot be ${RESERVED_LABELS.join(", ")})`,
    );
  }
  return label;
}

/** Throws a UsageError unless `tag` is valid for `hapsu init --disposable --label <tag>`. */
export function checkDisposableTag(tag: string): string {
  if (!DISPOSABLE_TAG_RE.test(tag)) {
    throw new UsageError(
      `--label "${tag}" with --disposable: use 1-12 lowercase letters or digits (6 random characters are appended, max 18 total), for example e2e`,
    );
  }
  return tag;
}

/**
 * Generates a disposable instance name:
 * - with a tag (`--disposable --label <tag>`): `hapsu-<tag><6 random chars>` (tag 1-12 chars)
 * - without a tag (`--disposable`): `hapsu-<8 random chars>`
 */
export function newInstanceName(tag?: string, random: (max: number) => number = randomInt): string {
  if (tag !== undefined) {
    checkDisposableTag(tag);
    let suffix = "";
    for (let i = 0; i < 6; i++) suffix += ALPHABET[random(ALPHABET.length)];
    return `hapsu-${tag}${suffix}`;
  }
  let label = "";
  for (let i = 0; i < 8; i++) label += ALPHABET[random(ALPHABET.length)];
  return `hapsu-${label}`;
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

/**
 * True when a Worker-generated resource name (orphan Durable Object namespace, container
 * application, or registry image leaf) belongs to `instance`:
 * `<instance>-<app>` followed by nothing, `-`, or `_`, where `<app>` is ingest, mcp, or jobs
 * (docs/designs/instance-naming.md §3.2).
 */
export function belongsToWorkerResource(resourceName: string, instance: string): boolean {
  if (!INSTANCE_RE.test(instance)) return false;
  for (const app of APPS) {
    const worker = `${instance}-${app}`;
    if (
      resourceName === worker ||
      resourceName.startsWith(`${worker}-`) ||
      resourceName.startsWith(`${worker}_`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True when `resourceName` belongs to instance `name` under exact-name ownership (§3.2):
 * either one of the exact names `instanceNames(name)` derives (bucket, streams, sinks, pipelines,
 * Workers, Workflows), or a Worker-generated resource `<instance>-<app>` (optionally followed by
 * `-` or `_` and more).
 */
export function belongsTo(resourceName: string, name: string): boolean {
  if (!INSTANCE_RE.test(name)) return false;
  const names = instanceNames(name);
  if (resourceName === names.bucket) return true;
  for (const t of TABLES) {
    if (
      resourceName === names.stream[t] ||
      resourceName === names.sink[t] ||
      resourceName === names.pipeline[t]
    ) {
      return true;
    }
  }
  if (names.workflows.includes(resourceName)) return true;
  return belongsToWorkerResource(resourceName, name);
}
