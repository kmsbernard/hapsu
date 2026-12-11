/**
 * `hapsu webhook add <source>`: connect a third-party webhook source to an instance's
 * ingest Worker (brief 6.2, 6.6; work plan D11).
 *
 * Generates a fresh webhook token, prints the endpoint URL and Authorization header to paste
 * into the provider dashboard, reads an optional signing secret (hidden prompt or
 * `HAPSU_WEBHOOK_SIGNING_SECRET`, never a CLI flag), and writes `INGEST_WEBHOOK_<SOURCE>` in
 * one Cloudflare API call. Replacing an existing secret requires explicit confirmation
 * (`ui.confirm` interactively, or `--yes` in non-interactive runs).
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import { CloudflareApi } from "./api.ts";
import type { AuthSourceKind } from "./auth-resolver.ts";
import { deps, type Tokens } from "./context.ts";
import { workerUrl } from "./instance.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import { CancelledError, type WizardUi } from "./ui.ts";

/** Metadata per supported webhook source. Adding a new source is one entry here. */
export const WEBHOOK_SOURCE_META = {
  revenuecat: { label: "RevenueCat" },
} as const satisfies Record<string, { readonly label: string }>;

export type WebhookSource = keyof typeof WEBHOOK_SOURCE_META;

/** Webhook sources supported by `hapsu webhook add`. */
export const WEBHOOK_SOURCES = Object.keys(WEBHOOK_SOURCE_META) as readonly WebhookSource[];

/** Prefix for per-source ingest Worker webhook secrets (`INGEST_WEBHOOK_<SOURCE>`). */
export const WEBHOOK_SECRET_PREFIX = "INGEST_WEBHOOK_";

/** Environment variable for passing an optional signing secret in non-interactive runs. */
export const WEBHOOK_SIGNING_SECRET_ENV = "HAPSU_WEBHOOK_SIGNING_SECRET";

export function isWebhookSource(value: string): value is WebhookSource {
  return Object.hasOwn(WEBHOOK_SOURCE_META, value);
}

/** Secret binding name on `hapsu-ingest` for a webhook source. */
export function webhookSecretName(source: WebhookSource): string {
  return `${WEBHOOK_SECRET_PREFIX}${source.toUpperCase()}`;
}

/** Extracts sorted lowercase webhook source names from an ingest Worker's secret names. */
export function webhookSourcesFromSecrets(secretNames: readonly string[]): string[] {
  return secretNames
    .filter(
      (name) =>
        name.startsWith(WEBHOOK_SECRET_PREFIX) && name.length > WEBHOOK_SECRET_PREFIX.length,
    )
    .map((name) => name.slice(WEBHOOK_SECRET_PREFIX.length).toLowerCase())
    .sort();
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Generates a fresh webhook token (`hwh_<48 hex chars>` = 192 bits of entropy). */
export function generateWebhookToken(randomBytes: (size: number) => Uint8Array): string {
  return `hwh_${hex(randomBytes(24))}`;
}

export interface WebhookAddOptions {
  readonly source: WebhookSource;
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly project: string;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly yes: boolean;
  readonly nonInteractive: boolean;
  /** Injectable UI for unit tests. */
  readonly ui?: WizardUi;
  readonly authSource?: AuthSourceKind;
}

export async function runWebhookAdd(o: WebhookAddOptions, rawIo: Io): Promise<number> {
  const redactor = new Redactor({
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const io = redactor.wrap(rawIo);
  const d = deps(rawIo);
  const retry = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);

  const sourceLabel = WEBHOOK_SOURCE_META[o.source].label;
  const secretName = webhookSecretName(o.source);
  const ingestWorker = o.names.worker.ingest;

  try {
    const [workers, subdomain, domains] = await Promise.all([
      api.listWorkers(),
      api.workersSubdomain(),
      api.listWorkerDomains().catch(() => []),
    ]);
    if (!workers.includes(ingestWorker)) {
      throw new Error(
        `Worker ${ingestWorker} does not exist. Check the account and instance name with hapsu status --name ${o.names.instance}.`,
      );
    }
    const [existingSecrets, workersDev, bindingsResult] = await Promise.all([
      api.workerSecretNames(ingestWorker),
      api.workerSubdomainEnabled(ingestWorker).catch(() => null),
      api
        .workerSettingsBindings(ingestWorker)
        .then((bindings) => ({ ok: true as const, bindings }))
        .catch(() => ({ ok: false as const, bindings: null })),
    ]);
    const markerProblem = workerMarkerProblem(
      ingestWorker,
      {
        marker: extractWorkerMarker(bindingsResult.bindings),
        markerReadable: bindingsResult.ok,
      },
      o.names.instance,
    );
    if (markerProblem) {
      throw new Error(
        `Refusing to configure webhook on ${ingestWorker}: ${markerProblem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
      );
    }
    const replacedExisting = existingSecrets.includes(secretName);
    // Prefer an attached Custom Domain: production instances turn workers.dev off.
    const customDomain = domains.find((x) => x.service === ingestWorker);
    const baseUrl = customDomain
      ? `https://${customDomain.hostname}`
      : workersDev === false
        ? null
        : workerUrl(subdomain, ingestWorker);
    const webhookUrl = baseUrl ? `${baseUrl}/webhooks/${o.source}` : null;
    const displayUrl = webhookUrl ?? `https://<your-ingest-host>/webhooks/${o.source}`;
    const hostNote =
      baseUrl !== null
        ? null
        : workersDev === false
          ? "workers.dev is disabled; replace <your-ingest-host> with your ingest custom domain."
          : "no workers.dev subdomain is registered; replace <your-ingest-host> with your ingest host.";

    // Signing secret comes from environment or an interactive hidden prompt, never a CLI flag.
    const envSigningSecret = rawIo.env[WEBHOOK_SIGNING_SECRET_ENV]?.trim() ?? "";
    let signingSecret: string | undefined = envSigningSecret !== "" ? envSigningSecret : undefined;
    if (signingSecret) redactor.add("signing-secret", signingSecret);

    // Dry run: report the plan without generating or printing an unused token.
    if (o.dryRun) {
      const plan = {
        ok: true,
        instance: o.names.instance,
        worker: ingestWorker,
        source: o.source,
        secret_name: secretName,
        project: o.project,
        webhook_url: webhookUrl,
        hmac_enabled: signingSecret !== undefined,
        replaced_existing: replacedExisting,
        dry_run: true,
      };
      if (o.json) {
        rawIo.stdout(`${JSON.stringify(plan, null, 2)}\n`);
      } else {
        const lines = [
          `Dry run (not written): would ${replacedExisting ? "replace" : "write"} ${secretName} on ${ingestWorker}.`,
          `  Webhook URL    ${displayUrl}`,
          `  Project        ${o.project}`,
          `  HMAC signing   ${signingSecret !== undefined ? `enabled (from ${WEBHOOK_SIGNING_SECRET_ENV})` : "disabled unless entered interactively"}`,
        ];
        if (hostNote) lines.push(`  Note           ${hostNote}`);
        if (replacedExisting) {
          lines.push(
            `  Warning        ${secretName} already exists; writing replaces the whole secret (pass --yes in non-interactive runs).`,
          );
        }
        rawIo.stdout(`${lines.join("\n")}\n`);
      }
      return EXIT_OK;
    }

    // Replacing an existing secret invalidates the live token immediately, drops any extra
    // entries (rotation tokens / other projects), and turns HMAC off unless re-entered.
    const interactiveMode = !o.json && !o.nonInteractive;
    const ui = interactiveMode
      ? (o.ui ?? d.ui(io, { scrub: (s) => redactor.scrub(s) }))
      : undefined;

    if (replacedExisting) {
      if (ui) {
        ui.intro(`hapsu webhook add ${o.source}`);
        ui.warn(
          [
            `${secretName} is already set on ${ingestWorker}. Worker secrets cannot be read back, so writing replaces the entire secret:`,
            "- the current live token stops working immediately (deliveries fail with 401 until the provider dashboard is updated);",
            "- any additional tokens or projects configured by hand are removed;",
            signingSecret !== undefined
              ? `- HMAC signing will use ${WEBHOOK_SIGNING_SECRET_ENV} from your environment (replacing any previous signing secret).`
              : "- HMAC signing will be turned off unless you enter a signing secret again.",
          ].join("\n"),
        );
        const confirmed = await ui.confirm({
          message: `Replace existing ${secretName} on ${ingestWorker}?`,
          initialValue: false,
        });
        if (!confirmed) {
          io.stderr("Cancelled. Existing secret was not changed.\n");
          return EXIT_FAILED;
        }
      } else if (!o.yes) {
        throw new Error(
          `${secretName} already exists on ${ingestWorker}. Replacing it invalidates the live token immediately, drops any other tokens/projects in the secret, and turns HMAC off unless ${WEBHOOK_SIGNING_SECRET_ENV} is set. Re-run with --yes to replace it, or use npx wrangler secret put ${secretName} --name ${ingestWorker} to edit the JSON array directly.`,
        );
      }
    }

    const token = generateWebhookToken(d.randomBytes);
    const authorizationHeader = `Bearer ${token}`;

    if (ui) {
      if (!replacedExisting) ui.intro(`hapsu webhook add ${o.source}`);
      ui.note(
        [
          `URL:           ${displayUrl}`,
          `Authorization: ${authorizationHeader}`,
          `Project:       ${o.project}`,
          ...(hostNote ? [`Note:          ${hostNote}`] : []),
        ].join("\n"),
        `Paste into ${sourceLabel} webhook settings`,
      );

      if (signingSecret === undefined) {
        const entered = (
          await ui.password({
            message: `${sourceLabel} HMAC signing secret (optional; paste here to enable HMAC verification, or press Enter to skip)`,
          })
        ).trim();
        if (entered !== "") {
          signingSecret = entered;
          redactor.add("signing-secret", signingSecret);
        }
      }
    }

    const secretPayload = JSON.stringify([
      {
        project: o.project,
        token,
        ...(signingSecret !== undefined ? { signing_secret: signingSecret } : {}),
      },
    ]);

    const secretValues = signingSecret !== undefined ? [token, signingSecret] : [token];
    await api.putWorkerSecret(ingestWorker, secretName, secretPayload, secretValues);

    const report = {
      ok: true,
      instance: o.names.instance,
      ...(o.authSource ? { auth_source: o.authSource } : {}),
      worker: ingestWorker,
      source: o.source,
      secret_name: secretName,
      project: o.project,
      webhook_url: webhookUrl,
      authorization_header: authorizationHeader,
      token,
      hmac_enabled: signingSecret !== undefined,
      replaced_existing: replacedExisting,
      dry_run: false,
    };

    if (o.json) {
      // Output intentionally carries the newly generated webhook token once (never the signing secret).
      rawIo.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const lines = [
        `Wrote ${secretName} on ${ingestWorker}.`,
        `  Webhook URL    ${displayUrl}`,
        `  Authorization  ${authorizationHeader}`,
        `  Project        ${o.project}`,
        `  HMAC signing   ${signingSecret !== undefined ? "enabled (signing_secret stored)" : "disabled (token only)"}`,
      ];
      if (hostNote) lines.push(`  Note           ${hostNote}`);
      if (replacedExisting) {
        lines.push(`  Replaced       previous ${secretName} value was overwritten.`);
      }
      // Seen live (#211): signed deliveries got 401 unknown_webhook_token for about 6 seconds.
      lines.push(
        "  Propagation    wait ~5-15 seconds before sending a test event; until the new credentials reach Cloudflare's edge, deliveries can get 401.",
      );
      lines.push(
        `  Rotation       save the token (and signing secret) in a secret manager; to keep multiple tokens or projects, write the full JSON array with: npx wrangler secret put ${secretName} --name ${ingestWorker}`,
      );
      rawIo.stdout(`${lines.join("\n")}\n`);
    }
    return EXIT_OK;
  } catch (err) {
    if (err instanceof CancelledError) {
      io.stderr("Cancelled. No secret was changed.\n");
      return EXIT_FAILED;
    }
    const message = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (o.json) {
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: o.names.instance, source: o.source, error: message })}\n`,
      );
    }
    io.stderr(`Webhook setup failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
