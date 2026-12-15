/**
 * Mixpanel ImportSpec (Node runtime wrapper over `import-spec.ts`) (§6.2, §9.2–§9.4, issue #233).
 *
 * Adds the state-directory parts on top of the pure Web-Standard core:
 *   - `readableDays(now)` / `preflightCheckB(now)` from the seed ledger (`seed-mixpanel.json`).
 *   - `seed()` sends the v1 slice to the `seeded` project only (`/track`, then `/engage`).
 *   - `exportDay(day)` reads one day of Raw Data Export with the seeded read-only service account.
 *   - `resolveSeededCliTarget()` hands Check D the seeded project, region and service account.
 *
 * Safety: only the `seeded` role is ever addressed; credentials come from the harness state
 * directory (or the environment) and are never printed. Every export request spends the seeded
 * project's hourly budget, and a 429 stops the run as `BLOCKED_RATE_LIMIT` (no retry loop).
 */
import { consumeProjectBudget, readSeedLedger } from "../../cli/ledger.ts";
import { inspectStateDir } from "../../cli/state-dir.ts";
import {
  bytesToUtf8,
  type DayRange,
  type HarnessProjectEntry,
  OracleBlockedError,
  type OraclePreflight,
  type RawRequest,
  type SeedReceipt,
} from "../../core/index.ts";
import type { CheckableImportSpec } from "../../import/check-types.ts";
import {
  loadSeedAge,
  type SeedAgeProfile,
  type SeedHorizonAssumption,
} from "../../import/seed-age.ts";
import { mixpanelManifest } from "../../protocols/index.ts";
import {
  buildSyntheticMixpanelEngageRecords,
  buildSyntheticMixpanelExportLines,
  createPureMixpanelImportSpec,
  MIXPANEL_DEFAULT_SEED_CURRENT,
  MIXPANEL_DEFAULT_SEED_V1,
  MIXPANEL_DEFAULT_SEED_V2,
  MIXPANEL_IMPORT_GENERATOR_CURRENT,
  MIXPANEL_IMPORT_GENERATOR_V1,
  MIXPANEL_IMPORT_GENERATOR_V2,
} from "./import-spec.ts";

export {
  buildSyntheticMixpanelEngageRecords,
  buildSyntheticMixpanelExportLines,
  MIXPANEL_DEFAULT_SEED_CURRENT,
  MIXPANEL_DEFAULT_SEED_V1,
  MIXPANEL_DEFAULT_SEED_V2,
  MIXPANEL_IMPORT_GENERATOR_CURRENT,
  MIXPANEL_IMPORT_GENERATOR_V1,
  MIXPANEL_IMPORT_GENERATOR_V2,
};

/**
 * A seeded day is read 72 hours after it starts, the same close delay as PostHog and the
 * `hapsu import mixpanel` default of `--to` = today minus 3 days.
 */
export const MIXPANEL_SEED_CLOSED_WINDOW_HOURS = 72;

/** Unverified: one seeded day has been read, at age 3; no expiry was measured. It never arms `BLOCKED_STALE_SEED`. */
export const MIXPANEL_SEED_HORIZON_ASSUMPTION: SeedHorizonAssumption = {
  days: 365,
  measured: false,
  source:
    "Seeded day 2026-12-12 was read and imported at age 3 on 2026-12-15 (live Check B and D, issue #246); no expiry was measured. Raw Data Export reads any day inside the project's data retention, so 365 is an assumption, not a measured window.",
};

/**
 * Mixpanel's own seed-age inputs. The one Mixpanel read so far (seeded day 2026-12-12 at age 3,
 * #246) is not recorded as a measured read here; PostHog's age-3 read never counts here.
 */
export const MIXPANEL_SEED_AGE_PROFILE: SeedAgeProfile = {
  horizon: MIXPANEL_SEED_HORIZON_ASSUMPTION,
  measuredReads: [],
  closedWindowHours: MIXPANEL_SEED_CLOSED_WINDOW_HOURS,
};

/** Requests per hour the harness allows itself on the seeded project (Mixpanel allows 60). */
const MIXPANEL_SEEDED_HOURLY_LIMIT = 55;

export const MIXPANEL_SEEDED_ENV = {
  token: "HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN",
  user: "HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER",
  secret: "HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET",
} as const;

export type MixpanelRegion = "us" | "eu" | "in";

/** The data residency a configured export host serves. Fails closed on an unknown host. */
export function mixpanelRegionFromHost(exportHost: string): MixpanelRegion {
  let host: string;
  try {
    host = new URL(exportHost).hostname;
  } catch {
    throw new OracleBlockedError("BLOCKED_ENV", "mixpanel/seeded export_host is not a URL");
  }
  if (host === "data.mixpanel.com" || host === "mixpanel.com" || host === "api.mixpanel.com") {
    return "us";
  }
  if (
    host === "data-eu.mixpanel.com" ||
    host === "eu.mixpanel.com" ||
    host === "api-eu.mixpanel.com"
  ) {
    return "eu";
  }
  if (
    host === "data-in.mixpanel.com" ||
    host === "in.mixpanel.com" ||
    host === "api-in.mixpanel.com"
  ) {
    return "in";
  }
  throw new OracleBlockedError(
    "BLOCKED_ENV",
    "mixpanel/seeded export_host is not a Mixpanel US, EU or IN data host",
  );
}

function basicAuth(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function seededProject(env: NodeJS.ProcessEnv = process.env): {
  readonly project: HarnessProjectEntry;
  readonly credentials: Readonly<Record<string, string>>;
} {
  const { state, credentials } = inspectStateDir(env);
  const project = state.projects?.projects.find(
    (p) => p.service === "mixpanel" && p.role === "seeded",
  );
  if (!project) {
    throw new OracleBlockedError("BLOCKED_ENV", 'No mixpanel project with role "seeded"');
  }
  return { project, credentials };
}

function serviceAccount(credentials: Readonly<Record<string, string>>): {
  readonly user: string;
  readonly secret: string;
} {
  const user = credentials[MIXPANEL_SEEDED_ENV.user];
  const secret = credentials[MIXPANEL_SEEDED_ENV.secret];
  if (!user || !secret) {
    throw new OracleBlockedError(
      "BLOCKED_CREDENTIALS",
      `Missing ${MIXPANEL_SEEDED_ENV.user} or ${MIXPANEL_SEEDED_ENV.secret}`,
    );
  }
  return { user, secret };
}

async function drainQuietly(res: Response): Promise<void> {
  try {
    await res.text();
  } catch {
    // Keep the classified status verdict.
  }
}

/** Number of `/track` records in one seed request (profiles are not events). */
function trackRecordCount(req: RawRequest): number {
  if (!req.path.startsWith("/track")) return 0;
  try {
    const parsed = JSON.parse(bytesToUtf8(req.body ?? new Uint8Array(0))) as unknown;
    return Array.isArray(parsed) ? parsed.length : 1;
  } catch {
    return 0;
  }
}

export function createMixpanelImportSpec(): CheckableImportSpec {
  const pure = createPureMixpanelImportSpec();

  return {
    ...pure,

    readableDays(now: Date): DayRange {
      const { state } = inspectStateDir();
      if (!state.exists) return { from: "", to: "" };
      const ledger = readSeedLedger(state.stateDir, "mixpanel");
      const cutoffDay = utcDay(
        new Date(now.getTime() - MIXPANEL_SEED_CLOSED_WINDOW_HOURS * 3600 * 1000),
      );
      const closed = Object.keys(ledger.days)
        .filter((d) => d <= cutoffDay)
        .sort();
      const latest = closed[closed.length - 1];
      if (!latest) return { from: "", to: "" };
      return { from: latest, to: latest };
    },

    async preflightCheckB(now: Date = new Date()): Promise<OraclePreflight> {
      const { state, credentials } = inspectStateDir();
      if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `State directory or projects.json missing/invalid (${state.projectsPath})`,
        };
      }
      if (state.credentialsModeError) {
        return { ok: false, verdict: "BLOCKED_CREDENTIALS", detail: state.credentialsModeError };
      }
      const seeded = state.projects.projects.find(
        (p) => p.service === "mixpanel" && p.role === "seeded",
      );
      if (!seeded) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `No mixpanel project with role "seeded" in ${state.projectsPath}`,
        };
      }
      if (!credentials[MIXPANEL_SEEDED_ENV.user] || !credentials[MIXPANEL_SEEDED_ENV.secret]) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail: `Missing ${MIXPANEL_SEEDED_ENV.user} or ${MIXPANEL_SEEDED_ENV.secret}`,
        };
      }
      try {
        mixpanelRegionFromHost(seeded.export_host ?? seeded.host);
      } catch (err) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
      const age = loadSeedAge({
        service: "mixpanel",
        now,
        horizon: MIXPANEL_SEED_AGE_PROFILE.horizon,
        measuredReads: MIXPANEL_SEED_AGE_PROFILE.measuredReads,
        observations: [],
        closedWindowHours: MIXPANEL_SEED_AGE_PROFILE.closedWindowHours,
      });
      if (!age.ok) return { ok: false, verdict: "BLOCKED_STALE_SEED", detail: age.detail };
      return { ok: true, verdict: "PASS", detail: age.detail };
    },

    resolveSeededCliTarget(env: NodeJS.ProcessEnv = process.env) {
      const { project, credentials } = seededProject(env);
      const { user, secret } = serviceAccount(credentials);
      const region = mixpanelRegionFromHost(project.export_host ?? project.host);
      return {
        // The seeded project is created after 2023, so its timezone is UTC (the CLI default).
        extraArgs: ["--mixpanel-project", project.project_id, "--mixpanel-region", region],
        extraEnv: {
          MIXPANEL_SERVICE_ACCOUNT_USERNAME: user,
          MIXPANEL_SERVICE_ACCOUNT_SECRET: secret,
        },
        redactValues: [user, secret, project.project_id],
      };
    },

    async seed(slice: readonly RawRequest[], day: string): Promise<SeedReceipt> {
      const { project, credentials } = seededProject();
      if (project.role !== "seeded") {
        throw new Error("SAFETY REFUSAL: the Mixpanel seed job writes only to role seeded");
      }
      const token = credentials[MIXPANEL_SEEDED_ENV.token];
      if (!token) {
        throw new OracleBlockedError("BLOCKED_CREDENTIALS", `Missing ${MIXPANEL_SEEDED_ENV.token}`);
      }
      const fakeKey = mixpanelManifest.wire.fakeKeys.python ?? "";
      const host = project.host.replace(/\/$/, "");
      let eventCount = 0;

      for (const req of slice) {
        const rawText = req.body ? bytesToUtf8(req.body) : "";
        const outgoing = fakeKey ? rawText.split(fakeKey).join(token) : rawText;
        let res: Response;
        try {
          res = await fetch(`${host}${req.path}${req.query ? `?${req.query}` : ""}`, {
            method: req.method,
            headers: req.headers,
            body: outgoing,
            redirect: "manual",
          });
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Mixpanel seeded ${req.path} network error: ${err instanceof Error ? err.name : "error"}`,
          );
        }
        if (res.status === 429) {
          await drainQuietly(res);
          throw new OracleBlockedError("BLOCKED_RATE_LIMIT", `Mixpanel ${req.path} returned 429`);
        }
        if (!res.ok) {
          await drainQuietly(res);
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Mixpanel seeded ${req.path} failed with HTTP ${res.status}`,
          );
        }
        // `verbose=1` answers HTTP 200 with `status: 0` for a refused batch (H5).
        let status: unknown;
        try {
          status = (JSON.parse(await res.text()) as { status?: unknown }).status;
        } catch {
          status = undefined;
        }
        if (status !== 1) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `Mixpanel seeded ${req.path} refused the batch (verbose status ${String(status)})`,
          );
        }
        eventCount += trackRecordCount(req);
      }
      return { day, generatorVersion: MIXPANEL_IMPORT_GENERATOR_CURRENT, eventCount };
    },

    async *exportDay(day: string): AsyncIterable<unknown> {
      const { state } = inspectStateDir();
      const { project, credentials } = seededProject();
      const { user, secret } = serviceAccount(credentials);
      const exportHost = (project.export_host ?? "https://data.mixpanel.com").replace(/\/$/, "");
      mixpanelRegionFromHost(exportHost);

      const budget = consumeProjectBudget({
        stateDir: state.stateDir,
        service: "mixpanel",
        role: "seeded",
        limitPerHour: MIXPANEL_SEEDED_HOURLY_LIMIT,
        op: `check-b-export:${day}`,
      });
      if (!budget.ok) {
        throw new OracleBlockedError(
          "BLOCKED_RATE_LIMIT",
          "Mixpanel seeded hourly export budget exhausted",
        );
      }
      const params = new URLSearchParams({
        project_id: project.project_id,
        from_date: day,
        to_date: day,
        time_in_ms: "true",
      });
      let res: Response;
      try {
        res = await fetch(`${exportHost}/api/2.0/export?${params.toString()}`, {
          method: "GET",
          headers: { Authorization: basicAuth(user, secret), Accept: "text/plain" },
          redirect: "manual",
        });
      } catch (err) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          `Mixpanel export network error: ${err instanceof Error ? err.name : "error"}`,
        );
      }
      if (res.status === 401 || res.status === 403) {
        await drainQuietly(res);
        throw new OracleBlockedError(
          "BLOCKED_CREDENTIALS",
          `Mixpanel export rejected credentials with HTTP ${res.status}`,
        );
      }
      if (res.status === 429) {
        await drainQuietly(res);
        throw new OracleBlockedError("BLOCKED_RATE_LIMIT", "Mixpanel export returned HTTP 429");
      }
      if (!res.ok) {
        await drainQuietly(res);
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          `Mixpanel export failed with HTTP ${res.status}`,
        );
      }
      const text = await res.text();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        yield JSON.parse(line);
      }
    },
  };
}
