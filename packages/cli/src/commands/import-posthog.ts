/** The PostHog side of `hapsu import` (brief 6.9, docs/designs/remote-posthog-import.md). */

import { envValue } from "../cf/context.ts";
import { isSshSession } from "../cf/remediate.ts";
import { offerBrowserOpen, pasteAndVerify } from "../cf/tokens-guide.ts";
import { CancelledError, withSpinner } from "../cf/ui.ts";
import {
  assertPublicPostHogHost,
  DEFAULT_POSTHOG_HOST,
  normalizePostHogHost,
  POSTHOG_API_KEY_ENV,
  PostHogHostUnreachableError,
  validatePostHogProjectId,
} from "../import/posthog-client.ts";
import {
  POSTHOG_CLOUD_EU_HOST,
  POSTHOG_CLOUD_US_HOST,
  POSTHOG_REQUIRED_SCOPES,
  type PostHogKeyValidationResult,
  parsePostHogProjectInput,
  validatePostHogKey,
  validatePostHogKeyInput,
} from "../import/posthog-probe.ts";
import { listImportProfiles } from "../import/scope.ts";
import { DEFAULT_EXPORT_LOOKBACK_DAYS } from "../import/window.ts";
import { extractSavedProfileFromWorkflow } from "../import/workflow.ts";
import { UsageError } from "../io.ts";
import {
  type CredentialContext,
  type CredentialResult,
  type ImportFlags,
  type ImportSourceDescriptor,
  parseNonNegativeInt,
  SourceBlockedError,
  type SourceContext,
} from "./import-source.ts";

export interface PostHogOrigin {
  readonly host: string;
  readonly projectId: string;
  readonly exportLookbackDays: number;
}

function lookbackDays(flags: ImportFlags): number {
  const days = parseNonNegativeInt(
    flags["export-lookback-days"],
    DEFAULT_EXPORT_LOOKBACK_DAYS,
    "--export-lookback-days",
  );
  if (days > 30) {
    throw new UsageError("--export-lookback-days must be between 0 and 30");
  }
  return days;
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

async function resolveOrigin(
  { flags, io, ui }: SourceContext,
  inherited: PostHogOrigin | null,
): Promise<PostHogOrigin> {
  let hostRaw =
    flags["posthog-host"]?.trim() || io.env.POSTHOG_HOST?.trim() || inherited?.host || undefined;
  let projectRaw = flags["posthog-project"]?.trim() || inherited?.projectId;

  if (!projectRaw && ui) {
    if (!hostRaw) {
      const hostChoice = await ui.select<"us" | "eu" | "self">({
        message: "Where is your PostHog project hosted?",
        initialValue: "us",
        options: [
          { value: "us", label: "PostHog Cloud — US", hint: POSTHOG_CLOUD_US_HOST },
          { value: "eu", label: "PostHog Cloud — EU", hint: POSTHOG_CLOUD_EU_HOST },
          { value: "self", label: "Self-hosted PostHog (public HTTPS URL)" },
        ],
      });
      if (hostChoice === "us") hostRaw = POSTHOG_CLOUD_US_HOST;
      else if (hostChoice === "eu") hostRaw = POSTHOG_CLOUD_EU_HOST;
      else {
        hostRaw = await ui.text({
          message: "Self-hosted PostHog HTTPS URL",
          placeholder: "https://posthog.example.com",
          validate: promptCheck(assertPublicPostHogHost),
        });
      }
    }

    const projInput = await ui.text({
      message: "PostHog project ID (or paste any PostHog project URL)",
      placeholder: "12345 or https://us.posthog.com/project/12345/...",
      validate: promptCheck(parsePostHogProjectInput),
    });
    const parsedProj = parsePostHogProjectInput(projInput);
    projectRaw = parsedProj.projectId;
    if (parsedProj.host) hostRaw = parsedProj.host;
  }

  if (!projectRaw) {
    throw new UsageError(
      "missing --posthog-project <id> (no saved import profile found for this instance)",
    );
  }

  const parsedInput = parsePostHogProjectInput(projectRaw);
  const projectId = validatePostHogProjectId(parsedInput.projectId);
  const host = normalizePostHogHost(flags["posthog-host"]?.trim() || parsedInput.host || hostRaw);
  const exportLookbackDays =
    flags["export-lookback-days"] === undefined && inherited
      ? inherited.exportLookbackDays
      : lookbackDays(flags);
  try {
    return { host: assertPublicPostHogHost(host), projectId, exportLookbackDays };
  } catch (err) {
    if (err instanceof PostHogHostUnreachableError) {
      throw new SourceBlockedError("posthog_host_unreachable", err.message);
    }
    throw err;
  }
}

function blockedByProbe(
  probe: Extract<PostHogKeyValidationResult, { ok: false }>,
  fixOverride?: string,
): SourceBlockedError {
  return new SourceBlockedError(
    probe.reason === "host_unreachable" ? "posthog_host_unreachable" : "posthog_auth_failed",
    probe.detail,
    fixOverride,
    probe.httpStatus,
  );
}

async function resolveCredential(
  ctx: CredentialContext,
  origin: PostHogOrigin,
  stored: boolean,
): Promise<CredentialResult<PostHogOrigin>> {
  const { io, ui, redactor, flags, jobsWorker } = ctx;
  const envKey = envValue(io.env, POSTHOG_API_KEY_ENV);
  const update = flags["update-posthog-key"] === true;
  const keep: CredentialResult<PostHogOrigin> = {
    origin,
    planLines:
      stored && envKey && !update
        ? [
            `Env notice:   POSTHOG_API_KEY in env is ignored (using secret stored on ${jobsWorker}; pass --update-posthog-key to replace)`,
          ]
        : [],
  };
  if ((stored && !update) || ctx.dryRun) return keep;

  const { projectId } = origin;
  const check = (host: string, apiKey: string) =>
    validatePostHogKey({ host, projectId, apiKey, fetch: io.fetch, sleep: io.sleep });

  if (envKey) {
    redactor.add("posthog-key", envKey);
    const inputErr = validatePostHogKeyInput(envKey);
    if (inputErr) {
      throw new SourceBlockedError(
        "posthog_auth_failed",
        inputErr,
        "Set POSTHOG_API_KEY to a PostHog Personal API Key (phx_...) with batch_export:read, batch_export:write, and query:read scopes.",
      );
    }
    const probe = ui
      ? await withSpinner(ui, "Validating POSTHOG_API_KEY against PostHog...", () =>
          check(origin.host, envKey),
        )
      : await check(origin.host, envKey);
    if (probe.ok) return { ...keep, secret: envKey };

    if (probe.reason === "wrong_region" && probe.suggestedHost && ui) {
      ui.warn(probe.detail);
      const switchHost = await ui.confirm({
        message: `Switch PostHog host to ${probe.suggestedHost} and re-verify?`,
        initialValue: true,
      });
      if (!switchHost) throw new CancelledError("Import cancelled.");
      const retryProbe = await check(probe.suggestedHost, envKey);
      if (!retryProbe.ok) throw blockedByProbe(retryProbe);
      return { ...keep, origin: { ...origin, host: probe.suggestedHost }, secret: envKey };
    }
    throw blockedByProbe(
      probe,
      probe.suggestedHost
        ? `Re-run with --posthog-host ${probe.suggestedHost} (your PostHog key belongs to that region).`
        : undefined,
    );
  }

  if (!ui) {
    throw new SourceBlockedError(
      "posthog_auth_failed",
      `POSTHOG_API_KEY is not stored on ${jobsWorker} and POSTHOG_API_KEY env is not set.`,
      `Set POSTHOG_API_KEY in the environment (scopes: ${POSTHOG_REQUIRED_SCOPES.join(", ")}) and re-run, or run interactively in a terminal.`,
    );
  }

  await offerBrowserOpen(
    ui,
    ctx.openBrowser,
    `${origin.host}/settings/user-api-keys`,
    "PostHog Personal API Key",
    [
      `Create a Personal API Key on ${origin.host} with these scopes:`,
      `  • ${POSTHOG_REQUIRED_SCOPES.join("\n  • ")}`,
      "",
      `Hapsu stores this key once as a Worker secret on ${jobsWorker} (after you confirm the plan below).`,
      "Future weekly incremental runs and --verify will reuse it without asking again.",
    ].join("\n"),
    {
      isSsh: isSshSession(io.env),
      reminder: null,
      allowedOrigins: [new URL(origin.host).origin],
      openedMessage:
        "Opened PostHog Personal API Keys in your browser. Create the key and paste it below.",
    },
  );

  const pasted = await pasteAndVerify<string>({
    ui,
    io,
    redactor,
    secretLabel: "posthog-key",
    validate: validatePostHogKeyInput,
    promptMessage: "Paste your PostHog Personal API Key (hidden)",
    retryMessage: "Paste a different PostHog Personal API Key?",
    failTitle: "PostHog API key check failed",
    verify: async (candidate) => {
      const probe = await withSpinner(
        ui,
        "Checking PostHog API key scopes...",
        () => check(origin.host, candidate),
        {
          onSuccess: (r) => (r.ok ? "PostHog API key verified" : "PostHog API key rejected"),
        },
      );
      if (probe.ok) return { ok: true, value: origin.host };
      if (probe.reason === "wrong_region" && probe.suggestedHost) {
        ui.warn(probe.detail);
        const switchHost = await ui.confirm({
          message: `Switch PostHog host to ${probe.suggestedHost} and re-verify?`,
          initialValue: true,
        });
        if (switchHost) {
          const retryProbe = await check(probe.suggestedHost, candidate);
          if (retryProbe.ok) return { ok: true, value: probe.suggestedHost };
          return { ok: false, error: retryProbe.detail };
        }
      }
      return { ok: false, error: probe.detail };
    },
  });
  return { ...keep, origin: { ...origin, host: pasted.value }, secret: pasted.token };
}

export const posthogImport: ImportSourceDescriptor<PostHogOrigin> = {
  id: "posthog",
  label: "PostHog",
  secretName: "POSTHOG_API_KEY",
  ownFlags: ["posthog-project", "posthog-host", "update-posthog-key", "export-lookback-days"],
  updateFlag: "update-posthog-key",
  projectFlag: "posthog-project",

  checkFlags(flags) {
    lookbackDays(flags);
  },
  environmentSecrets: (env) => POSTHOG_API_KEY_ENV.map((name) => [name, env[name]] as const),
  secretForms: (secret) => [secret],
  unsupported: () => null,

  savedFromWorkflow(info) {
    const saved = extractSavedProfileFromWorkflow(info);
    if (!saved) return null;
    return {
      origin: {
        host: saved.posthogHost,
        projectId: saved.posthogProjectId,
        exportLookbackDays: saved.exportLookbackDays ?? DEFAULT_EXPORT_LOOKBACK_DAYS,
      },
      projectId: saved.projectId,
      ...(saved.batchDays !== undefined ? { batchDays: saved.batchDays } : {}),
    };
  },
  async savedFromStore(store) {
    const newest = (await listImportProfiles(store))[0];
    if (!newest) return null;
    return {
      origin: {
        host: newest.posthog_host,
        projectId: newest.posthog_project_id,
        exportLookbackDays: newest.export_lookback_days,
      },
      projectId: newest.project_id,
      batchDays: newest.batch_days,
    };
  },
  describeSaved({ host, projectId }) {
    const place =
      host === POSTHOG_CLOUD_US_HOST
        ? "US Cloud"
        : host === POSTHOG_CLOUD_EU_HOST
          ? "EU Cloud"
          : host;
    return `PostHog ${projectId} (${place})`;
  },
  matchesSaved(flags, env, saved) {
    const input = parsePostHogProjectInput(flags["posthog-project"]?.trim() ?? "");
    const host = flags["posthog-host"]?.trim() || input.host || env.POSTHOG_HOST?.trim();
    return (
      input.projectId === saved.projectId && (!host || normalizePostHogHost(host) === saved.host)
    );
  },
  resolveOrigin,
  resolveCredential,

  describeOrigin: ({ projectId, host }) => `PostHog project ${projectId} (${host})`,
  actionLabel: {
    import: "remote import (PostHog -> R2 -> Iceberg)",
    verify: "remote verify (PostHog HogQL vs Basin SQL)",
  },
  credentialLabel: "PostHog key:",
  batchingNote: ({ exportLookbackDays }) => ` · ${exportLookbackDays}d lookback`,
  commandFlags: ({ projectId, host, exportLookbackDays }) => ({
    project: [
      "--posthog-project",
      projectId,
      ...(host !== DEFAULT_POSTHOG_HOST ? ["--posthog-host", host] : []),
    ],
    options:
      exportLookbackDays !== DEFAULT_EXPORT_LOOKBACK_DAYS
        ? ["--export-lookback-days", String(exportLookbackDays)]
        : [],
  }),
  workflowOrigin: ({ host, projectId, exportLookbackDays }) => ({
    posthogHost: host,
    posthogProjectId: projectId,
    exportLookbackDays,
  }),
  reportSource: ({ host, projectId }) => ({ posthog_host: host, posthog_project_id: projectId }),
  importsProfiles: () => false,
  reportOptions: ({ exportLookbackDays }) => ({ export_lookback_days: exportLookbackDays }),
  storedReportField: "posthog_key_stored",

  emptyNote:
    "PostHog returned 0 events in this window — old app traffic appears finished; run --verify and retire PostHog.",
  verifyStep: "Verify imported event counts against PostHog",
  repeatFlags: () => "",
  retireStep(params) {
    const host = typeof params.posthogHost === "string" ? params.posthogHost : DEFAULT_POSTHOG_HOST;
    return {
      title: "After retiring PostHog, remove the temporary secret AND revoke the key in PostHog",
      revoke: `Revoke in PostHog: ${host}/settings/user-api-keys`,
    };
  },
  cleanup: {
    absent: "also revoke the Personal API Key in PostHog (Settings > Personal API Keys).",
    absentJson:
      "Also revoke the Personal API Key in PostHog Settings > Personal API Keys if you have not already.",
    deleted:
      "deleting this Worker secret does NOT revoke the key in PostHog — revoke it in PostHog (Settings > Personal API Keys) too.",
    deletedJson:
      "Deleting the Cloudflare Worker secret does NOT revoke the key in PostHog — also revoke it under PostHog Settings > Personal API Keys.",
    outro: "Remember to revoke the key in PostHog too.",
  },
  completionLines: () => [],
  verify: {
    kind: "posthog-hogql",
    counts: ({ source, exported, hapsu, loss }) =>
      `PostHog=${source}, exported=${exported}, Hapsu=${hapsu}, explained_loss=${loss}`,
    notes: [],
  },
};
