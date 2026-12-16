import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Io } from "../io.ts";
import type { Snapshot } from "./instance.ts";
import { type App, type InstanceNames, TABLES, type Table } from "./naming.ts";
import type { DeploySource } from "./source.ts";
import { runWranglerWithRetry, tail, type WranglerRunner } from "./wrangler.ts";
import { parseWriteKeyMap, WRITE_KEYS_BINDING } from "./write-keys.ts";

export function existingStreamIds(snapshot: Snapshot, names: InstanceNames): Record<Table, string> {
  const streamIds = {} as Record<Table, string>;
  for (const t of TABLES) {
    const id = snapshot.streams[t]?.id;
    if (!id) throw new Error(`stream ${names.stream[t]} does not exist`);
    streamIds[t] = id;
  }
  return streamIds;
}

export interface DeployFailureMeta {
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly attempts?: number;
  readonly fullOutput: string;
}

export class DeployWorkerError extends Error {
  override name = "DeployWorkerError";
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly attempts?: number;
  readonly fullOutput: string;

  constructor(message: string, meta: DeployFailureMeta) {
    super(message);
    if (meta.exitCode !== undefined) this.exitCode = meta.exitCode;
    if (meta.timedOut !== undefined) this.timedOut = meta.timedOut;
    if (meta.attempts !== undefined) this.attempts = meta.attempts;
    this.fullOutput = meta.fullOutput;
  }
}

/**
 * The ingest Worker's write keys are a plain-text variable, and `wrangler deploy` without
 * `--keep-vars` deletes every remote variable the config does not name: all SDK traffic then
 * gets 503 config_error within seconds (live 2026-12-16, issue #320). So an ingest deploy
 * either keeps the remote vars or carries the map itself (a brand-new Worker).
 */
export function assertIngestKeysKept(app: App, config: Record<string, unknown>, keepVars: boolean) {
  if (app !== "ingest") return;
  const vars = (config.vars ?? {}) as Record<string, unknown>;
  const map = vars[WRITE_KEYS_BINDING];
  if (map !== undefined) {
    // A map in the config replaces the remote one even with --keep-vars: it must be servable.
    if (typeof map !== "string")
      throw new Error(
        `internal: refusing to deploy ${String(config.name)}: ${WRITE_KEYS_BINDING} is not a string`,
      );
    try {
      parseWriteKeyMap(map);
    } catch (err) {
      throw new Error(
        `internal: refusing to deploy ${String(config.name)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  if (!keepVars) {
    throw new Error(
      `internal: refusing to deploy ${String(config.name)} without --keep-vars: it would delete ${WRITE_KEYS_BINDING} (every write key)`,
    );
  }
}

export async function deployWorker(
  wrangler: WranglerRunner,
  source: DeploySource,
  app: App,
  config: Record<string, unknown>,
  io: Io,
  secrets?: Record<string, string>,
  /** `keepVars` (default: when no secrets are given) keeps remote vars the config does not name. */
  options: { readonly keepVars?: boolean } = {},
): Promise<void> {
  const keepVars = options.keepVars ?? !secrets;
  assertIngestKeysKept(app, config, keepVars);
  source.prepareApp?.(app);
  const dir = mkdtempSync(join(tmpdir(), "hapsu-deploy-"));
  // `init` ends with process.exit() on Ctrl+C, SIGTERM and SIGHUP, which skips `finally`. The
  // secrets file must not outlive the process, so remove it on exit too (exit handlers are sync).
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  process.once("exit", cleanup);
  try {
    const configPath = join(dir, `${app}.wrangler.json`);
    const secretsPath = join(dir, `${app}.secrets.json`);
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    if (secrets) writeFileSync(secretsPath, JSON.stringify(secrets), { mode: 0o600 });
    const res = await runWranglerWithRetry(
      wrangler,
      [
        "deploy",
        "-c",
        configPath,
        ...(secrets ? ["--secrets-file", secretsPath] : []),
        ...(keepVars ? ["--keep-vars"] : []),
        ...(app === "jobs" ? ["--containers-rollout", "immediate"] : []),
      ],
      { cwd: source.appDir(app), timeoutMs: 900_000, sleep: io.sleep },
    );
    if (res.code !== 0) {
      const attempts = res.attempts > 1 ? ` (after ${res.attempts} attempts)` : "";
      throw new DeployWorkerError(
        `wrangler deploy exited ${res.code}${attempts}:\n${tail(res.output, 20)}`,
        {
          exitCode: res.code,
          ...(res.timedOut ? { timedOut: true } : {}),
          attempts: res.attempts,
          fullOutput: res.output,
        },
      );
    }
  } finally {
    process.removeListener("exit", cleanup);
    cleanup();
  }
}

export async function poll<T>(
  io: Io,
  timeoutSeconds: number,
  attempt: () => Promise<{ ok: true; value: T } | { ok: false; why: string }>,
): Promise<T> {
  const start = io.now().getTime();
  let why = "";
  for (let i = 0; ; i++) {
    const r = await attempt().catch((err: unknown) => ({
      ok: false as const,
      why: err instanceof Error ? err.message : String(err),
    }));
    if (r.ok) return r.value;
    why = r.why;
    if (io.now().getTime() - start >= timeoutSeconds * 1000 || i >= Math.max(3, timeoutSeconds / 3))
      break;
    await io.sleep(3000);
  }
  throw new Error(why);
}

interface AuthChallenge {
  /** Lowercase auth scheme. */
  readonly scheme: string;
  /** Parameter values by lowercase name, with quoting removed. */
  readonly params: ReadonlyMap<string, string>;
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
/** A comma-separated list in which every quote is closed. */
const HEADER_LIST = new RegExp(`^(?:[^"]|${QUOTED})*$`);
const LIST_ELEMENT = new RegExp(`(?:[^",]|${QUOTED})+`, "g");
/** `name=value`, with the auth scheme in front when it starts a new challenge. */
const AUTH_PARAM = new RegExp(`^(?:(${TOKEN}) +)?(${TOKEN})[ \\t]*=[ \\t]*(${TOKEN}|${QUOTED})$`);
/** A challenge without parameters: the scheme alone or with a token68 value. */
const BARE_CHALLENGE = new RegExp(`^(${TOKEN})(?: +([A-Za-z0-9._~+/-]+=*))?$`);

/**
 * Parses a `WWW-Authenticate` value (RFC 9110 section 11.6.1), which may list several
 * challenges. Returns null when any part is malformed or a challenge repeats a parameter.
 * A challenge has either a token68 value or parameters (section 11.3), so a parameter that
 * follows a token68 value is malformed too.
 */
function parseAuthChallenges(header: string): AuthChallenge[] | null {
  if (!HEADER_LIST.test(header)) return null;
  const challenges: AuthChallenge[] = [];
  /** Parameters of the current challenge, or null when it cannot take any. */
  let params: Map<string, string> | null = null;
  for (const raw of header.match(LIST_ELEMENT) ?? []) {
    const element = raw.trim();
    if (!element) continue;
    const param = AUTH_PARAM.exec(element);
    const bare = param ? null : BARE_CHALLENGE.exec(element);
    const scheme = (param ?? bare)?.[1];
    if (scheme) {
      const own = new Map<string, string>();
      challenges.push({ scheme: scheme.toLowerCase(), params: own });
      params = bare?.[2] === undefined ? own : null;
    }
    if (!param) {
      if (!scheme) return null;
      continue;
    }
    const name = (param[2] as string).toLowerCase();
    const value = param[3] as string;
    if (!params || params.has(name)) return null;
    params.set(name, value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value);
  }
  return challenges;
}

/** Where Access serves its OAuth metadata, as seen live (2026-12-10, issue #72). */
const ACCESS_RESOURCE_METADATA_PATH = "/.well-known/cloudflare-access-protected-resource";
/** The MCP Worker's own realm (apps/mcp/src/auth/index.ts): the request got past the edge. */
const MCP_WORKER_REALM = "hapsu-mcp";

function isAccessResourceMetadata(value: string, expectedHost: string | undefined): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (expectedHost === undefined || url.host === expectedHost.toLowerCase()) &&
    (url.pathname === ACCESS_RESOURCE_METADATA_PATH ||
      url.pathname.startsWith(`${ACCESS_RESOURCE_METADATA_PATH}/`))
  );
}

/** True for the 401 Access sends to clients without credentials when Managed OAuth is on. */
function isManagedOAuthChallenge(header: string | null, expectedHost: string | undefined): boolean {
  const bearer = parseAuthChallenges(header ?? "")?.filter((c) => c.scheme === "bearer") ?? [];
  if (bearer.some((c) => c.params.get("realm") === MCP_WORKER_REALM)) return false;
  return bearer.some((c) =>
    isAccessResourceMetadata(c.params.get("resource_metadata") ?? "", expectedHost),
  );
}

/**
 * True when a response (fetched with `redirect: "manual"`) is a Cloudflare Access edge
 * challenge: HTTP 403 (service-auth denial), HTTP 302 redirecting to a Cloudflare Access
 * login URL (`.cloudflareaccess.com` host or `/cdn-cgi/access/` path), or, with Managed OAuth
 * on, HTTP 401 whose Bearer challenge names Access's own `resource_metadata` URL. When
 * `expectedAud` is given and the redirect URL carries a `kid` query param, it must match
 * `expectedAud`. When `expectedHost` (the probed host) is given, the `resource_metadata` URL
 * must be on it. Any other 401, such as the MCP Worker's own, is not an Access challenge.
 */
export function isAccessChallengeResponse(
  res: Response,
  expectedAud?: string,
  expectedHost?: string,
): boolean {
  if (res.status === 403) return true;
  if (res.status === 401) {
    return isManagedOAuthChallenge(res.headers.get("www-authenticate"), expectedHost);
  }
  if (res.status === 302) {
    const loc = res.headers.get("location") ?? "";
    if (!loc) return false;
    try {
      const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(loc) || loc.startsWith("//");
      const parsed = new URL(loc, "https://placeholder.invalid");
      const isCfAccess = isAbsolute
        ? parsed.hostname.endsWith(".cloudflareaccess.com")
        : parsed.pathname.startsWith("/cdn-cgi/access/");
      if (!isCfAccess) return false;
      const kid = parsed.searchParams.get("kid");
      if (expectedAud && kid && kid !== expectedAud) return false;
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function verifyHealth(
  io: Io,
  app: App,
  base: string,
  timeout: number,
  options: { readonly accessProtected?: boolean } = {},
): Promise<void> {
  await poll(io, timeout, async () => {
    const res = await io.fetch(`${base}/healthz`, {
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeout, 10)) * 1000),
      redirect: "manual",
    });
    await res.body?.cancel();
    if (res.status === 200) return { ok: true, value: null };
    if (options.accessProtected && isAccessChallengeResponse(res, undefined, new URL(base).host)) {
      return { ok: true, value: null };
    }
    return { ok: false, why: `${app} /healthz: HTTP ${res.status}` };
  });
}
