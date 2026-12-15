/** The Mixpanel side of `hapsu import` (spec 6.9, docs/designs/remote-mixpanel-import.md §2). */

import type { WorkerBinding } from "../cf/api.ts";
import { CancelledError, type WizardUi, withSpinner } from "../cf/ui.ts";
import { checkLiveRowsBefore } from "../import/live-rows.ts";
import {
  estimateProfileFetchSeconds,
  validateMixpanelProjectId,
} from "../import/mixpanel-client.ts";
import { mixpanelBatchHint } from "../import/mixpanel-filter.ts";
import {
  checkTimezone,
  type EventClocks,
  type MixpanelProbeResult,
  type ProfileTotals,
  parseMixpanelRegion,
  parseMixpanelTimezone,
  probeMixpanel,
  TIMEZONE_PROBE_DAYS,
  type TimezoneCheck,
} from "../import/mixpanel-probe.ts";
import {
  MIXPANEL_SECRET_ENV,
  MIXPANEL_USERNAME_ENV,
  mixpanelEnteredSecretForms,
  mixpanelEnvironmentSecrets,
  mixpanelSecretForms,
  mixpanelSecretProblem,
  mixpanelServiceAccountFromEnv,
  mixpanelUsernameProblem,
} from "../import/mixpanel-secret.ts";
import {
  listImportProfiles,
  MIXPANEL_PROFILES_CAPABILITY,
  type MixpanelRegion,
} from "../import/scope.ts";
import { addUtcDays, MAX_ESTIMATED_IMPORT_STEPS } from "../import/window.ts";
import { extractSavedMixpanelSource } from "../import/workflow.ts";
import { UsageError } from "../io.ts";
import {
  type CredentialContext,
  type CredentialResult,
  type ImportSourceDescriptor,
  SourceBlockedError,
  type SourceContext,
} from "./import-source.ts";

const SECRET_NAME = "MIXPANEL_SERVICE_ACCOUNT";
/** Days of live history a snapshot can be ordered against (design §3.9.4). */
const SNAPSHOT_ORDER_DAYS = 30;
/** A day with more profiles has not been measured live (design §3.8 item 12). */
const MEASURED_PROFILES = 100_000;
const LONG_FETCH_SECONDS = 30 * 60;
const REGION_LABELS: Readonly<Record<MixpanelRegion, string>> = {
  us: "US",
  eu: "EU",
  in: "India",
};

export interface MixpanelOrigin {
  readonly region: MixpanelRegion;
  readonly projectId: string;
  readonly timezone: string;
  readonly profiles: boolean;
  /** The earlier run of this project left profiles out. */
  readonly profilesWereOff: boolean;
}

function promptCheck(parse: (value: string) => unknown) {
  return (value: string): string | undefined => {
    try {
      parse(value);
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
}

async function askTimezone(ui: WizardUi): Promise<string> {
  return parseMixpanelTimezone(
    await ui.text({
      message: "Project timezone, as shown in Mixpanel's Project Settings",
      placeholder: "Asia/Seoul",
      validate: promptCheck(parseMixpanelTimezone),
    }),
  );
}

/** Where a run's project timezone came from (#288). */
export type MixpanelTimezoneSource = "flag" | "earlier_run" | "prompt" | "default";

/**
 * The line every run prints before it contacts Mixpanel. A repeat run that finds no saved
 * settings falls back to the UTC default, and this line is how the operator notices.
 */
export function mixpanelTimezoneLine(timezone: string, source: MixpanelTimezoneSource): string {
  const from: Record<MixpanelTimezoneSource, string> = {
    flag: "from --mixpanel-timezone",
    earlier_run: "from the earlier run of this project",
    prompt: "as entered",
    default:
      "the default; no saved settings of an earlier run were found, so pass --mixpanel-timezone if the project uses another timezone",
  };
  return `Mixpanel project timezone: ${timezone} (${from[source]})`;
}

async function resolveOrigin(
  { flags, ui, mode, io }: SourceContext,
  inherited: MixpanelOrigin | null,
): Promise<MixpanelOrigin> {
  let region = flags["mixpanel-region"]
    ? parseMixpanelRegion(flags["mixpanel-region"])
    : inherited?.region;
  let projectRaw = flags["mixpanel-project"]?.trim() || inherited?.projectId;
  if (!projectRaw && ui) {
    region ??= await ui.select<MixpanelRegion>({
      message: "Where is your Mixpanel project's data stored?",
      initialValue: "us",
      options: [
        { value: "us", label: "United States", hint: "mixpanel.com" },
        { value: "eu", label: "European Union", hint: "eu.mixpanel.com" },
        { value: "in", label: "India", hint: "in.mixpanel.com" },
      ],
    });
    projectRaw = await ui.text({
      message: "Mixpanel project ID (Project Settings > Project ID)",
      placeholder: "1234567",
      validate: promptCheck(validateMixpanelProjectId),
    });
  }
  if (!projectRaw) {
    throw new UsageError(
      "missing --mixpanel-project <id> (no saved import profile found for this instance)",
    );
  }

  let timezone = flags["mixpanel-timezone"]
    ? parseMixpanelTimezone(flags["mixpanel-timezone"])
    : inherited?.timezone;
  let timezoneSource: MixpanelTimezoneSource = flags["mixpanel-timezone"]
    ? "flag"
    : timezone !== undefined
      ? "earlier_run"
      : "default";
  if (timezone === undefined && ui && mode === "import") {
    const old = await ui.confirm({
      message: "Was this Mixpanel project created before 2023?",
      initialValue: false,
    });
    if (old) {
      timezone = await askTimezone(ui);
      timezoneSource = "prompt";
    }
  }
  const timezoneLine = mixpanelTimezoneLine(timezone ?? "UTC", timezoneSource);
  if (ui) ui.info(timezoneLine);
  else io.stderr(`[import] ${timezoneLine}\n`);
  const profilesWereOff = inherited?.profiles === false;
  return {
    region: region ?? "us",
    projectId: validateMixpanelProjectId(projectRaw),
    timezone: timezone ?? "UTC",
    // A verification repeats the last import's choice, so that the next import still sees it.
    profiles: flags["no-profiles"] !== true && !(mode === "verify" && profilesWereOff),
    profilesWereOff,
  };
}

function formatDuration(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 10
    ? `about ${hours} h ${minutes % 60} min`
    : `about ${Math.round(minutes / 60)} h`;
}

interface Checked {
  readonly origin: MixpanelOrigin;
  readonly secret?: string;
  readonly timezone: TimezoneCheck;
  readonly timezoneProblem?: string;
  readonly profiles: ProfileTotals | null;
  readonly profilesProblem?: string;
  /** From the timezone check's download; absent when it did not run. */
  readonly eventsPerDay?: number;
}

/** Applies the timezone guard. In a terminal the operator can correct the timezone on the spot. */
async function guardTimezone(
  ctx: CredentialContext,
  origin: MixpanelOrigin,
  clocks: readonly EventClocks[],
): Promise<{ readonly origin: MixpanelOrigin; readonly timezone: TimezoneCheck }> {
  let current = origin;
  for (;;) {
    const timezone = checkTimezone(clocks, current.timezone);
    if (timezone.status !== "mismatch") return { origin: current, timezone };
    const detail = `${timezone.message}. Nothing was stored or imported.`;
    if (!ctx.ui || ctx.dryRun) throw new SourceBlockedError("mixpanel_timezone_mismatch", detail);
    ctx.ui.error(`Refusing to import ${detail}`);
    const correct = await ctx.ui.confirm({
      message: "Enter a different project timezone?",
      initialValue: true,
    });
    if (!correct) throw new SourceBlockedError("mixpanel_timezone_mismatch", detail);
    current = { ...current, timezone: await askTimezone(ctx.ui) };
  }
}

/** Shown while the probe downloads the recent export, which takes a while on a busy project. */
export const MIXPANEL_PROBE_PROGRESS =
  "Checking the service account against Mixpanel and reading recent events for the timezone check (can take a minute on a busy project)...";

async function checkCredential(
  ctx: CredentialContext,
  origin: MixpanelOrigin,
  stored: boolean,
): Promise<Checked> {
  const { io, ui } = ctx;
  /** Before anything can fail with the value in its text. `io.redactor` covers `main()`. */
  const redact = (forms: readonly string[]) => {
    for (const form of forms) {
      ctx.redactor.add(SECRET_NAME, form);
      io.redactor?.add(SECRET_NAME, form);
    }
  };
  const needed = !stored || ctx.flags["update-mixpanel-credentials"] === true;
  const unchecked = (problem: string): Checked => ({
    origin,
    timezone: { status: "unchecked" },
    timezoneProblem: problem,
    profiles: null,
    profilesProblem: problem,
  });
  const probe = (serviceAccount: string) => {
    redact(mixpanelSecretForms(serviceAccount));
    const run = () =>
      probeMixpanel({
        region: origin.region,
        projectId: origin.projectId,
        serviceAccount,
        profiles: origin.profiles,
        fetch: io.rawFetch ?? io.fetch,
        sleep: io.sleep,
        now: io.now(),
      });
    if (ui) {
      return withSpinner(ui, MIXPANEL_PROBE_PROGRESS, run, {
        onSuccess: (r) => (r.ok ? "Mixpanel service account verified" : "Mixpanel check failed"),
      });
    }
    io.stderr(`${MIXPANEL_PROBE_PROGRESS}\n`);
    return run();
  };
  const accept = async (
    result: Extract<MixpanelProbeResult, { ok: true }>,
    secret?: string,
  ): Promise<Checked> => ({
    ...(await guardTimezone(ctx, origin, result.clocks)),
    ...(secret !== undefined ? { secret } : {}),
    eventsPerDay: result.eventsPerDay,
    profiles: result.profiles,
    ...(result.profilesProblem ? { profilesProblem: result.profilesProblem } : {}),
  });

  const fromEnv = mixpanelServiceAccountFromEnv(io.env);
  if (fromEnv && "problem" in fromEnv) {
    if (!needed) return unchecked(fromEnv.problem);
    throw new SourceBlockedError("mixpanel_auth_failed", fromEnv.problem);
  }
  if (fromEnv) {
    const result = await probe(fromEnv.pair);
    if (result.ok) return accept(result, needed && !ctx.dryRun ? fromEnv.pair : undefined);
    // The run uses the stored service account, so a stale one in the environment must not stop it.
    if (!needed) return unchecked(result.detail);
    throw new SourceBlockedError(
      result.reason === "auth" ? "mixpanel_auth_failed" : "mixpanel_check_failed",
      result.detail,
    );
  }
  if (!needed || ctx.dryRun) {
    return unchecked(`set ${MIXPANEL_USERNAME_ENV} and ${MIXPANEL_SECRET_ENV} to check`);
  }
  if (!ui) {
    const missing = stored
      ? "--update-mixpanel-credentials needs a service account in the environment."
      : `${SECRET_NAME} is not stored on ${ctx.jobsWorker} and the environment has no service account.`;
    throw new SourceBlockedError(
      "mixpanel_auth_failed",
      missing,
      `Set ${MIXPANEL_USERNAME_ENV} and ${MIXPANEL_SECRET_ENV} in the environment and re-run, or run interactively in a terminal.`,
    );
  }

  ui.note(
    [
      "In Mixpanel, open Organization Settings > Service Accounts and create a service account:",
      `  • Project: ${origin.projectId}`,
      "  • Role: Consumer (read-only). If the project has classified data, also allow reading it.",
      "",
      `Hapsu stores it once as a Worker secret on ${ctx.jobsWorker} (after you confirm the plan below).`,
      "Later runs reuse it without asking again.",
    ].join("\n"),
    "Mixpanel service account",
  );
  for (;;) {
    const username = (
      await ui.text({ message: "Service account username", validate: mixpanelUsernameProblem })
    ).trim();
    const secret = (
      await ui.password({
        message: "Service account secret (hidden)",
        validate: mixpanelSecretProblem,
      })
    ).trim();
    redact(mixpanelEnteredSecretForms(username, secret));
    const pair = `${username}:${secret}`;
    const problem = mixpanelUsernameProblem(username) ?? mixpanelSecretProblem(secret);
    const result: MixpanelProbeResult = problem
      ? { ok: false, reason: "auth", detail: problem }
      : await probe(pair);
    if (result.ok) return accept(result, pair);
    ui.error(result.detail);
    const again = await ui.confirm({
      message: "Enter the service account again?",
      initialValue: true,
    });
    if (!again) throw new CancelledError("Import cancelled.");
  }
}

async function resolveCredential(
  ctx: CredentialContext,
  requested: MixpanelOrigin,
  stored: boolean,
): Promise<CredentialResult<MixpanelOrigin>> {
  if (ctx.mode === "verify") {
    return { origin: requested, storedLabel: "not needed to verify" };
  }
  const checked = await checkCredential(ctx, requested, stored);
  const { origin, timezone } = checked;
  const notices: string[] = [];
  const warnings: string[] = [];
  const report: Record<string, unknown> = {};

  if (timezone.status === "ok") {
    notices.push(`Timezone:     ${origin.timezone} (matches ${timezone.events} recent events)`);
    report.timezone_check = { status: "ok", events: timezone.events };
  } else {
    const why =
      checked.timezoneProblem ?? `Mixpanel has no events from the last ${TIMEZONE_PROBE_DAYS} days`;
    notices.push(`Timezone:     ${origin.timezone} (not checked: ${why})`);
    report.timezone_check = { status: "not_checked", reason: why };
  }

  // Needs no request of its own: the timezone check already read the recent export.
  const batchHint =
    checked.eventsPerDay === undefined
      ? null
      : mixpanelBatchHint({
          rowsPerDay: checked.eventsPerDay,
          batchDays: ctx.batchDays,
          ...(ctx.longestBatchDays !== undefined ? { longestBatchDays: ctx.longestBatchDays } : {}),
          ...(ctx.stepsAt ? { stepsAt: ctx.stepsAt, maxSteps: MAX_ESTIMATED_IMPORT_STEPS } : {}),
        });
  if (batchHint !== null) warnings.push(batchHint);

  if (!origin.profiles) {
    notices.push("Profiles:     skipped (--no-profiles)");
  } else {
    notices.push(
      "Profiles:     imported; they usually contain names and email addresses (--no-profiles skips them)",
    );
    if (checked.profiles) {
      const { total, pageSize } = checked.profiles;
      const seconds = estimateProfileFetchSeconds(total, pageSize);
      notices.push(
        `Fetch time:   ${formatDuration(seconds)} for all ${total.toLocaleString("en-US")} profiles; a repeat run fetches only profiles seen since the last one`,
      );
      report.profile_count = total;
      report.profile_fetch_seconds = seconds;
      if (total > MEASURED_PROFILES) {
        warnings.push(
          `This project has ${total.toLocaleString("en-US")} profiles. Imports of more than ${MEASURED_PROFILES.toLocaleString("en-US")} have not been measured yet and may run out of memory. Use --detach: the download alone takes ${formatDuration(seconds)}.`,
        );
      } else if (seconds >= LONG_FETCH_SECONDS) {
        warnings.push(
          `Downloading the profiles takes ${formatDuration(seconds)}. Use --detach to let it run without this terminal.`,
        );
      }
    } else {
      notices.push(
        `Fetch time:   unknown (profiles not counted: ${checked.profilesProblem ?? "no answer"})`,
      );
    }
    if (origin.profilesWereOff) {
      warnings.push(
        "The last import of this project ran with --no-profiles. This one imports user profiles; pass --no-profiles again to leave them out.",
      );
    }

    const orderedFrom = addUtcDays(ctx.lastDay, -SNAPSHOT_ORDER_DAYS);
    const live = await checkLiveRowsBefore({
      io: ctx.io,
      accountId: ctx.accountId,
      bucket: ctx.bucket,
      projectId: ctx.hapsuProjectId,
      fromDay: ctx.window.earliestDay,
      beforeDay: orderedFrom,
    });
    report.live_rows_before = { day: orderedFrom, status: live.status };
    if (live.status === "found") {
      warnings.push(
        `Hapsu already has live rows for project "${ctx.hapsuProjectId}" from before ${orderedFrom}. Imported profile values can replace newer live ones for users last seen before that day. Set --to to the day you switched the SDK to Hapsu.`,
      );
    } else if (live.status === "none") {
      notices.push(`Live rows:    none from before ${orderedFrom}`);
    } else {
      notices.push(
        `Live rows:    not checked (${live.reason}); if your app began sending to Hapsu before ${orderedFrom}, pass --to <cutover day>`,
      );
    }
  }
  return {
    origin,
    ...(checked.secret !== undefined ? { secret: checked.secret } : {}),
    notices,
    warnings,
    report,
  };
}

/** The imports a deployed `hapsu-jobs` says it can run. */
function workerCapabilities(bindings: readonly WorkerBinding[]): string[] {
  const listed = bindings.find((b) => b.name === "HAPSU_IMPORT_SOURCES")?.text ?? "";
  return listed.split(",").map((source) => source.trim());
}

function countLine(label: string, counts: unknown): string[] {
  if (typeof counts !== "object" || counts === null || Array.isArray(counts)) return [];
  const parts = Object.entries(counts)
    .filter(([, n]) => typeof n === "number" && n > 0)
    .map(([reason, n]) => `${reason}=${n}`);
  return parts.length > 0 ? [`  ${label.padEnd(15)}${parts.join(", ")}`] : [];
}

export const mixpanelImport: ImportSourceDescriptor<MixpanelOrigin> = {
  id: "mixpanel",
  label: "Mixpanel",
  secretName: SECRET_NAME,
  secretFormat: "<username>:<secret>",
  ownFlags: [
    "mixpanel-project",
    "mixpanel-region",
    "mixpanel-timezone",
    "no-profiles",
    "update-mixpanel-credentials",
  ],
  updateFlag: "update-mixpanel-credentials",
  projectFlag: "mixpanel-project",

  checkFlags(flags, mode) {
    if (flags["mixpanel-project"] !== undefined) {
      validateMixpanelProjectId(flags["mixpanel-project"]);
    }
    if (flags["mixpanel-region"] !== undefined) parseMixpanelRegion(flags["mixpanel-region"]);
    if (flags["mixpanel-timezone"] !== undefined) parseMixpanelTimezone(flags["mixpanel-timezone"]);
    if (mode === "verify" && flags["update-mixpanel-credentials"]) {
      throw new UsageError(
        "--update-mixpanel-credentials cannot be combined with --verify (verifying needs no Mixpanel credential)",
      );
    }
  },
  environmentSecrets: (env) =>
    mixpanelEnvironmentSecrets(env).map((value) => [SECRET_NAME, value] as const),
  secretForms: mixpanelSecretForms,
  unsupported(bindings, flags, mode) {
    const sources = workerCapabilities(bindings);
    if (!sources.includes("mixpanel")) {
      return "its HAPSU_IMPORT_SOURCES does not include mixpanel";
    }
    if (
      mode === "import" &&
      !flags["no-profiles"] &&
      !sources.includes(MIXPANEL_PROFILES_CAPABILITY)
    ) {
      return "its HAPSU_IMPORT_SOURCES does not include mixpanel-profiles (--no-profiles imports events only)";
    }
    return null;
  },

  savedFromWorkflow(info) {
    const saved = extractSavedMixpanelSource(info);
    if (!saved) return null;
    return {
      origin: {
        region: saved.mixpanelRegion,
        projectId: saved.mixpanelProjectId,
        timezone: saved.mixpanelTimezone,
        profiles: !saved.noProfiles,
        profilesWereOff: false,
      },
      projectId: saved.projectId,
      ...(saved.batchDays !== undefined ? { batchDays: saved.batchDays } : {}),
    };
  },
  async savedFromStore(store) {
    const newest = (await listImportProfiles(store, "mixpanel"))[0];
    if (!newest) return null;
    return {
      origin: {
        region: newest.mixpanel_region,
        projectId: newest.mixpanel_project_id,
        timezone: newest.mixpanel_timezone,
        profiles: true,
        profilesWereOff: false,
      },
      projectId: newest.project_id,
      batchDays: newest.batch_days,
    };
  },
  describeSaved: ({ projectId, region }) => `Mixpanel ${projectId} (${REGION_LABELS[region]})`,
  matchesSaved(flags, _env, saved) {
    const region = flags["mixpanel-region"];
    return (
      flags["mixpanel-project"]?.trim() === saved.projectId &&
      (region === undefined || parseMixpanelRegion(region) === saved.region)
    );
  },
  resolveOrigin,
  resolveCredential,

  describeOrigin: ({ projectId, region }) =>
    `Mixpanel project ${projectId} (${REGION_LABELS[region]})`,
  actionLabel: {
    import: "remote import (Mixpanel -> R2 -> Iceberg)",
    verify: "remote verify (staged export counts vs Basin SQL)",
  },
  credentialLabel: "Mixpanel key:",
  batchingNote: () => "",
  commandFlags: ({ projectId, region, timezone, profiles }) => ({
    project: [
      "--mixpanel-project",
      projectId,
      ...(region !== "us" ? ["--mixpanel-region", region] : []),
      ...(timezone !== "UTC" ? ["--mixpanel-timezone", timezone] : []),
    ],
    options: profiles ? [] : ["--no-profiles"],
  }),
  workflowOrigin: ({ region, projectId, timezone, profiles }, bindings) => ({
    source: "mixpanel",
    mixpanelRegion: region,
    mixpanelProjectId: projectId,
    mixpanelTimezone: timezone,
    // A Worker without profile support imports events only, and rejects the param as unknown.
    ...(!profiles && workerCapabilities(bindings).includes(MIXPANEL_PROFILES_CAPABILITY)
      ? { noProfiles: true as const }
      : {}),
  }),
  reportSource: ({ region, projectId, timezone }) => ({
    mixpanel_region: region,
    mixpanel_project_id: projectId,
    mixpanel_timezone: timezone,
  }),
  reportOptions: ({ profiles }) => ({ profiles }),
  importsProfiles: ({ profiles }) => profiles,
  storedReportField: "mixpanel_service_account_stored",

  emptyNote:
    "Mixpanel returned 0 events in this window — old app traffic appears finished; run --verify and retire Mixpanel.",
  verifyStep: "Verify that everything Mixpanel exported reached Hapsu",
  repeatFlags: (params) => (params.noProfiles === true ? " --no-profiles" : ""),
  retireStep: () => ({
    title:
      "After retiring Mixpanel, remove the temporary secret AND delete the service account in Mixpanel",
    revoke: "Delete in Mixpanel: Organization Settings > Service Accounts",
  }),
  cleanup: {
    absent:
      "also delete the service account in Mixpanel (Organization Settings > Service Accounts).",
    absentJson:
      "Also delete the service account in Mixpanel under Organization Settings > Service Accounts if you have not already.",
    deleted:
      "deleting this Worker secret does NOT delete the service account in Mixpanel — delete it in Mixpanel (Organization Settings > Service Accounts) too.",
    deletedJson:
      "Deleting the Cloudflare Worker secret does NOT delete the service account in Mixpanel — also delete it under Organization Settings > Service Accounts.",
    outro: "Remember to delete the service account in Mixpanel too.",
  },
  completionLines(output) {
    const lines: string[] = [];
    const details = output.details as Record<string, unknown> | undefined;
    lines.push(...countLine("Discarded:", details?.discarded));
    lines.push(...countLine("Rejected:", details?.rejected));
    const profiles = output.profiles as Record<string, unknown> | undefined;
    if (profiles && typeof profiles === "object") {
      const scope =
        typeof profiles.since === "string" ? `seen since ${profiles.since}` : "full snapshot";
      lines.push(
        `  Profiles:      ${Number(profiles.fetched ?? 0)} fetched, ${Number(profiles.rowsLoaded ?? 0)} rows loaded on ${String(profiles.snapshotDay ?? "?")} (${scope})`,
        ...countLine("  discarded:", profiles.discarded),
        ...countLine("  rejected:", profiles.rejected),
      );
    }
    return lines;
  },
  verify: {
    kind: "staged-export",
    counts: ({ exported, hapsu, loss }) =>
      `exported=${exported}, Hapsu=${hapsu}, explained_loss=${loss}`,
    notes: [
      "This compares Hapsu with the counts recorded while importing. It does not prove that Mixpanel exported every event.",
    ],
  },
};
