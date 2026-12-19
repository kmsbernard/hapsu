/**
 * Eligibility-aware live Hapsu instance discovery from the Cloudflare API (B6, N1 §3.3).
 *
 * Lists a name as an instance only when a Worker carrying the `HAPSU_INSTANCE=<instance>` marker
 * exists, or an R2 bucket matching `INSTANCE_RE` exists. A bucket-only candidate (such as a
 * `provision.py` stack or a half-finished `init`) is flagged `unverified: true` until a command
 * with the data token reads its `_hapsu/instance.json` marker.
 */

import { type Io, UsageError } from "../io.ts";
import { ApiError, type CloudflareApi } from "./api.ts";
import { extractWorkerMarker } from "./marker.ts";
import { type App, checkInstanceName, INSTANCE_RE } from "./naming.ts";
import type { SelectOption, WizardUi } from "./ui.ts";

export interface DiscoveredInstance {
  readonly name: string;
  readonly workers: {
    readonly ingest: boolean;
    readonly mcp: boolean;
    readonly jobs: boolean;
  };
  readonly bucket: boolean;
  /** True when any of ingest/mcp/jobs Workers or the R2 bucket is missing. */
  readonly partial: boolean;
  /** True when only a bucket exists (no marked Workers yet; bucket marker not yet read). */
  readonly unverified: boolean;
}

export type InstanceEligibility =
  | { readonly kind: "any" }
  | { readonly kind: "workers"; readonly required: readonly App[] };

function parseWorkerInstance(
  scriptName: string,
): { readonly name: string; readonly app: App } | null {
  for (const app of ["ingest", "mcp", "jobs"] as const) {
    const suffix = `-${app}`;
    if (!scriptName.endsWith(suffix)) continue;
    const candidate = scriptName.slice(0, -suffix.length);
    if (INSTANCE_RE.test(candidate)) {
      return { name: candidate, app };
    }
  }
  return null;
}

/**
 * Queries live Workers and R2 Buckets in parallel and groups them into `DiscoveredInstance`
 * records. Only Workers whose `HAPSU_INSTANCE` plain-text var matches the candidate instance name
 * are included (§3.3). Tolerates HTTP 403 (narrow import token) and Cloudflare error code `10042`
 * (R2 not enabled on the account) on `listBuckets()`.
 *
 * `strict` (`hapsu instances`, an inventory rather than a picker): what cannot be read is an
 * error, never reported as missing. Only R2 not being enabled still counts as no buckets.
 */
export async function discoverAccountInstances(
  api: CloudflareApi,
  options: { readonly strict?: boolean } = {},
): Promise<readonly DiscoveredInstance[]> {
  const [workers, buckets] = await Promise.all([
    api.listWorkers(),
    api.listBuckets().catch((err: unknown) => {
      if (err instanceof ApiError) {
        const isR2Disabled = err.codes.includes(10042) || err.message.includes("10042");
        if (isR2Disabled || (err.status === 403 && !options.strict)) return [] as string[];
        if (err.status === 403)
          throw new Error(
            "the token may not list R2 buckets (HTTP 403), so the list would be incomplete; use a token with Workers R2 Storage read",
          );
      }
      throw err;
    }),
  ]);

  const byName = new Map<
    string,
    { ingest: boolean; mcp: boolean; jobs: boolean; bucket: boolean }
  >();
  const ensure = (name: string) => {
    let rec = byName.get(name);
    if (!rec) {
      rec = { ingest: false, mcp: false, jobs: false, bucket: false };
      byName.set(name, rec);
    }
    return rec;
  };

  const workerCandidates = workers
    .map((script) => ({ script, parsed: parseWorkerInstance(script) }))
    .filter(
      (x): x is { script: string; parsed: { readonly name: string; readonly app: App } } =>
        x.parsed !== null,
    );

  const verifiedWorkers = await Promise.all(
    workerCandidates.map(async ({ script, parsed }) => {
      const bindings = await api.workerSettingsBindings(script).catch((err: unknown) => {
        if (!options.strict) return null;
        throw new Error(
          `the settings of Worker ${script} could not be read (${err instanceof Error ? err.message : String(err)}), so the list would be incomplete`,
        );
      });
      const marker = extractWorkerMarker(bindings);
      return marker === parsed.name ? parsed : null;
    }),
  );

  for (const parsed of verifiedWorkers) {
    if (parsed) ensure(parsed.name)[parsed.app] = true;
  }
  for (const bucket of buckets) {
    if (INSTANCE_RE.test(bucket)) {
      ensure(bucket).bucket = true;
    }
  }

  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, state]) => ({
      name,
      workers: { ingest: state.ingest, mcp: state.mcp, jobs: state.jobs },
      bucket: state.bucket,
      partial: !(state.ingest && state.mcp && state.jobs && state.bucket),
      unverified: state.bucket && !state.ingest && !state.mcp && !state.jobs,
    }));
}

export function isEligibleInstance(
  candidate: DiscoveredInstance,
  eligibility: InstanceEligibility,
): boolean {
  if (eligibility.kind === "any") return true;
  return eligibility.required.every((app) => candidate.workers[app]);
}

export function filterEligibleInstances(
  candidates: readonly DiscoveredInstance[],
  eligibility: InstanceEligibility,
): DiscoveredInstance[] {
  return candidates.filter((c) => isEligibleInstance(c, eligibility));
}

export function describeInstanceHint(
  candidate: DiscoveredInstance,
  isDefault: boolean,
): string | undefined {
  const parts: string[] = [];
  if (isDefault) parts.push("default");
  if (candidate.partial) {
    const presentWorkers = (["ingest", "mcp", "jobs"] as const).filter((a) => candidate.workers[a]);
    if (presentWorkers.length === 0 && candidate.bucket) {
      parts.push(
        candidate.unverified ? "partial — bucket only, unverified" : "partial — bucket only",
      );
    } else {
      const missing: string[] = [];
      if (!candidate.workers.ingest) missing.push("ingest");
      if (!candidate.workers.mcp) missing.push("mcp");
      if (!candidate.workers.jobs) missing.push("jobs");
      if (!candidate.bucket) missing.push("bucket");
      parts.push(`partial — missing ${missing.join(", ")}`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export interface ResolveInstanceOptions {
  readonly explicitName?: string;
  readonly command: string;
  readonly api: CloudflareApi;
  readonly eligibility: InstanceEligibility;
  /**
   * True when a single eligible instance may be auto-selected in non-interactive runs
   * (read-only commands like `status`, `--dry-run`, and `import`). Mutating commands
   * (`upgrade`, `webhook add`, `teardown`) pass `false`.
   */
  readonly allowNonInteractiveAutoSelect: boolean;
  /**
   * True when `defaultInstance` from `config.json` may be pre-selected in an interactive picker.
   * Must be `false` for `teardown` so the default/production instance is never pre-highlighted.
   */
  readonly allowDefaultPreselect: boolean;
  readonly defaultInstance?: string;
  /**
   * Called with the chosen name before it is announced or returned. Upgrade uses this
   * to refuse a discovered, picked, or config-preselected name before any further work.
   * A throw skips the "Using instance" line.
   */
  readonly acceptName?: (name: string) => string;
  /** Number of other accounts stored in `config.json` (used in 0-found hint). */
  readonly otherStoredAccountCount?: number;
  readonly nonInteractive: boolean;
  readonly ui?: WizardUi;
  readonly io: Io;
}

export interface ResolvedInstance {
  readonly name: string;
  readonly source: "flag" | "auto" | "picker";
  readonly discovered?: DiscoveredInstance;
}

export async function resolveInstance(opts: ResolveInstanceOptions): Promise<ResolvedInstance> {
  const accept = (name: string): string => (opts.acceptName ? opts.acceptName(name) : name);
  if (opts.explicitName !== undefined) {
    return { name: accept(checkInstanceName(opts.explicitName)), source: "flag" };
  }

  // For non-interactive commands that forbid auto-select (e.g. `teardown --yes`, `upgrade --json`),
  // fail closed immediately if desired — OR still list candidates to help the operator!
  const all = await discoverAccountInstances(opts.api);
  const eligible = filterEligibleInstances(all, opts.eligibility);

  if (eligible.length === 0) {
    const partialHint =
      all.length > 0
        ? ` Found ${all.length} partial/ineligible stack${all.length === 1 ? "" : "s"} (${all.map((c) => c.name).join(", ")}).`
        : "";
    const acctHint =
      (opts.otherStoredAccountCount ?? 0) > 0
        ? " Pass --account-id <id> to target another stored Cloudflare account."
        : "";
    throw new UsageError(
      `no eligible Hapsu instance found in this Cloudflare account for \`${opts.command}\`.${partialHint}${acctHint} Run \`hapsu init\` to create one, or pass --name <instance>.`,
    );
  }

  if (eligible.length === 1) {
    const sole = eligible[0] as DiscoveredInstance;
    if (opts.nonInteractive && !opts.allowNonInteractiveAutoSelect) {
      throw new UsageError(
        `${opts.command} requires an explicit --name <instance> in non-interactive mode (found: ${sole.name}).`,
      );
    }
    const name = accept(sole.name);
    opts.io.stderr(`Using instance ${name}\n`);
    return { name, source: "auto", discovered: sole };
  }

  if (opts.nonInteractive || !opts.ui) {
    const names = eligible.map((c) => c.name).join(", ");
    throw new UsageError(
      `multiple Hapsu instances found (${names}); specify one with --name <instance>.`,
    );
  }

  // Order defaultInstance first only when pre-selection is allowed (never for teardown).
  const ordered = [...eligible];
  const hasDefault =
    opts.allowDefaultPreselect &&
    opts.defaultInstance !== undefined &&
    ordered.some((c) => c.name === opts.defaultInstance);
  if (hasDefault && opts.defaultInstance) {
    ordered.sort((a, b) =>
      a.name === opts.defaultInstance
        ? -1
        : b.name === opts.defaultInstance
          ? 1
          : a.name.localeCompare(b.name),
    );
  }

  const options: SelectOption<string>[] = ordered.map((c) => {
    const hint = describeInstanceHint(
      c,
      opts.allowDefaultPreselect && c.name === opts.defaultInstance,
    );
    return {
      value: c.name,
      label: c.name,
      ...(hint ? { hint } : {}),
    };
  });

  const picked = await selectInstance(
    opts.ui,
    `Select Hapsu instance for ${opts.command}`,
    options,
    hasDefault ? opts.defaultInstance : undefined,
  );
  const name = accept(picked);
  const matched = eligible.find((c) => c.name === name);
  return {
    name,
    source: "picker",
    ...(matched ? { discovered: matched } : {}),
  };
}

const CHOOSE = "";

/**
 * The instance picker. Only `preselect` (the instance last set up from this machine) may be
 * highlighted; otherwise the first row is "Choose an instance", and Enter on it asks again,
 * so Enter never accepts an instance silently.
 */
export async function selectInstance(
  ui: WizardUi,
  message: string,
  options: readonly SelectOption<string>[],
  preselect?: string,
): Promise<string> {
  for (;;) {
    const picked = await ui.select<string>({
      message,
      ...(preselect !== undefined
        ? { initialValue: preselect, options }
        : {
            options: [
              { value: CHOOSE, label: "Choose an instance (arrow keys, then Enter)" },
              ...options,
            ],
          }),
    });
    if (picked !== CHOOSE) return picked;
  }
}
