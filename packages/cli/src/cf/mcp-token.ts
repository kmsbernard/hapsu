/**
 * `hapsu mcp-token rotate` (issue #328): replaces the MCP Worker's `MCP_AUTH_TOKENS` secret with
 * one new token and prints it once.
 *
 * A Worker secret cannot be read back, so the CLI cannot keep the current tokens and add one:
 * the only change that needs nothing from the operator is a full replacement. Every client that
 * uses an old token gets 401 at once (immediate cutover); the zero-downtime path stays the
 * Wrangler runbook in docs/guides/operations.md §3.2. The same command covers a lost token.
 *
 * The token is generated here, so a write whose answer is lost is settled by asking the Worker
 * with it. Running the command again is always safe: it issues yet another token. The token
 * goes only to stdout, once; it is redacted from progress, prompts and errors, and never
 * written to a file.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import { ApiError, CloudflareApi } from "./api.ts";
import { deps, type Tokens } from "./context.ts";
import { poll } from "./deploy.ts";
import { generateCredentials, rpc } from "./init.ts";
import { DEFAULT_VERIFY_TIMEOUT_SECONDS } from "./init-args.ts";
import { isMcpAccessProtected, mcpAccessAudOf, workerUrl } from "./instance.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import { CancelledError, type WizardUi } from "./ui.ts";

export const MCP_TOKEN_ACTIONS = ["rotate"] as const;
export type McpTokenAction = (typeof MCP_TOKEN_ACTIONS)[number];

const BINDING = "MCP_AUTH_TOKENS";

export interface McpTokenOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly json: boolean;
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly nonInteractive: boolean;
}

export interface McpWorkerInfo {
  /** `https://…/mcp`, or null when the Worker has no public URL. */
  readonly mcpUrl: string | null;
  /** True when Cloudflare Access guards the MCP URL (an Access app or ACCESS_AUD, not workers.dev). */
  readonly accessProtected: boolean;
}

/** Reads the MCP Worker: it must exist and carry this instance's marker. */
export async function loadMcpWorker(
  api: CloudflareApi,
  names: InstanceNames,
  what: string,
): Promise<McpWorkerInfo> {
  const worker = names.worker.mcp;
  const [workers, subdomain, domains, workersDev, apps] = await Promise.all([
    api.listWorkers(),
    api.workersSubdomain(),
    api.listWorkerDomains().catch(() => []),
    api.workerSubdomainEnabled(worker).catch(() => null),
    // Without Access permission there are no apps to see; ACCESS_AUD still counts.
    api.listAccessApps().catch(() => []),
  ]);
  if (!workers.includes(worker)) {
    throw new Error(
      `Worker ${worker} does not exist. Check the account and instance name with hapsu status --name ${names.instance}.`,
    );
  }
  const bindings = await api.workerSettingsBindings(worker);
  const problem = workerMarkerProblem(
    worker,
    { marker: extractWorkerMarker(bindings), markerReadable: true },
    names.instance,
  );
  if (problem) {
    throw new Error(
      `Refusing to ${what} ${worker}: ${problem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never ${what === "read" ? "read" : "modified"}.`,
    );
  }
  const custom = domains.find((d) => d.service === worker);
  const base = custom
    ? `https://${custom.hostname}`
    : workersDev === false
      ? null
      : workerUrl(subdomain, worker);
  const access = {
    mcpAccessAud: mcpAccessAudOf(bindings),
    accessApps: apps.filter((a) => a.name === worker),
  };
  // As init: Access guards a Custom Domain only; on workers.dev the Bearer token still answers.
  const accessProtected = Boolean(custom) && isMcpAccessProtected(access);
  return { mcpUrl: base ? `${base}/mcp` : null, accessProtected };
}

/** Polls an authenticated `tools/list` with `token` until it lists tools; throws on timeout. */
function checkToken(io: Io, mcpUrl: string, token: string): Promise<number> {
  return poll(io, DEFAULT_VERIFY_TIMEOUT_SECONDS, async () => {
    // A redirect (to a sign-in page, say) is never followed: only the Worker itself counts.
    const r = await rpc(
      io,
      mcpUrl,
      token,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { signal: AbortSignal.timeout(10_000), redirect: "manual" },
    );
    const tools: unknown = r.rpc?.result?.tools;
    const n = Array.isArray(tools) ? tools.length : 0;
    return r.status === 200 && n > 0
      ? { ok: true, value: n }
      : { ok: false, why: `tools/list with the new token: HTTP ${r.status}` };
  });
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
      ? deps(rawIo).ui(io, { scrub: (s) => redactor.scrub(s) })
      : undefined;
  const fail = (message: string): number => {
    const scrubbed = redactor.scrub(message);
    if (o.json)
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: o.names.instance, error: scrubbed })}\n`,
      );
    io.stderr(`hapsu mcp-token rotate failed: ${scrubbed}\n`);
    return EXIT_FAILED;
  };
  const worker = o.names.worker.mcp;
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, {
    sleep: rawIo.sleep,
    now: () => rawIo.now().getTime(),
  });
  let mcp: McpWorkerInfo;
  try {
    mcp = await loadMcpWorker(api, o.names, "change the MCP token on");
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  const result = (token: string | null, verified: boolean, replaced: boolean, ok = true) =>
    `${JSON.stringify({ ok, instance: o.names.instance, mcp_token: token, mcp_url: mcp.mcpUrl, verified, replaced }, null, 2)}\n`;

  if (o.dryRun) {
    // Never print a token that is not written: it would look valid and is not.
    rawIo.stdout(
      o.json
        ? result(null, false, false)
        : `Dry run (not written). Would replace ${BINDING} on ${worker} with one new token; every current MCP token would stop working.\n`,
    );
    return EXIT_OK;
  }

  const warning =
    "Every MCP client using the current token gets 401 until you give it the new one.";
  if (ui) {
    ui.intro("hapsu mcp-token rotate");
    ui.warn(warning);
    let confirmed: boolean;
    try {
      confirmed = await ui.confirm({
        message: `Replace ${BINDING} on ${worker}?`,
        initialValue: false,
      });
    } catch (err) {
      if (!(err instanceof CancelledError)) throw err;
      confirmed = false;
    }
    if (!confirmed) {
      rawIo.stderr("Cancelled. Nothing was changed.\n");
      return EXIT_FAILED;
    }
  } else if (!o.yes) {
    return fail(`${warning} Re-run with --yes to replace ${BINDING} on ${worker}.`);
  }

  const token = generateCredentials(deps(rawIo).randomBytes).mcpToken;
  redactor.add("mcp-token", token);
  const canCheck = mcp.mcpUrl !== null && !mcp.accessProtected;
  const credential =
    `New MCP token for ${o.names.instance}:\n  MCP token   ${token}\n` +
    "              (shown once: Hapsu stores no copy; keep it in a secret manager)\n" +
    `  MCP URL     ${mcp.mcpUrl ?? "(none: the MCP Worker has no public URL)"}\n` +
    "Every previous MCP token stopped working. Update your MCP clients" +
    (canCheck
      ? `, e.g.:\n  claude mcp add --transport http hapsu ${mcp.mcpUrl} --header "Authorization: Bearer <MCP_TOKEN>"\n`
      : ".\n");
  const unknown = (why: string) =>
    fail(
      `the write of ${BINDING} on ${worker} was not confirmed (${why}), and the new token ${canCheck ? "was not accepted" : "cannot be checked"}, so whether it is live is unknown. Running hapsu mcp-token rotate again is safe: it issues another new token.`,
    );

  io.stderr(`Replacing ${BINDING} on ${worker} with one new token...\n`);
  let ambiguous: string | undefined;
  try {
    if (!(await api.putWorkerSecret(worker, BINDING, token)))
      ambiguous = "HTTP 2xx without success: true";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A 4xx is a definite refusal: nothing was written, and the token is never shown.
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) return fail(message);
    ambiguous = message;
  }
  if (ambiguous !== undefined && !canCheck) return unknown(ambiguous);
  // Acknowledged: print the token now, so an interrupt during the check cannot lose it.
  if (ambiguous === undefined && !o.json) rawIo.stdout(credential);

  if (!canCheck) {
    io.stderr(
      `Note: ${worker} ${mcp.mcpUrl === null ? "has no public URL (workers.dev off and no Custom Domain)" : "is behind Cloudflare Access (Access answers before the Worker)"}, so the new token was not checked with tools/list.\n`,
    );
    if (o.json) rawIo.stdout(result(token, false, true));
    return EXIT_OK;
  }
  io.stderr(`Checking the new token with tools/list on ${mcp.mcpUrl}...\n`);
  try {
    const tools = await checkToken(rawIo, mcp.mcpUrl as string, token);
    io.stderr(`tools/list with the new token returned ${tools} tools.\n`);
  } catch (err) {
    const why = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (ambiguous !== undefined) return unknown(ambiguous);
    // Written but not accepted yet: the token is printed already (text) or here (JSON).
    if (o.json) rawIo.stdout(result(token, false, true, false));
    io.stderr(
      `hapsu mcp-token rotate: ${BINDING} was replaced, but the new token was not accepted yet (${why}). New isolates can take a minute; check again with your MCP client, or run the command again.\n`,
    );
    return EXIT_FAILED;
  }
  if (o.json) rawIo.stdout(result(token, true, true));
  else if (ambiguous !== undefined) rawIo.stdout(credential);
  return EXIT_OK;
}
