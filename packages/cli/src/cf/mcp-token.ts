/**
 * `hapsu mcp-token rotate` (issue #328): replaces the MCP Worker's `MCP_AUTH_TOKENS` secret with
 * one new token and prints it once.
 *
 * A Worker secret cannot be read back, so the CLI cannot keep the current tokens and add one:
 * the only change that needs nothing from the operator is a full replacement. Every client that
 * uses an old token gets 401 at once (immediate cutover); the zero-downtime path stays the
 * Wrangler runbook in docs/guides/operations.md §3.2. The same command covers a lost token.
 *
 * The new token goes only to the final stdout output. It is redacted from progress, prompts and
 * errors, and never written to a file.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor, UsageError } from "../io.ts";
import { CloudflareApi, type WorkerBinding } from "./api.ts";
import type { AuthSourceKind } from "./auth-resolver.ts";
import { deps, type Tokens } from "./context.ts";
import { poll } from "./deploy.ts";
import { generateCredentials } from "./init.ts";
import { DEFAULT_VERIFY_TIMEOUT_SECONDS } from "./init-args.ts";
import { workerUrl } from "./instance.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import { CancelledError, type WizardUi } from "./ui.ts";

export const MCP_TOKEN_ACTIONS = ["rotate"] as const;
export type McpTokenAction = (typeof MCP_TOKEN_ACTIONS)[number];

/** The MCP Worker secret that holds the accepted Bearer tokens (comma-separated). */
export const MCP_TOKENS_BINDING = "MCP_AUTH_TOKENS";

export interface McpTokenOptions {
  readonly action: McpTokenAction;
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly json: boolean;
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly nonInteractive: boolean;
  readonly ui?: WizardUi;
  readonly authSource?: AuthSourceKind;
  /** Seconds to wait for the new token to be accepted (tests shorten it). */
  readonly verifyTimeoutSeconds?: number;
}

/** A Worker's public base URL: its Custom Domain first, else workers.dev when on, else null. */
export async function publicWorkerUrl(api: CloudflareApi, worker: string): Promise<string | null> {
  const [subdomain, domains, workersDev] = await Promise.all([
    api.workersSubdomain(),
    api.listWorkerDomains().catch(() => []),
    api.workerSubdomainEnabled(worker).catch(() => null),
  ]);
  const custom = domains.find((d) => d.service === worker);
  if (custom) return `https://${custom.hostname}`;
  return workersDev === false ? null : workerUrl(subdomain, worker);
}

/** Refuses a Worker whose `HAPSU_INSTANCE` marker is missing or names another instance. */
export function assertWorkerMarker(
  worker: string,
  bindings: readonly WorkerBinding[],
  instance: string,
  what: string,
): void {
  const problem = workerMarkerProblem(
    worker,
    { marker: extractWorkerMarker(bindings), markerReadable: true },
    instance,
  );
  if (problem) {
    throw new Error(
      `Refusing to ${what} ${worker}: ${problem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never ${what === "read" ? "read" : "modified"}.`,
    );
  }
}

export interface McpWorkerInfo {
  /** `https://…/mcp`, or null when the Worker has no public URL. */
  readonly mcpUrl: string | null;
  /** True when Cloudflare Access guards the MCP URL (ACCESS_AUD set, not on workers.dev). */
  readonly accessProtected: boolean;
}

/** Reads the MCP Worker: it must exist and carry this instance's marker. */
export async function loadMcpWorker(
  api: CloudflareApi,
  names: InstanceNames,
  what: string,
): Promise<McpWorkerInfo> {
  const worker = names.worker.mcp;
  const workers = await api.listWorkers();
  if (!workers.includes(worker)) {
    throw new Error(
      `Worker ${worker} does not exist. Check the account and instance name with hapsu status --name ${names.instance}.`,
    );
  }
  const [bindings, base] = await Promise.all([
    api.workerSettingsBindings(worker),
    publicWorkerUrl(api, worker),
  ]);
  assertWorkerMarker(worker, bindings, names.instance, what);
  const accessAud = bindings.some(
    (b) => b.type === "plain_text" && b.name === "ACCESS_AUD" && typeof b.text === "string",
  );
  // Access guards a Custom Domain hostname only; on workers.dev the Bearer token still answers.
  const accessProtected = accessAud && base !== null && !base.endsWith(".workers.dev");
  return { mcpUrl: base ? `${base}/mcp` : null, accessProtected };
}

/** One authenticated `tools/list`: the number of tools on 200, else the HTTP status. */
async function toolsList(
  io: Io,
  mcpUrl: string,
  token: string,
): Promise<{ ok: true; value: number } | { ok: false; why: string }> {
  // poll() retries; a redirect (to a sign-in page, say) is never followed.
  const response = await io.fetch(mcpUrl, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const text = await response.text().catch(() => "");
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5))
        .join("");
  let tools: unknown;
  try {
    tools = (JSON.parse(json) as { result?: { tools?: unknown } }).result?.tools;
  } catch {
    tools = undefined;
  }
  return response.status === 200 && Array.isArray(tools) && tools.length > 0
    ? { ok: true, value: tools.length }
    : { ok: false, why: `tools/list with the new token: HTTP ${response.status}` };
}

async function runRotate(
  o: McpTokenOptions,
  rawIo: Io,
  io: Io,
  redactor: Redactor,
  ui: WizardUi | undefined,
): Promise<number> {
  const worker = o.names.worker.mcp;
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, {
    sleep: rawIo.sleep,
    now: () => rawIo.now().getTime(),
  });
  const mcp = await loadMcpWorker(api, o.names, "change the MCP token on");
  const report = (f: {
    ok: boolean;
    token: string | null;
    verified: boolean;
    replaced: boolean;
  }) => ({
    ok: f.ok,
    instance: o.names.instance,
    mcp_token: f.token,
    mcp_url: mcp.mcpUrl,
    verified: f.verified,
    replaced: f.replaced,
  });

  if (o.dryRun) {
    // Never print a token that is not written: it would look valid and is not.
    if (o.json)
      rawIo.stdout(
        `${JSON.stringify(report({ ok: true, token: null, verified: false, replaced: false }), null, 2)}\n`,
      );
    else
      rawIo.stdout(
        `Dry run (not written). Would replace ${MCP_TOKENS_BINDING} on ${worker} with one new token; every current MCP token would stop working.\n`,
      );
    return EXIT_OK;
  }

  const warning =
    "Every MCP client using the current token gets 401 until you give it the new one.";
  if (ui) {
    ui.intro("hapsu mcp-token rotate");
    ui.warn(warning);
    const confirmed = await ui.confirm({
      message: `Replace ${MCP_TOKENS_BINDING} on ${worker}?`,
      initialValue: false,
    });
    if (!confirmed) {
      rawIo.stderr("Cancelled. Nothing was changed.\n");
      return EXIT_FAILED;
    }
  } else if (!o.yes) {
    throw new Error(`${warning} Re-run with --yes to replace ${MCP_TOKENS_BINDING} on ${worker}.`);
  }

  const token = generateCredentials(deps(rawIo).randomBytes).mcpToken;
  redactor.add("mcp-token", token);
  io.stderr(`Replacing ${MCP_TOKENS_BINDING} on ${worker} with one new token...\n`);
  await api.putWorkerSecret(worker, MCP_TOKENS_BINDING, token);

  let verified = false;
  let verifyError: string | undefined;
  let note: string | undefined;
  if (mcp.mcpUrl === null) {
    note = `${worker} has no public URL (workers.dev off and no Custom Domain), so the new token was not checked.`;
  } else if (mcp.accessProtected) {
    note = `${worker} is behind Cloudflare Access, so the new token was not checked with tools/list (Access answers before the Worker).`;
  } else {
    const url = mcp.mcpUrl;
    io.stderr(`Checking the new token with tools/list on ${url}...\n`);
    try {
      const tools = await poll(
        rawIo,
        o.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS,
        () => toolsList(rawIo, url, token),
      );
      verified = true;
      io.stderr(`tools/list with the new token returned ${tools} tools.\n`);
    } catch (err) {
      verifyError = redactor.scrub(err instanceof Error ? err.message : String(err));
    }
  }

  // The token is already live and the old ones are gone: print it whatever the check said.
  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify(report({ ok: verifyError === undefined, token, verified, replaced: true }), null, 2)}\n`,
    );
  } else {
    const client = mcp.mcpUrl ?? "<MCP URL>";
    rawIo.stdout(
      `New MCP token for ${o.names.instance}:\n` +
        `  MCP token   ${token}\n` +
        "              (shown once: Hapsu stores no copy; keep it in a secret manager)\n" +
        `  MCP URL     ${mcp.mcpUrl ?? "(none: the MCP Worker has no public URL)"}\n` +
        "Every previous MCP token stopped working. Update your MCP clients:\n" +
        `  claude mcp add --transport http hapsu ${client} --header "Authorization: Bearer ${token}"\n`,
    );
  }
  if (note) io.stderr(`Note: ${note}\n`);
  if (verifyError !== undefined) {
    io.stderr(
      `hapsu mcp-token rotate: ${MCP_TOKENS_BINDING} was replaced, but the new token was not accepted yet (${verifyError}). New isolates can take a minute; check again with your MCP client, or run the command again.\n`,
    );
    return EXIT_FAILED;
  }
  return EXIT_OK;
}

export async function runMcpToken(o: McpTokenOptions, rawIo: Io): Promise<number> {
  const redactor = new Redactor({
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const io = redactor.wrap(rawIo);
  const ui =
    !o.json && !o.nonInteractive
      ? (o.ui ?? deps(rawIo).ui(io, { scrub: (s) => redactor.scrub(s) }))
      : undefined;
  try {
    switch (o.action) {
      case "rotate":
        return await runRotate(o, rawIo, io, redactor, ui);
    }
  } catch (err) {
    if (err instanceof CancelledError) {
      io.stderr("Cancelled. Nothing was changed.\n");
      return EXIT_FAILED;
    }
    if (err instanceof UsageError) throw err;
    const message = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (o.json) {
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: o.names.instance, error: message })}\n`,
      );
    }
    io.stderr(`hapsu mcp-token ${o.action} failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
