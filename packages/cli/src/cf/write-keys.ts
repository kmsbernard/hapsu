/**
 * The ingest Worker's write-key map (issue #320): `INGEST_WRITE_KEYS`, a JSON object
 * `{"<write key>": "<project id>"}` held as a plain-text Worker variable so the CLI can read
 * it back. Instances made before 0.1.0-rc.6 hold the same JSON in a Worker secret of the same
 * name until `hapsu keys migrate`; the Worker reads `env.INGEST_WRITE_KEYS` either way.
 *
 * A variable survives `wrangler deploy` only with `--keep-vars`, so every redeploy of an
 * existing ingest Worker passes it (deploy.ts refuses otherwise), and every change to the map
 * goes through one settings PATCH that keeps every other binding and declares the Worker's
 * Durable Object exports (Cloudflare refuses the PATCH without them, live 2026-12-16).
 */

import { createHash } from "node:crypto";
import type { CloudflareApi, DurableObjectNamespaceInfo, WorkerBinding } from "./api.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import type { DeploySource } from "./source.ts";

export const WRITE_KEYS_BINDING = "INGEST_WRITE_KEYS";

/** Cloudflare's limit for one Worker variable (Workers limits: 5 KB). */
export const MAX_WRITE_KEYS_BYTES = 5 * 1024;

export type WriteKeyMap = Readonly<Record<string, string>>;

/** Where the map lives on the ingest Worker. */
export type WriteKeysState =
  | { readonly kind: "absent" }
  /** Legacy (before 0.1.0-rc.6): set, but its value cannot be read back. */
  | { readonly kind: "secret" }
  | { readonly kind: "variable"; readonly text: string }
  /** The Worker exists but its settings could not be read. */
  | { readonly kind: "unreadable" };

/** Reads the map's location from the Worker's settings bindings (null: settings unreadable). */
export function writeKeysState(
  bindings: readonly WorkerBinding[] | null,
  secretNames: readonly string[],
): WriteKeysState {
  if (secretNames.includes(WRITE_KEYS_BINDING)) return { kind: "secret" };
  if (bindings === null) return { kind: "unreadable" };
  const found = bindings.find((b) => b.name === WRITE_KEYS_BINDING);
  if (found === undefined) return { kind: "absent" };
  if (found.type === "secret_text") return { kind: "secret" };
  if (found.type === "plain_text" && typeof found.text === "string")
    return { kind: "variable", text: found.text };
  // Present but not readable (no text, another type): never "absent", so nothing replaces it.
  return { kind: "unreadable" };
}

/** True when the Worker holds a map (or may: unreadable counts, so nothing overwrites it). */
export function hasWriteKeys(state: WriteKeysState): boolean {
  return state.kind !== "absent";
}

/**
 * Why the Worker cannot serve with this map: "missing", or "invalid: <reason>" for a variable
 * that does not parse. Null when it can (a legacy secret, or settings not readable, count as
 * set: neither can be checked, and neither is ever replaced automatically).
 */
export function writeKeysProblem(state: WriteKeysState): string | null {
  if (state.kind === "absent") return "missing";
  if (state.kind !== "variable") return null;
  try {
    parseWriteKeyMap(state.text);
    return null;
  } catch (err) {
    return `invalid: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Parses and validates a map the way the Worker does (apps/ingest/src/shell/keys.ts): a JSON
 * object of non-empty keys to non-empty project IDs, at least one entry. Errors name the
 * position of a bad entry, never a key.
 */
export function parseWriteKeyMap(raw: string, what = WRITE_KEYS_BINDING): WriteKeyMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${what} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${what} must be a JSON object {"<write key>": "<project id>"}`);
  // Own entries only, copied with Object.fromEntries: an assignment would turn a key named
  // `__proto__` into a prototype change and lose it.
  const entries: [string, string][] = [];
  for (const [key, project] of Object.entries(parsed)) {
    if (key.trim() === "" || typeof project !== "string" || project.trim() === "")
      throw new Error(`${what} entry ${entries.length + 1} needs a non-empty key and project ID`);
    entries.push([key, project]);
  }
  if (entries.length === 0) throw new Error(`${what} has no keys`);
  return Object.fromEntries(entries);
}

/** The variable's text for a map: compact JSON, refused past Cloudflare's 5 KB limit. */
export function serializeWriteKeyMap(map: WriteKeyMap): string {
  const text = JSON.stringify(map);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_WRITE_KEYS_BYTES)
    throw new Error(
      `the write-key map would be ${bytes} bytes; a Worker variable holds at most ${MAX_WRITE_KEYS_BYTES} (about 50 keys)`,
    );
  return text;
}

/**
 * A key's `key_id`: 32 hex characters of its SHA-256, which the ingest Worker logs and names
 * the key's quota object with (apps/ingest/src/shell/keys.ts). Not secret.
 */
export function writeKeyId(writeKey: string): string {
  return createHash("sha256").update(writeKey).digest("hex").slice(0, 32);
}

/** A key shortened for display: its first 7 characters (`hk_1a2b…`). */
export function maskWriteKey(writeKey: string): string {
  return writeKey.length <= 8 ? "…" : `${writeKey.slice(0, 7)}…`;
}

/** Number of keys per project, sorted by project. */
export function keysPerProject(map: WriteKeyMap): [string, number][] {
  const counts = new Map<string, number>();
  for (const project of Object.values(map)) counts.set(project, (counts.get(project) ?? 0) + 1);
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export type DurableObjectExports = Readonly<
  Record<string, { readonly type: "durable-object"; readonly storage: string }>
>;

/**
 * The Durable Object `exports` a settings PATCH of the ingest Worker must declare: those of the
 * deployed config (apps/ingest/wrangler.jsonc), checked against the namespaces the Worker
 * actually has. A mismatch (the Worker runs another release) is refused, never guessed.
 */
export function ingestDurableObjectExports(
  source: DeploySource,
  names: InstanceNames,
  namespaces: readonly DurableObjectNamespaceInfo[],
): DurableObjectExports {
  const declared = (source.baseConfig("ingest").exports ?? {}) as Record<
    string,
    { type?: unknown; storage?: unknown }
  >;
  const out: Record<string, { type: "durable-object"; storage: string }> = {};
  for (const [cls, e] of Object.entries(declared)) {
    if (e?.type !== "durable-object") continue;
    if (typeof e.storage !== "string")
      throw new Error(`apps/ingest/wrangler.jsonc: exports.${cls} has no storage`);
    out[cls] = { type: "durable-object", storage: e.storage };
  }
  const live = namespaces
    .filter((n) => n.script === names.worker.ingest && n.className)
    .map((n) => n.className as string)
    .sort();
  const wanted = Object.keys(out).sort();
  if (live.join() !== wanted.join()) {
    throw new Error(
      `${names.worker.ingest} has Durable Object classes [${live.join(", ")}], but this CLI's ingest config declares [${wanted.join(", ")}]. Run hapsu upgrade --name ${names.instance} first, then try again.`,
    );
  }
  return out;
}

export interface WriteMapOptions {
  readonly api: CloudflareApi;
  readonly names: InstanceNames;
  readonly exports: DurableObjectExports;
  /** The state the new map was computed from; the write is refused if the Worker changed since. */
  readonly expected: WriteKeysState;
  /** Every binding name of the command's first read: all must still be there before the write. */
  readonly priorNames: readonly string[];
  readonly next: WriteKeyMap;
}

/**
 * Writes the map as the plain-text variable in one settings PATCH (every other binding kept,
 * a legacy secret of the same name replaced), then reads it back: the variable must hold
 * exactly `next` and no secret of that name may remain. Throws without echoing any key.
 *
 * The PATCH is built from the same GET whose map was compared with `expected`, and is never
 * resent: after a failed or ambiguous PATCH the map is read again, and the command succeeds
 * only if it already holds `next`. The PATCH itself is not conditional: two commands whose fresh
 * reads both pass before either PATCH lands can overwrite one another (operations guide).
 */
export async function writeWriteKeyMap(o: WriteMapOptions): Promise<void> {
  const worker = o.names.worker.ingest;
  const text = serializeWriteKeyMap(o.next);
  await writeIngestVars({
    api: o.api,
    names: o.names,
    exports: o.exports,
    priorNames: o.priorNames,
    vars: { [WRITE_KEYS_BINDING]: text },
    stale: (bindings, secrets) =>
      sameState(writeKeysState(bindings, secrets), o.expected)
        ? null
        : `${WRITE_KEYS_BINDING} on ${worker} changed while this command ran (another hapsu keys run?). Nothing was written; run the command again.`,
    holds: (bindings, secrets) => {
      const state = writeKeysState(bindings, secrets);
      return state.kind === "variable" && state.text === text;
    },
    text: {
      what: WRITE_KEYS_BINDING,
      value: "the new map",
      written: "the map that was just written",
      check: `hapsu keys list --name ${o.names.instance}`,
      unchanged: "the write keys need no change",
      detail: (bindings, secrets) => ` (read back: ${writeKeysState(bindings, secrets).kind})`,
    },
  });
}

export interface IngestVarsWrite {
  readonly api: CloudflareApi;
  readonly names: InstanceNames;
  readonly exports: DurableObjectExports;
  /** Every binding name of the command's first read: all must still be there before the write. */
  readonly priorNames: readonly string[];
  /** The plain-text variables to set; every other binding is inherited. */
  readonly vars: Readonly<Record<string, string>>;
  /** Null while the fresh read still holds what the command computed from, else the error. */
  readonly stale: (bindings: readonly WorkerBinding[], secrets: readonly string[]) => string | null;
  /** True when a read-back holds every value written. */
  readonly holds: (bindings: readonly WorkerBinding[], secrets: readonly string[]) => boolean;
  /**
   * The command's own wording for the failure messages: "<what> holds <value>", "<what> on
   * <worker> does not hold <written><detail>. Check it with <check>." (plural: hold, them).
   */
  readonly text: {
    readonly what: string;
    readonly plural?: boolean;
    readonly value: string;
    readonly written: string;
    readonly check: string;
    /** What the operator need not redo when only a secret was lost. */
    readonly unchanged: string;
    readonly detail?: (bindings: readonly WorkerBinding[], secrets: readonly string[]) => string;
  };
}

/**
 * The guarded settings write of the ingest Worker (#320), shared by `hapsu keys` and `hapsu
 * quota set` (#332): a fresh read whose marker must be this instance's, no partial binding list,
 * the command's own staleness check, one PATCH that inherits every other binding and declares
 * the Durable Object exports, never resent, then a read-back (and, after a failed PATCH, a
 * check that no secret was lost).
 */
export async function writeIngestVars(o: IngestVarsWrite): Promise<void> {
  const worker = o.names.worker.ingest;
  const written = (n: string) => Object.hasOwn(o.vars, n);
  const [bindings, secrets] = await Promise.all([
    o.api.workerSettingsBindings(worker),
    o.api.workerSecretNames(worker),
  ]);
  // A partial settings answer would make the PATCH drop every binding it does not name.
  const marker = extractWorkerMarker(bindings);
  if (bindings.length === 0 || marker !== o.names.instance) {
    throw new Error(
      `the settings of ${worker} came back ${bindings.length === 0 ? "without bindings" : `without the ${WORKER_MARKER_VAR}="${o.names.instance}" marker`}; nothing was written. Run the command again.`,
    );
  }
  // A partial list would make the PATCH drop what it leaves out: every name of the first read,
  // and every secret the secrets endpoint lists, must be in the list the PATCH is built from.
  const have = new Set(bindings.map((b) => b.name));
  const lacking = [...o.priorNames, ...secrets].filter((n) => !written(n) && !have.has(n));
  if (lacking.length > 0) {
    throw new Error(
      `the settings of ${worker} came back without ${[...new Set(lacking)].join(", ")}; nothing was written. Run the command again.`,
    );
  }
  const priorSecrets = secrets.filter((n) => !written(n));
  const stale = o.stale(bindings, secrets);
  if (stale !== null) throw new Error(stale);
  const t = o.text;
  const [holds, doesNot, it] = t.plural ? ["hold", "do not", "them"] : ["holds", "does not", "it"];
  const readBack = async () => {
    const [after, afterSecrets] = await Promise.all([
      o.api.workerSettingsBindings(worker),
      o.api.workerSecretNames(worker),
    ]);
    return {
      // The marker must survive too: a read-back without it is not this instance's Worker.
      held: extractWorkerMarker(after) === o.names.instance && o.holds(after, afterSecrets),
      after,
      afterSecrets,
      lostSecrets: priorSecrets.filter((n) => !afterSecrets.includes(n)),
    };
  };
  try {
    // One attempt only: no resend after a 5xx, a 429 or a connection failure.
    await o.api.setWorkerPlainVars(worker, o.vars, {
      exports: o.exports,
      bindings,
      idempotent: false,
      maxAttempts: 1,
    });
  } catch (err) {
    const now = await readBack().catch(() => null);
    if (now?.held && now.lostSecrets.length === 0) return;
    const reason = err instanceof Error ? err.message : String(err);
    if (now?.held) {
      throw new Error(
        `the settings write to ${worker} failed (${reason}). ${t.what} ${holds} ${t.value}, but ${worker} no longer has the secret${now.lostSecrets.length === 1 ? "" : "s"} ${now.lostSecrets.join(", ")}. Set ${now.lostSecrets.length === 1 ? "it" : "each"} again from your secret manager with npx wrangler secret put <NAME> --name ${worker}; ${t.unchanged}.`,
      );
    }
    throw new Error(
      `the settings write to ${worker} failed (${reason}), and ${t.what} ${now ? `${doesNot} hold ${t.value}` : "could not be read back"}. Check ${it} with ${t.check}, then run the command again.`,
    );
  }
  const now = await readBack();
  if (!now.held)
    throw new Error(
      `${t.what} on ${worker} ${doesNot} hold ${t.written}${t.detail?.(now.after, now.afterSecrets) ?? ""}. Check ${it} with ${t.check}.`,
    );
}

export function sameState(a: WriteKeysState, b: WriteKeysState): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind !== "variable" || a.text === (b as { text: string }).text;
}
