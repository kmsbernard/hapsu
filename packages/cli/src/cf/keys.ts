/**
 * `hapsu keys`: the ingest Worker's write keys (issue #320). The map is the plain-text Worker
 * variable `INGEST_WRITE_KEYS` (write-keys.ts); every change is one settings PATCH that keeps
 * every other binding, followed by a read-back, so no command can drop a key it was not told
 * to drop.
 *
 * `hapsu keys import` is the one-time move for instances made before 0.1.0-rc.6, whose map is
 * a Worker secret that cannot be read back: the operator pastes the map they kept (hidden
 * prompt or stdin, never a flag), each pasted key is checked against the live Worker with an
 * empty batch (stores nothing), and the operator confirms the count, because keys left out of
 * the paste stop working. On an instance that already has the variable, import only adds keys.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor, UsageError } from "../io.ts";
import { fetchWithRetry } from "../net.ts";
import { CloudflareApi } from "./api.ts";
import type { AuthSourceKind } from "./auth-resolver.ts";
import { deps, type Tokens } from "./context.ts";
import { workerUrl } from "./instance.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import type { DeploySource } from "./source.ts";
import { CancelledError, type WizardUi } from "./ui.ts";
import {
  type DurableObjectExports,
  ingestDurableObjectExports,
  maskWriteKey,
  parseWriteKeyMap,
  WRITE_KEYS_BINDING,
  type WriteKeyMap,
  type WriteKeysState,
  writeKeyId,
  writeKeysState,
  writeWriteKeyMap,
} from "./write-keys.ts";

export const KEYS_ACTIONS = ["import"] as const;
export type KeysAction = (typeof KEYS_ACTIONS)[number];

export interface KeysOptions {
  readonly action: KeysAction;
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly source: DeploySource;
  readonly json: boolean;
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly nonInteractive: boolean;
  readonly ui?: WizardUi;
  readonly authSource?: AuthSourceKind;
}

/** What one `hapsu keys` run reads before it changes anything. */
interface IngestKeys {
  readonly api: CloudflareApi;
  readonly state: WriteKeysState;
  /** The current map when it is a readable variable, else null. */
  readonly current: WriteKeyMap | null;
  readonly exports: DurableObjectExports;
  /** Every binding name of this first read (the write refuses a later list that lacks one). */
  readonly priorNames: readonly string[];
  /** The ingest Worker's public URL, or null when it has none. */
  readonly ingestUrl: string | null;
}

async function loadIngestKeys(o: KeysOptions, rawIo: Io): Promise<IngestKeys> {
  const retry = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const worker = o.names.worker.ingest;
  const [workers, subdomain, domains, namespaces] = await Promise.all([
    api.listWorkers(),
    api.workersSubdomain(),
    api.listWorkerDomains().catch(() => []),
    api.listDurableObjectNamespaces(),
  ]);
  if (!workers.includes(worker)) {
    throw new Error(
      `Worker ${worker} does not exist. Check the account and instance name with hapsu status --name ${o.names.instance}.`,
    );
  }
  const [bindings, secrets, workersDev] = await Promise.all([
    api.workerSettingsBindings(worker),
    api.workerSecretNames(worker),
    api.workerSubdomainEnabled(worker).catch(() => null),
  ]);
  const markerProblem = workerMarkerProblem(
    worker,
    { marker: extractWorkerMarker(bindings), markerReadable: true },
    o.names.instance,
  );
  if (markerProblem) {
    throw new Error(
      `Refusing to change write keys on ${worker}: ${markerProblem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
    );
  }
  const state = writeKeysState(bindings, secrets);
  let current: WriteKeyMap | null = null;
  if (state.kind === "variable") {
    try {
      current = parseWriteKeyMap(state.text);
    } catch (err) {
      throw new Error(
        `the ${WRITE_KEYS_BINDING} variable on ${worker} is not a valid map (${err instanceof Error ? err.message : String(err)}). Fix it in the Cloudflare dashboard first; nothing was changed.`,
      );
    }
  }
  const exports = ingestDurableObjectExports(o.source, o.names, namespaces);
  // Prefer an attached Custom Domain: production instances turn workers.dev off.
  const custom = domains.find((d) => d.service === worker);
  const ingestUrl = custom
    ? `https://${custom.hostname}`
    : workersDev === false
      ? null
      : workerUrl(subdomain, worker);
  return { api, state, current, exports, priorNames: bindings.map((b) => b.name), ingestUrl };
}

/**
 * Asks the live Worker whether it accepts a key: an empty Segment batch is authenticated and
 * stores nothing (apps/ingest/test/shell/worker.test.ts). The key goes in the body's
 * `writeKey`, which the Worker matches exactly (Basic auth would end it at a colon). True on
 * 200, false on 401.
 */
async function liveAccepts(rawIo: Io, ingestUrl: string, key: string): Promise<boolean> {
  const { response } = await fetchWithRetry(
    (signal) =>
      rawIo.fetch(`${ingestUrl}/v1/batch`, {
        method: "POST",
        signal,
        // A redirect (to a sign-in page, say) is never followed: only the Worker itself counts.
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ batch: [], writeKey: key }),
      }),
    { idempotent: true, maxAttempts: 3, sleep: rawIo.sleep, now: () => rawIo.now().getTime() },
  );
  if (response.status === 401) {
    await response.body?.cancel();
    return false;
  }
  // Only the ingest Worker's own JSON acknowledgement counts, not any HTTP 200.
  const body: unknown =
    response.status === 200
      ? await response.json().catch(() => null)
      : await response.body?.cancel();
  if ((body as { success?: unknown } | null)?.success === true) return true;
  throw new Error(
    `${ingestUrl}/v1/batch answered HTTP ${response.status}${response.status === 200 ? ' without the ingest Worker\'s {"success":true}' : ""}; nothing was changed`,
  );
}

function keyRows(map: WriteKeyMap): { key_id: string; project: string; masked: string }[] {
  return Object.entries(map).map(([key, project]) => ({
    key_id: writeKeyId(key),
    project,
    masked: maskWriteKey(key),
  }));
}

async function readPastedMap(o: KeysOptions, rawIo: Io, ui: WizardUi | undefined) {
  const raw = ui
    ? await ui.password({
        message: `Paste the ${WRITE_KEYS_BINDING} JSON you kept from hapsu init ({"<write key>":"<project>"}, hidden)`,
      })
    : await rawIo.readStdin();
  if (raw.trim() === "") {
    throw new UsageError(
      `no write-key map given: pipe it on stdin, e.g. hapsu keys import --name ${o.names.instance} --yes < keys.json`,
    );
  }
  return parseWriteKeyMap(raw.trim(), "the pasted map");
}

async function runImport(
  o: KeysOptions,
  rawIo: Io,
  redactor: Redactor,
  ui: WizardUi | undefined,
): Promise<number> {
  const worker = o.names.worker.ingest;
  const loaded = await loadIngestKeys(o, rawIo);
  if (loaded.state.kind === "unreadable")
    throw new Error(`the settings of ${worker} could not be read; nothing was changed`);
  ui?.intro("hapsu keys import");
  const pasted = await readPastedMap(o, rawIo, ui);
  for (const key of Object.keys(pasted)) redactor.add("write-key", key);

  const previous = loaded.state.kind;
  let next: WriteKeyMap;
  let added: string[];
  if (loaded.current) {
    // Already a variable: only add. A key that maps to another project is refused.
    const merged = new Map(Object.entries(loaded.current));
    added = [];
    for (const [key, project] of Object.entries(pasted)) {
      const had = merged.get(key);
      if (had === undefined) {
        merged.set(key, project);
        added.push(key);
      } else if (had !== project) {
        throw new Error(
          `key ${writeKeyId(key)} is already in ${WRITE_KEYS_BINDING} for project ${had}, not ${project}; nothing was changed`,
        );
      }
    }
    next = Object.fromEntries(merged);
  } else {
    next = pasted;
    added = Object.keys(pasted);
  }

  const report = (written: boolean) => ({
    ok: true,
    instance: o.names.instance,
    ...(o.authSource ? { auth_source: o.authSource } : {}),
    worker,
    previous,
    imported: added.length,
    total: Object.keys(next).length,
    keys: Object.entries(next).map(([key, project]) => ({ key_id: writeKeyId(key), project })),
    dry_run: !written,
  });
  const summary = (written: boolean) =>
    [
      `${written ? "Imported" : "Would import"} ${added.length} key${added.length === 1 ? "" : "s"} into the ${WRITE_KEYS_BINDING} variable on ${worker} (was: ${previous}).`,
      `${worker} ${written ? "now holds" : "would hold"} ${Object.keys(next).length}:`,
      ...keyRows(next).map(
        (r) => `  ${r.masked.padEnd(10)} ${r.project.padEnd(16)} key_id ${r.key_id}`,
      ),
    ].join("\n");

  if (added.length === 0) {
    if (o.json) rawIo.stdout(`${JSON.stringify(report(false), null, 2)}\n`);
    else
      rawIo.stdout(
        `Every pasted key is already in ${WRITE_KEYS_BINDING} on ${worker}; nothing to import.\n`,
      );
    return EXIT_OK;
  }
  if (o.dryRun) {
    if (o.json) rawIo.stdout(`${JSON.stringify(report(false), null, 2)}\n`);
    else rawIo.stdout(`Dry run (not written).\n${summary(false)}\n`);
    return EXIT_OK;
  }

  if (previous === "secret") {
    // Each pasted key must be one the Worker accepts now, so a typo or a wrong file is caught
    // before the secret, which cannot be read back, is replaced. Without a URL to check
    // against, nothing is replaced, even with --yes.
    if (!loaded.ingestUrl) {
      throw new Error(
        `${worker} has no public URL (workers.dev off and no Custom Domain), so the pasted keys cannot be checked against it; nothing was changed. Turn workers.dev on or attach the Custom Domain, then run the command again.`,
      );
    }
    {
      let pos = 0;
      for (const key of Object.keys(pasted)) {
        pos++;
        if (!(await liveAccepts(rawIo, loaded.ingestUrl, key))) {
          throw new Error(
            `pasted key ${pos} (key_id ${writeKeyId(key)}) is not accepted by ${worker} now, so the pasted map is not the one it holds; nothing was changed`,
          );
        }
      }
    }
    const warning = `${worker} holds its write keys in a secret, which cannot be read back. The import replaces it with exactly the pasted map: only the ${added.length} pasted key${added.length === 1 ? "" : "s"} work afterwards, and any key left out of the paste stops working. Every pasted key was accepted by the Worker, but that does not prove the paste holds every key the secret had.`;
    rawIo.stderr(`${warning}\n`);
    if (ui) {
      const confirmed = await ui.confirm({
        message: `Replace the secret with these ${added.length} keys?`,
        initialValue: false,
      });
      if (!confirmed) {
        rawIo.stderr("Cancelled. Nothing was changed.\n");
        return EXIT_FAILED;
      }
    } else if (!o.yes) {
      throw new Error("Re-run with --yes to import.");
    }
  }

  await writeWriteKeyMap({
    api: loaded.api,
    names: o.names,
    exports: loaded.exports,
    expected: loaded.state,
    priorNames: loaded.priorNames,
    next,
  });
  if (o.json) rawIo.stdout(`${JSON.stringify(report(true), null, 2)}\n`);
  else {
    rawIo.stdout(
      `${summary(true)}\nNew isolates read the new map within seconds; nothing is redeployed.\n`,
    );
  }
  return EXIT_OK;
}

export async function runKeys(o: KeysOptions, rawIo: Io): Promise<number> {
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
    return await runImport(o, rawIo, redactor, ui);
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
    io.stderr(`hapsu keys ${o.action} failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
