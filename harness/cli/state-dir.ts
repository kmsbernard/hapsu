import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ApprovalsConfig,
  type ProjectsConfig,
  parseCredentialsEnv,
  validateApprovalsConfig,
  validateProjectsConfig,
} from "../core/index.ts";

/**
 * Resolves the harness state directory outside the repository (§9.5, Decision 4):
 * 1. `HAPSU_HARNESS_STATE_DIR` if set
 * 2. `$XDG_STATE_HOME/hapsu-harness` if `XDG_STATE_HOME` is set
 * 3. `~/.local/state/hapsu-harness`
 */
export function resolveHarnessStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HAPSU_HARNESS_STATE_DIR?.trim();
  if (override) return path.resolve(override);
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg) return path.resolve(xdg, "hapsu-harness");
  return path.join(os.homedir(), ".local", "state", "hapsu-harness");
}

/** Matches only actual harness vendor credential variable names (never HAPSU_HARNESS_STATE_DIR). */
const HARNESS_CREDENTIAL_ENV_RE =
  /^HAPSU_HARNESS_(POSTHOG|MIXPANEL|SEGMENT)_[A-Z0-9_]+_(KEY|TOKEN|SECRET|USER)$/;

export interface LoadedStateDir {
  readonly stateDir: string;
  readonly exists: boolean;
  readonly projectsPath: string;
  readonly credentialsPath: string;
  readonly approvalsPath: string;
  readonly ledgerDir: string;
  readonly samplesDir: string;
  readonly projects: ProjectsConfig | null;
  readonly projectsErrors: readonly string[];
  /** Present credential variable names only (values kept separate and never logged). */
  readonly credentialNames: readonly string[];
  readonly credentialsFilePresent: boolean;
  readonly credentialsModeError?: string | undefined;
  readonly approvals: ApprovalsConfig | null;
  readonly approvalsErrors: readonly string[];
  readonly ledgerFiles: readonly string[];
}

/**
 * Loads and validates the harness state directory (§9.5).
 * Refuses `credentials.env` if its POSIX mode is wider than `0600`.
 * Never guesses a directory or project; reports exact paths and errors.
 */
export function inspectStateDir(env: NodeJS.ProcessEnv = process.env): {
  readonly state: LoadedStateDir;
  readonly credentials: Readonly<Record<string, string>>;
} {
  const stateDir = resolveHarnessStateDir(env);
  const projectsPath = path.join(stateDir, "projects.json");
  const credentialsPath = path.join(stateDir, "credentials.env");
  const approvalsPath = path.join(stateDir, "approvals.json");
  const ledgerDir = path.join(stateDir, "ledger");
  const samplesDir = path.join(stateDir, "samples");
  const exists = fs.existsSync(stateDir);

  let projects: ProjectsConfig | null = null;
  let projectsErrors: string[] = [];

  if (!exists) {
    projectsErrors.push(`State directory does not exist: ${stateDir}`);
  } else if (!fs.existsSync(projectsPath)) {
    projectsErrors.push(`Missing projects.json at ${projectsPath}`);
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(projectsPath, "utf8")) as unknown;
      const validation = validateProjectsConfig(parsed);
      if (validation.ok) {
        projects = parsed as ProjectsConfig;
      } else {
        projectsErrors = [...validation.errors];
      }
    } catch (err) {
      projectsErrors.push(
        `Failed to parse ${projectsPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let credentialsFilePresent = false;
  let credentialsModeError: string | undefined;
  const fromFile: Record<string, string> = {};

  if (fs.existsSync(credentialsPath)) {
    credentialsFilePresent = true;
    if (process.platform !== "win32") {
      const mode = fs.statSync(credentialsPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        credentialsModeError = `${credentialsPath} has mode 0${mode.toString(8)} (wider than 0600); run \`chmod 600 ${credentialsPath}\``;
      }
    }
    if (!credentialsModeError) {
      Object.assign(fromFile, parseCredentialsEnv(fs.readFileSync(credentialsPath, "utf8")));
    }
  }

  // Env vars always override credentials.env (§9.5), restricted to known harness credential names.
  const mergedCredentials: Record<string, string> = { ...fromFile };
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string" && v.length > 0 && HARNESS_CREDENTIAL_ENV_RE.test(k)) {
      mergedCredentials[k] = v;
    }
  }

  let approvals: ApprovalsConfig | null = null;
  let approvalsErrors: string[] = [];
  if (fs.existsSync(approvalsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(approvalsPath, "utf8")) as unknown;
      const validation = validateApprovalsConfig(parsed);
      if (validation.ok) {
        approvals = parsed as ApprovalsConfig;
      } else {
        approvalsErrors = [...validation.errors];
      }
    } catch (err) {
      approvalsErrors.push(
        `Failed to parse ${approvalsPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const ledgerFiles = fs.existsSync(ledgerDir)
    ? fs
        .readdirSync(ledgerDir)
        .filter((f) => f.endsWith(".json"))
        .sort()
    : [];

  return {
    state: {
      stateDir,
      exists,
      projectsPath,
      credentialsPath,
      approvalsPath,
      ledgerDir,
      samplesDir,
      projects,
      projectsErrors,
      credentialNames: Object.keys(mergedCredentials).sort(),
      credentialsFilePresent,
      ...(credentialsModeError !== undefined ? { credentialsModeError } : {}),
      approvals,
      approvalsErrors,
      ledgerFiles,
    },
    credentials: mergedCredentials,
  };
}

/**
 * Returns the exact expected `projects.json`, `credentials.env`, and `approvals.json` templates
 * for H0. Placeholders and empty values fail validation until replaced by a human.
 */
export function renderStateDirTemplates(): {
  readonly projectsJson: string;
  readonly credentialsEnv: string;
  readonly approvalsJson: string;
} {
  const projectsJson = `${JSON.stringify(
    {
      version: 1,
      projects: [
        {
          service: "posthog",
          role: "scratch",
          host: "https://us.i.posthog.com",
          export_host: "https://us.posthog.com",
          project_id: "<POSTHOG_SCRATCH_PROJECT_ID>",
          note: "Disposable PostHog project for ingest level 3 probes",
        },
        {
          service: "posthog",
          role: "seeded",
          host: "https://us.i.posthog.com",
          export_host: "https://us.posthog.com",
          project_id: "<POSTHOG_SEEDED_PROJECT_ID>",
          note: "Disposable PostHog project written ONLY by pnpm harness seed",
        },
        {
          service: "posthog",
          role: "sample",
          host: "https://us.posthog.com",
          project_id: "<POSTHOG_SAMPLE_PROJECT_ID>",
          note: "Existing production project — READ-ONLY, never write",
        },
        {
          service: "mixpanel",
          role: "scratch",
          host: "https://api.mixpanel.com",
          export_host: "https://data.mixpanel.com",
          project_id: "<MIXPANEL_SCRATCH_PROJECT_ID>",
          note: "Disposable free-plan Mixpanel project for ingest level 3 probes",
        },
        {
          service: "mixpanel",
          role: "seeded",
          host: "https://api.mixpanel.com",
          export_host: "https://data.mixpanel.com",
          project_id: "<MIXPANEL_SEEDED_PROJECT_ID>",
          note: "Disposable free-plan Mixpanel project written ONLY by pnpm harness seed",
        },
        {
          service: "mixpanel",
          role: "sample",
          host: "https://data.mixpanel.com",
          project_id: "<MIXPANEL_SAMPLE_PROJECT_ID>",
          note: "Existing old Mixpanel project with real history — READ-ONLY, never write",
        },
        {
          service: "segment",
          role: "scratch",
          host: "https://api.segment.io",
          export_host: "https://<SEGMENT_RECEIVER_WORKER_HOST>",
          project_id: "<SEGMENT_SCRATCH_SOURCE_ID>",
          note: "Disposable Segment source for ingest level 3 probes (export_host points to standing H13 receiver Worker)",
        },
        {
          service: "segment",
          role: "seeded",
          host: "https://api.segment.io",
          project_id: "<SEGMENT_SEEDED_SOURCE_ID>",
          note: "Disposable Segment source reserved for future Segment import seeding",
        },
      ],
    },
    null,
    2,
  )}\n`;

  const credentialsEnv = `# Harness vendor credentials — chmod 600 ~/.local/state/hapsu-harness/credentials.env
# NEVER copy this file into the repository, a worktree, logs, reports, or PR descriptions.
# NEVER put a write-capable token for any \`sample\` project here.

# PostHog — scratch (ingest probes + read/export)
HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY=
HAPSU_HARNESS_POSTHOG_SCRATCH_API_KEY=

# PostHog — seeded (pnpm harness seed write key + read-only export key for import checks)
HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY=
HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY=

# PostHog — sample (READ-ONLY export key; NO write key!)
HAPSU_HARNESS_POSTHOG_SAMPLE_API_KEY=

# Mixpanel — scratch (project token + service account for export)
HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN=
HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER=
HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET=

# Mixpanel — seeded (project token + service account for export)
HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN=
HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER=
HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET=

# Mixpanel — sample (READ-ONLY export credential; NO project ingest token!)
HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_USER=
HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_SECRET=

# Segment — scratch (write key + H13 standing receiver read token) & seeded source write key
HAPSU_HARNESS_SEGMENT_SCRATCH_WRITE_KEY=
HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN=
HAPSU_HARNESS_SEGMENT_SEEDED_WRITE_KEY=
`;

  const approvalsJson = `${JSON.stringify(
    {
      version: 1,
      import_level_3: {
        approved_by: "",
        approved_at: "",
        max_cost_usd_per_run: 0,
        note: "Fill in after the first measured Check D run (H9)",
      },
    },
    null,
    2,
  )}\n`;

  return { projectsJson, credentialsEnv, approvalsJson };
}
