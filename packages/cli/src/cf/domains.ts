/**
 * Workers Custom Domain attachment, verification, and `workers.dev` disablement
 * for `hapsu init` (work plan D9).
 *
 * Replaces manual Steps 1 and 3 in `docs/guides/operations.md`:
 *   1. Validates hostnames, foreign Worker ownership, and active Cloudflare zone matches
 *      (read-only, runnable in preflight / `--dry-run` before any resource is created).
 *   2. Attaches each Custom Domain (`PUT /accounts/{id}/workers/domains`), skipping ones
 *      already attached to the same Worker. After a new attach, waits until public DNS has the
 *      record before this computer looks the name up (dns.ts).
 *   3. Verifies `https://<hostname>/healthz` answers HTTP 200.
 *   4. Unless `--keep-workers-dev` is set, disables `workers.dev` (and preview URLs) on each
 *      Worker whose Custom Domain verified.
 *
 * Works both at the end of a fresh `hapsu init` and on an existing complete instance via
 * `hapsu domains add --name <instance>` (interactively or with `--ingest`/`--mcp`).
 */

import { type Io, UsageError } from "../io.ts";
import { ApiError, type CloudflareApi, type ZoneInfo } from "./api.ts";
import { tokenEditLinks } from "./blockers.ts";
import { verifyHealth } from "./deploy.ts";
import { DNS_MAX_WAIT_MS, type DnsWaitOutcome, waitForPublicDns } from "./dns.ts";
import { discover, isMcpAccessProtected, type Snapshot, workerDomains } from "./instance.ts";
import type { InstanceNames } from "./naming.ts";
import { isSshSession, launchDashboardUrl } from "./remediate.ts";
import type { InitSession } from "./session.ts";
import { type SpinnerHandle, type WizardUi, withSpinner } from "./ui.ts";

export type DomainApp = "ingest" | "mcp";

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Normalizes a hostname input (trim, strip one trailing FQDN dot, lowercase). */
export function normalizeHostname(raw: string): string {
  return raw.trim().replace(/\.$/, "").toLowerCase();
}

/**
 * Validates a Custom Domain hostname. Returns an error message when invalid, or `undefined`
 * when valid. Rejects URLs/schemes, paths, wildcards, IPv4 literals, `.workers.dev`, and
 * malformed labels.
 */
export function validateHostname(raw: string): string | undefined {
  const host = normalizeHostname(raw);
  if (!host) return "Enter a hostname (for example events.example.com)";
  if (host.includes("://") || host.includes("/") || host.includes(":")) {
    return "Enter a bare hostname without https://, port, or path (for example events.example.com)";
  }
  if (host.includes("*")) return "Wildcard hostnames are not supported for Worker Custom Domains";
  if (host.length > 253) return "Hostname must be at most 253 characters";
  if (host.endsWith(".workers.dev") || host === "workers.dev") {
    return "Custom Domains cannot be under workers.dev";
  }
  if (!HOSTNAME_RE.test(host)) {
    return "Invalid hostname: use lowercase letters, digits, hyphens, and at least one dot (e.g. events.example.com)";
  }
  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (!/[a-z]/.test(tld)) {
    return "Invalid hostname: IP addresses cannot be used as Worker Custom Domains";
  }
  return undefined;
}

/** Validates a CLI `--ingest-domain` / `--mcp-domain` flag, throwing `UsageError` on failure. */
export function checkHostnameFlag(flag: string, raw: string): string {
  const err = validateHostname(raw);
  if (err) throw new UsageError(`--${flag}: ${err}`);
  return normalizeHostname(raw);
}

/**
 * Finds the most specific (longest-suffix) active Cloudflare zone matching `hostname`.
 * Returns `undefined` when no active zone in the account owns `hostname`.
 */
export function matchZoneForHostname(
  hostname: string,
  zones: readonly ZoneInfo[],
): ZoneInfo | undefined {
  const host = normalizeHostname(hostname);
  let best: ZoneInfo | undefined;
  for (const zone of zones) {
    if (zone.status !== "active") continue;
    const z = zone.name.toLowerCase();
    if (host === z || host.endsWith(`.${z}`)) {
      if (!best || z.length > best.name.length) best = zone;
    }
  }
  return best;
}

export interface CustomDomainConfig {
  readonly ingest?: string;
  readonly mcp?: string;
  readonly keepWorkersDev?: boolean;
}

export interface DomainTarget {
  readonly app: DomainApp;
  readonly hostname: string;
}

export interface PlannedDomainTarget extends DomainTarget {
  /** Matched active zone, or undefined when Zone Read was unavailable (API resolves zone from hostname). */
  readonly zone?: ZoneInfo;
  readonly alreadyAttached: boolean;
}

export interface DomainPreflightResult {
  readonly targets: readonly PlannedDomainTarget[];
  /** True when `GET /zones` returned 403 so zone matching was skipped (Cloudflare API allows omitting `zone_id`). */
  readonly zonesUnavailable: boolean;
}

/** Public JSON & summary shape for each Custom Domain outcome (snake_case for agent CLI parity). */
export interface DomainOutcome {
  readonly app: DomainApp;
  readonly hostname: string;
  readonly zone_name: string | null;
  readonly status: "attached" | "exists";
  readonly workers_dev_disabled: boolean;
}

export interface DomainStepRecord {
  readonly id: string;
  readonly label: string;
  readonly status: "exists" | "created" | "deployed" | "verified" | "failed" | "planned";
  readonly seconds: number;
  readonly detail?: string;
}

export interface DomainApplyResult {
  readonly outcomes: readonly DomainOutcome[];
  readonly records: readonly DomainStepRecord[];
  readonly snapshot: Snapshot;
}

/**
 * Thrown when Custom Domain attachment or verification fails mid-way.
 * Carries partial outcomes, step records, and a refreshed snapshot so callers never lose
 * visibility of domains that already succeeded or had `workers.dev` disabled.
 */
export class DomainApplyError extends Error {
  override name = "DomainApplyError";
  readonly outcomes: readonly DomainOutcome[];
  readonly records: readonly DomainStepRecord[];
  readonly snapshot: Snapshot;

  constructor(
    message: string,
    partial: {
      readonly outcomes: readonly DomainOutcome[];
      readonly records: readonly DomainStepRecord[];
      readonly snapshot: Snapshot;
    },
  ) {
    super(message);
    this.outcomes = partial.outcomes;
    this.records = partial.records;
    this.snapshot = partial.snapshot;
  }
}

/** Structural subset of `InitReporter` so domain steps share timestamps, spinners and formatting. */
export interface StepProgressReporter {
  stepStart(label: string): SpinnerHandle;
  stepDone(
    spin: SpinnerHandle,
    label: string,
    status: string,
    tookMs: number,
    detail?: string,
  ): void;
  stepFail(spin: SpinnerHandle, label: string, tookMs: number, message: string): void;
  stepSkipped(label: string): void;
}

/** Converts optional CLI domain flags into an ordered target list (validating host separation). */
export function targetsFromConfig(
  config: CustomDomainConfig | undefined,
  flags: readonly [string, string] = ["ingest-domain", "mcp-domain"],
): DomainTarget[] {
  const targets: DomainTarget[] = [];
  if (config?.ingest) targets.push({ app: "ingest", hostname: normalizeHostname(config.ingest) });
  if (config?.mcp) targets.push({ app: "mcp", hostname: normalizeHostname(config.mcp) });
  if (targets.length === 2 && targets[0]?.hostname === targets[1]?.hostname) {
    throw new UsageError(
      `--${flags[0]} and --${flags[1]} must be different hostnames (ingest and MCP stay host-separated)`,
    );
  }
  return targets;
}

/**
 * Read-only validation of explicit Custom Domain targets (before deploy and in `--dry-run`).
 * Checks foreign Worker ownership and (when `Zone > Zone: Read` is granted) active zone matching.
 */
export async function preflightCustomDomains(options: {
  readonly api: CloudflareApi;
  readonly names: InstanceNames;
  readonly targets: readonly DomainTarget[];
}): Promise<DomainPreflightResult> {
  const { api, names, targets } = options;
  if (targets.length === 0) return { targets: [], zonesUnavailable: false };

  for (const target of targets) {
    const err = validateHostname(target.hostname);
    if (err) throw new UsageError(err);
  }

  let zones: ZoneInfo[] | undefined;
  let zonesUnavailable = false;
  const [zonesResult, allAccountDomains] = await Promise.all([
    api.listActiveZones().catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 403) {
        zonesUnavailable = true;
        return undefined;
      }
      throw err;
    }),
    api.listWorkerDomains(),
  ]);
  zones = zonesResult;

  const planned: PlannedDomainTarget[] = [];
  for (const target of targets) {
    let zone: ZoneInfo | undefined;
    if (zones !== undefined) {
      zone = matchZoneForHostname(target.hostname, zones);
      if (!zone) {
        throw new Error(`no active Cloudflare zone in this account matches "${target.hostname}"`);
      }
    }
    const existingOwner = allAccountDomains.find((d) => d.hostname === target.hostname);
    const workerName = names.worker[target.app];
    if (existingOwner && existingOwner.service !== workerName) {
      throw new Error(
        `Custom Domain "${target.hostname}" is already attached to Worker "${existingOwner.service}"`,
      );
    }
    planned.push({
      ...target,
      ...(zone ? { zone } : {}),
      alreadyAttached: existingOwner?.service === workerName,
    });
  }
  return { targets: planned, zonesUnavailable };
}

/**
 * Interactive prompt for optional Custom Domain attachment (or completing verification /
 * disabling `workers.dev` on half-finished Custom Domains). Only called when no explicit
 * domain flags were passed on the CLI.
 */
export async function promptCustomDomains(options: {
  readonly api: CloudflareApi;
  readonly session?: InitSession;
  readonly openBrowser?: (url: string) => Promise<boolean>;
  readonly env?: Io["env"];
  readonly onInterrupt?: () => void;
  readonly ui: WizardUi;
  readonly names: InstanceNames;
  readonly snapshot: Snapshot;
  readonly keepWorkersDev?: boolean;
  /** A finished instance: no confirmation defaults to a change. */
  readonly alreadyComplete?: boolean;
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
}): Promise<{ readonly targets: PlannedDomainTarget[]; readonly disableWorkersDev: boolean }> {
  const { ui, names, snapshot, keepWorkersDev, onSpinner } = options;
  const currentApi = () => options.session?.api ?? options.api;

  const existingIngest = workerDomains(snapshot, names.worker.ingest);
  const existingMcp = workerDomains(snapshot, names.worker.mcp);

  // Check workers.dev state for Workers that already have Custom Domains so a re-run can
  // finish verifying a half-attached domain and disable workers.dev (important for D10 Access).
  const [ingestDevOn, mcpDevOn] = await Promise.all([
    existingIngest.length > 0 && snapshot.workers.ingest
      ? currentApi()
          .workerSubdomainEnabled(names.worker.ingest)
          .catch(() => false)
      : Promise.resolve(false),
    existingMcp.length > 0 && snapshot.workers.mcp
      ? currentApi()
          .workerSubdomainEnabled(names.worker.mcp)
          .catch(() => false)
      : Promise.resolve(false),
  ]);

  const needNewDomain = existingIngest.length === 0 || existingMcp.length === 0;
  const needWorkersDevCleanup =
    !keepWorkersDev &&
    ((existingIngest.length > 0 && ingestDevOn) || (existingMcp.length > 0 && mcpDevOn));

  if (!needNewDomain && !needWorkersDevCleanup) {
    return { targets: [], disableWorkersDev: false };
  }

  // Case 1: Both Workers already have Custom Domains, but workers.dev is still enabled on at least one.
  if (!needNewDomain && needWorkersDevCleanup) {
    const pending: PlannedDomainTarget[] = [];
    if (existingIngest[0] && ingestDevOn) {
      pending.push({
        app: "ingest",
        hostname: existingIngest[0].hostname,
        ...(existingIngest[0].zoneName
          ? {
              zone: {
                id: existingIngest[0].zoneId,
                name: existingIngest[0].zoneName,
                status: "active",
              },
            }
          : {}),
        alreadyAttached: true,
      });
    }
    if (existingMcp[0] && mcpDevOn) {
      pending.push({
        app: "mcp",
        hostname: existingMcp[0].hostname,
        ...(existingMcp[0].zoneName
          ? {
              zone: {
                id: existingMcp[0].zoneId,
                name: existingMcp[0].zoneName,
                status: "active",
              },
            }
          : {}),
        alreadyAttached: true,
      });
    }
    const list = pending.map((t) => `${t.app} (${t.hostname})`).join(", ");
    const finish = await ui.confirm({
      message: `Custom Domains are attached (${list}) but workers.dev is still enabled. Verify /healthz and disable workers.dev now?`,
      initialValue: false,
    });
    return finish
      ? { targets: pending, disableWorkersDev: true }
      : { targets: [], disableWorkersDev: false };
  }

  // Case 2: At least one Worker has no Custom Domain yet — list active zones once.
  let zones: ZoneInfo[] | null = null;
  let alreadyConfirmedDomains = false;
  const noZonesLine = `No active Cloudflare zones in this account — skipping Custom Domains. Add a zone later and run \`hapsu domains add --name ${names.instance}\`.`;
  try {
    zones = await withSpinner(
      ui,
      "Checking active Cloudflare zones for Custom Domains...",
      (spin) => {
        onSpinner?.(spin);
        return currentApi()
          .listActiveZones()
          .finally(() => onSpinner?.(undefined));
      },
      {
        onSuccess: (z) =>
          z.length > 0
            ? `Found ${z.length} active Cloudflare zone${z.length === 1 ? "" : "s"}`
            : noZonesLine,
        onError: () => "Could not list Cloudflare zones",
      },
    );
  } catch (err) {
    const detail = err instanceof ApiError ? err.message : String(err);
    const isZone403 = err instanceof ApiError && err.status === 403;
    if (isZone403 && options.session && options.openBrowser) {
      const fixOrManual = await ui.confirm({
        message:
          "Could not list Cloudflare zones (Zone Read missing). Add Zone Read or enter Custom Domains manually?",
        initialValue: false,
      });
      if (fixOrManual) {
        let resolvedViaRecovery = false;
        let defaultToSkip = false;
        for (;;) {
          const mode = await ui.select<"edit" | "manual" | "skip">({
            message: "How would you like to configure Custom Domains?",
            initialValue: defaultToSkip ? "skip" : "edit",
            options: [
              {
                value: "edit",
                label: isSshSession(options.env ?? {})
                  ? "Wait while I add Zone Read to the deploy token (auto-checks every 4s)"
                  : "Open API Tokens to add Zone Read & auto-detect",
                hint: "Edit keeps the same token value",
              },
              {
                value: "manual",
                label: "Enter hostnames manually (skip zone lookup)",
              },
              { value: "skip", label: "Skip Custom Domains for now" },
            ],
          });
          if (mode === "edit") {
            const links = tokenEditLinks(
              options.session.deployTokenScope,
              options.session.accountId,
            );
            if (isSshSession(options.env ?? {})) {
              ui.link(links.displayUrl);
            } else {
              await launchDashboardUrl({
                ui,
                openBrowser: options.openBrowser,
                displayUrl: links.displayUrl,
                browserUrl: links.browserUrl,
                ...(options.session.accountName
                  ? { accountName: options.session.accountName }
                  : {}),
              });
            }
            const waited = await ui.waitForCondition({
              message: "Waiting for Zone Read permission...",
              resolvedMessage: () => "Zone Read permission detected",
              ...(onSpinner ? { onSpinner } : {}),
              ...(options.onInterrupt ? { onInterrupt: options.onInterrupt } : {}),
              probe: async (signal) => {
                try {
                  zones = await currentApi().listActiveZones({ signal });
                  return { ok: true };
                } catch (probeErr) {
                  if (probeErr instanceof ApiError && probeErr.status === 429) {
                    return { ok: false, rateLimited: true };
                  }
                  return { ok: false };
                }
              },
            });
            if (waited.kind === "resolved" && zones !== null) {
              alreadyConfirmedDomains = true;
              resolvedViaRecovery = true;
              break;
            }
            if (waited.kind === "menu" || waited.kind === "timeout") {
              if (waited.kind === "timeout") defaultToSkip = true;
              continue;
            }
            break;
          }
          if (mode === "manual") {
            zones = null; // sentinel for manual hostname entry without zone lookup
            resolvedViaRecovery = true;
            break;
          }
          break;
        }
        if (!resolvedViaRecovery) {
          ui.warn(
            `Skipping Custom Domains (${detail}). Grant Zone > Zone > Read and run hapsu domains add --name ${names.instance} again.`,
          );
          return { targets: [], disableWorkersDev: false };
        }
      } else {
        ui.warn(
          `Skipping Custom Domains (${detail}). Grant Zone > Zone > Read and run hapsu domains add --name ${names.instance} again.`,
        );
        return { targets: [], disableWorkersDev: false };
      }
    } else {
      ui.warn(
        `Skipping Custom Domains (${detail}). Grant Zone > Zone > Read and run hapsu domains add --name ${names.instance} again.`,
      );
      return { targets: [], disableWorkersDev: false };
    }
  }

  if (zones !== null && zones.length === 0) {
    // The zone-list spinner already printed it, unless the zones came from the Zone Read wait.
    if (alreadyConfirmedDomains) ui.info(noZonesLine);
    return { targets: [], disableWorkersDev: false };
  }

  if (zones !== null && !alreadyConfirmedDomains) {
    const attach = await ui.confirm({
      message:
        "Attach Custom Domains for ingest and MCP? (recommended for production & enables MCP cache)",
      initialValue: false,
    });
    if (!attach) return { targets: [], disableWorkersDev: false };
  }

  const resolvedZones = zones;
  const zoneList = resolvedZones ? resolvedZones.map((z) => z.name).join(", ") : "";
  const sampleZone = resolvedZones?.[0]?.name ?? "example.com";
  if (resolvedZones) {
    ui.info(`Active Cloudflare zones: ${zoneList}`);
  }

  const validateInZone = (raw: string, otherHost?: string): string | undefined => {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined; // optional (Enter to skip)
    const hostErr = validateHostname(trimmed);
    if (hostErr) return hostErr;
    const host = normalizeHostname(trimmed);
    if (otherHost && host === otherHost) {
      return "Ingest and MCP must use different hostnames";
    }
    if (resolvedZones && !matchZoneForHostname(host, resolvedZones)) {
      return `Hostname must belong to an active zone in this account (${zoneList})`;
    }
    return undefined;
  };

  const targets: PlannedDomainTarget[] = [];
  let chosenIngest: string | undefined;

  if (existingIngest.length === 0) {
    const rawIngest = await ui.text({
      message: "Custom Domain for ingest Worker (press Enter to skip)",
      placeholder: `events.${sampleZone}`,
      defaultValue: "",
      validate: (v) => validateInZone(v),
    });
    if (rawIngest.trim()) {
      chosenIngest = normalizeHostname(rawIngest);
      const zone = resolvedZones ? matchZoneForHostname(chosenIngest, resolvedZones) : undefined;
      targets.push({
        app: "ingest",
        hostname: chosenIngest,
        ...(zone ? { zone } : {}),
        alreadyAttached: false,
      });
    }
  } else if (existingIngest[0]) {
    chosenIngest = existingIngest[0].hostname;
    if (ingestDevOn && !keepWorkersDev) {
      ui.info(
        `ingest already has Custom Domain ${chosenIngest} (workers.dev still enabled — will re-verify)`,
      );
      const zone = resolvedZones ? matchZoneForHostname(chosenIngest, resolvedZones) : undefined;
      targets.push({
        app: "ingest",
        hostname: chosenIngest,
        ...(zone ? { zone } : {}),
        alreadyAttached: true,
      });
    } else {
      ui.info(`ingest already has Custom Domain: ${chosenIngest}`);
    }
  }

  if (existingMcp.length === 0) {
    const rawMcp = await ui.text({
      message: "Custom Domain for MCP Worker (press Enter to skip)",
      placeholder: `mcp.${sampleZone}`,
      defaultValue: "",
      validate: (v) => validateInZone(v, chosenIngest),
    });
    if (rawMcp.trim()) {
      const host = normalizeHostname(rawMcp);
      const zone = resolvedZones ? matchZoneForHostname(host, resolvedZones) : undefined;
      targets.push({
        app: "mcp",
        hostname: host,
        ...(zone ? { zone } : {}),
        alreadyAttached: false,
      });
    }
  } else if (existingMcp[0]) {
    const host = existingMcp[0].hostname;
    if (mcpDevOn && !keepWorkersDev) {
      ui.info(`mcp already has Custom Domain ${host} (workers.dev still enabled — will re-verify)`);
      const zone = resolvedZones ? matchZoneForHostname(host, resolvedZones) : undefined;
      targets.push({
        app: "mcp",
        hostname: host,
        ...(zone ? { zone } : {}),
        alreadyAttached: true,
      });
    } else {
      ui.info(`mcp already has Custom Domain: ${host}`);
    }
  }

  if (targets.length === 0) {
    return { targets: [], disableWorkersDev: false };
  }

  const disableWorkersDev =
    keepWorkersDev === true
      ? false
      : await ui.confirm({
          message: `Turn workers.dev off on ${targets.map((t) => names.worker[t.app]).join(", ")} once ${targets.map((t) => t.hostname).join(", ")} answer${targets.length === 1 ? "s" : ""} /healthz? (recommended)`,
          initialValue: options.alreadyComplete !== true,
        });

  return { targets, disableWorkersDev };
}

/** What the DNS wait found, for the error text when `/healthz` then fails. */
const DNS_WAIT_NOTES: Readonly<Record<DnsWaitOutcome, string>> = {
  visible: "",
  not_visible: "; public DNS did not return an address for it yet",
  unavailable: "; public DNS could not be checked over HTTPS from this network",
  not_checked: "; public DNS was not checked because --verify-timeout is too short",
};

/**
 * Attaches each planned Custom Domain, verifies `https://<hostname>/healthz`, and optionally
 * disables `workers.dev` on each Worker whose Custom Domain verified.
 * Throws `DomainApplyError` carrying partial outcomes and a refreshed snapshot on failure.
 */
export async function applyCustomDomains(options: {
  readonly api: CloudflareApi;
  readonly io: Io;
  readonly names: InstanceNames;
  readonly snapshot: Snapshot;
  readonly targets: readonly PlannedDomainTarget[];
  readonly disableWorkersDev: boolean;
  readonly verifyTimeoutSeconds: number;
  readonly reporter: StepProgressReporter;
  readonly elapsed: () => number;
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
}): Promise<DomainApplyResult> {
  const {
    api,
    io,
    names,
    targets,
    disableWorkersDev,
    verifyTimeoutSeconds,
    reporter,
    elapsed,
    onSpinner,
  } = options;
  if (targets.length === 0) {
    return { outcomes: [], records: [], snapshot: options.snapshot };
  }

  // Re-verify foreign Worker ownership right before mutating (handles interactively typed hosts).
  const allAccountDomains = await api.listWorkerDomains();
  const checked = targets.map((t) => {
    const workerName = names.worker[t.app];
    const owner = allAccountDomains.find((d) => d.hostname === t.hostname);
    if (owner && owner.service !== workerName) {
      throw new DomainApplyError(
        `Custom Domain "${t.hostname}" is already attached to Worker "${owner.service}"`,
        { outcomes: [], records: [], snapshot: options.snapshot },
      );
    }
    return { ...t, alreadyAttached: owner?.service === workerName };
  });

  const outcomes: DomainOutcome[] = [];
  const records: DomainStepRecord[] = [];

  for (const target of checked) {
    const workerName = names.worker[target.app];
    const stepId = `domain_${target.app}`;
    const stepLabel = `Custom Domain ${target.app} (${target.hostname})`;
    const start = elapsed();
    const spin = reporter.stepStart(stepLabel);
    onSpinner?.(spin);
    try {
      let resolvedZoneName = target.zone?.name ?? null;
      let dnsNote = "";
      if (!target.alreadyAttached) {
        const attached = await api.attachWorkerDomain({
          ...(target.zone ? { zoneId: target.zone.id } : {}),
          hostname: target.hostname,
          service: workerName,
        });
        if (attached.zoneName) resolvedZoneName = attached.zoneName;
        // Must come before any request to the hostname: an early lookup can be cached as missing.
        spin.message?.(`${stepLabel}: waiting for public DNS...`);
        dnsNote =
          DNS_WAIT_NOTES[
            await waitForPublicDns(
              io,
              target.hostname,
              Math.min(DNS_MAX_WAIT_MS, verifyTimeoutSeconds * 1000),
            )
          ];
        spin.message?.(`${stepLabel}...`);
      }

      const accessProtected = target.app === "mcp" && isMcpAccessProtected(options.snapshot);
      try {
        await verifyHealth(io, target.app, `https://${target.hostname}`, verifyTimeoutSeconds, {
          accessProtected,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `${detail} (TLS certificate or DNS propagation for Custom Domains can take a few minutes${dnsNote})`,
        );
      }

      let disabled = false;
      if (disableWorkersDev) {
        await api.setWorkerSubdomainEnabled(workerName, false, false);
        disabled = true;
      }

      const took = elapsed() - start;
      const status = target.alreadyAttached ? "verified" : "created";
      const detail = disabled ? "verified, workers.dev off" : "verified";
      onSpinner?.(undefined);
      reporter.stepDone(spin, stepLabel, status, took, detail);
      records.push({ id: stepId, label: stepLabel, status, seconds: took / 1000, detail });
      outcomes.push({
        app: target.app,
        hostname: target.hostname,
        zone_name: resolvedZoneName,
        status: target.alreadyAttached ? "exists" : "attached",
        workers_dev_disabled: disabled,
      });
    } catch (err) {
      onSpinner?.(undefined);
      const took = elapsed() - start;
      const message = err instanceof Error ? err.message : String(err);
      reporter.stepFail(spin, stepLabel, took, message);
      records.push({
        id: stepId,
        label: stepLabel,
        status: "failed",
        seconds: took / 1000,
        detail: message,
      });
      const freshSnapshot = await discover(api, names).catch(() => options.snapshot);
      throw new DomainApplyError(message, { outcomes, records, snapshot: freshSnapshot });
    }
  }

  const snapshot = await discover(api, names).catch(() => options.snapshot);
  return { outcomes, records, snapshot };
}
