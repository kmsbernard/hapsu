/**
 * `hapsu keys`: the ingest Worker's write keys (issue #320). The map is the plain-text Worker
 * variable `INGEST_WRITE_KEYS` (write-keys.ts); every change is one settings PATCH that keeps
 * every other binding, followed by a read-back, so no command can drop a key it was not told
 * to drop.
 *
 * `list` prints the keys in full (they ship in apps and are readable by anyone with Workers
 * read access, so a terminal is no worse). `add <project>` issues one key and prints its SDK
 * snippets; `remove <key | key_id>` drops one key and refuses to drop the last. Rotation is
 * add, ship the new key, then remove.
 *
 * `hapsu keys migrate` is the one-time move for instances made before 0.1.0-rc.6, whose map is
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
import { PROJECT_RE } from "./init-args.ts";
import { workerUrl } from "./instance.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import type { InstanceNames } from "./naming.ts";
import { sdkSnippets } from "./snippets.ts";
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

export const KEYS_ACTIONS = ["list", "add", "remove", "migrate"] as const;
export type KeysAction = (typeof KEYS_ACTIONS)[number];

export interface KeysOptions {
  readonly action: KeysAction;
  /** `add`: the project ID. `remove`: the key or its key_id. */
  readonly target?: string;
  /** `add --key`: use this key instead of generating one (e.g. an SDK's existing key). */
  readonly key?: string;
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

/** The ingest Worker's write keys as read, without changing anything (`keys`, `snippets`). */
export interface IngestKeysRead {
  readonly state: WriteKeysState;
  /** The current map when it is a readable variable, else null. */
  readonly current: WriteKeyMap | null;
  /** Every binding name of this first read (the write refuses a later list that lacks one). */
  readonly priorNames: readonly string[];
  /** The ingest Worker's public URL, or null when it has none. */
  readonly ingestUrl: string | null;
}

/** What one `hapsu keys` run reads before it changes anything. */
interface IngestKeys extends IngestKeysRead {
  readonly api: CloudflareApi;
  readonly exports: DurableObjectExports;
}

async function loadIngestKeys(o: KeysOptions, rawIo: Io): Promise<IngestKeys> {
  const retry = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const [read, namespaces] = await Promise.all([
    readIngestKeys(api, o.names, "change write keys on"),
    api.listDurableObjectNamespaces(),
  ]);
  return { ...read, api, exports: ingestDurableObjectExports(o.source, o.names, namespaces) };
}

/** Reads the ingest Worker's write-key map; refuses a Worker without this instance's marker. */
export async function readIngestKeys(
  api: CloudflareApi,
  names: InstanceNames,
  what: string,
): Promise<IngestKeysRead> {
  const worker = names.worker.ingest;
  const [workers, subdomain, domains] = await Promise.all([
    api.listWorkers(),
    api.workersSubdomain(),
    api.listWorkerDomains().catch(() => []),
  ]);
  if (!workers.includes(worker)) {
    throw new Error(
      `Worker ${worker} does not exist. Check the account and instance name with hapsu status --name ${names.instance}.`,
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
    names.instance,
  );
  if (markerProblem) {
    throw new Error(
      `Refusing to ${what} ${worker}: ${markerProblem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never ${what === "read" ? "read" : "modified"}.`,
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
  // Prefer an attached Custom Domain: production instances turn workers.dev off.
  const custom = domains.find((d) => d.service === worker);
  const ingestUrl = custom
    ? `https://${custom.hostname}`
    : workersDev === false
      ? null
      : workerUrl(subdomain, worker);
  return { state, current, priorNames: bindings.map((b) => b.name), ingestUrl };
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

/** What the Worker holds after a write (read back): the count and, per key, its project. */
function heldLines(worker: string, map: WriteKeyMap, verb = "now holds"): string[] {
  const n = Object.keys(map).length;
  return [
    `${worker} ${verb} ${n} key${n === 1 ? "" : "s"}:`,
    ...keyRows(map).map(
      (r) => `  ${r.masked.padEnd(10)} ${r.project.padEnd(16)} key_id ${r.key_id}`,
    ),
  ];
}

/** The same for JSON output: key_id and project per key, never the key. */
function heldJson(map: WriteKeyMap) {
  return Object.entries(map).map(([key, project]) => ({ key_id: writeKeyId(key), project }));
}

async function readPastedMap(o: KeysOptions, rawIo: Io, ui: WizardUi | undefined) {
  const raw = ui
    ? await ui.password({
        message: `Paste every write key as one JSON map {"<write key>":"<project>"} (hidden): the key and project hapsu init printed (credentials.write_key and project with --json), plus every key you added since`,
      })
    : await rawIo.readStdin();
  if (raw.trim() === "") {
    throw new UsageError(
      `no write-key map given: pipe it on stdin, e.g. hapsu keys migrate --name ${o.names.instance} --yes < keys.json`,
    );
  }
  return parseWriteKeyMap(raw.trim(), "the pasted map");
}

async function runMigrate(
  o: KeysOptions,
  rawIo: Io,
  redactor: Redactor,
  ui: WizardUi | undefined,
): Promise<number> {
  const worker = o.names.worker.ingest;
  const loaded = await loadIngestKeys(o, rawIo);
  if (loaded.state.kind === "unreadable")
    throw new Error(`the settings of ${worker} could not be read; nothing was changed`);
  ui?.intro("hapsu keys migrate");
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
          `the key with key_id ${writeKeyId(key)} is already in ${WRITE_KEYS_BINDING} for project ${had}, not ${project}; nothing was changed`,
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
    keys: heldJson(next),
    dry_run: !written,
  });
  const summary = (written: boolean) =>
    [
      `${written ? "Migrated" : "Would migrate"} ${added.length} key${added.length === 1 ? "" : "s"} into the ${WRITE_KEYS_BINDING} variable on ${worker} (was: ${previous}).`,
      ...heldLines(worker, next, written ? "now holds" : "would hold"),
    ].join("\n");

  if (added.length === 0) {
    if (o.json) rawIo.stdout(`${JSON.stringify(report(false), null, 2)}\n`);
    else
      rawIo.stdout(
        `Every pasted key is already in ${WRITE_KEYS_BINDING} on ${worker}; nothing to migrate.\n`,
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
    const warning = `${worker} holds its write keys in a secret, which cannot be read back. The migration replaces it with exactly the pasted map: only the ${added.length} pasted key${added.length === 1 ? "" : "s"} work afterwards, and any key left out of the paste stops working. Every pasted key was accepted by the Worker, but that does not prove the paste holds every key the secret had.`;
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
      throw new Error("Re-run with --yes to migrate.");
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

/** A key `add --key` accepts: what fits a Basic auth user name or a Bearer token unquoted. */
export const WRITE_KEY_RE = /^[A-Za-z0-9._~+/=-]{8,128}$/;

export function generateWriteKey(random: (n: number) => Uint8Array): string {
  return `hk_${Array.from(random(20), (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** Keys equal to `target` in full or by key_id (exactly as given: a key may contain spaces). */
export function matchingKeys(map: WriteKeyMap, target: string): string[] {
  return Object.keys(map).filter((k) => k === target || writeKeyId(k) === target);
}

/** The current map for list, add, remove and snippets, or an error that says how to get one. */
export function editableMap(
  names: InstanceNames,
  loaded: IngestKeysRead,
  allowAbsent: boolean,
): WriteKeyMap {
  const worker = names.worker.ingest;
  switch (loaded.state.kind) {
    case "variable":
      return loaded.current ?? {};
    case "absent":
      if (allowAbsent) return {};
      throw new Error(
        `${worker} has no write keys; add one with hapsu keys add <project> --name ${names.instance}`,
      );
    case "secret":
      throw new Error(
        `${worker} holds its write keys in a secret (an instance made before 0.1.0-rc.6), which cannot be read back. Run hapsu keys migrate --name ${names.instance} once first; nothing was changed.`,
      );
    case "unreadable":
      throw new Error(`the settings of ${worker} could not be read; nothing was changed`);
  }
}

async function runList(o: KeysOptions, rawIo: Io): Promise<number> {
  const loaded = await loadIngestKeys(o, rawIo);
  const worker = o.names.worker.ingest;
  const map = editableMap(o.names, loaded, true);
  const rows = Object.entries(map).map(([key, project]) => ({
    key,
    key_id: writeKeyId(key),
    project,
  }));
  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify({ ok: true, instance: o.names.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), worker, ingest_url: loaded.ingestUrl, keys: rows }, null, 2)}\n`,
    );
    return EXIT_OK;
  }
  if (rows.length === 0) {
    rawIo.stdout(
      `${worker} has no write keys, so ingest answers 503. Add one with hapsu keys add <project> --name ${o.names.instance}.\n`,
    );
    return EXIT_OK;
  }
  const width = Math.max(...rows.map((r) => r.key.length), 3);
  const pwidth = Math.max(...rows.map((r) => r.project.length), 7);
  rawIo.stdout(
    [
      `Write keys on ${worker} (${rows.length}; not secret: they ship in your apps):`,
      `  ${"KEY".padEnd(width)}  ${"PROJECT".padEnd(pwidth)}  KEY_ID`,
      ...rows.map((r) => `  ${r.key.padEnd(width)}  ${r.project.padEnd(pwidth)}  ${r.key_id}`),
      ...(loaded.ingestUrl ? [`Ingest URL: ${loaded.ingestUrl}`] : []),
    ].join("\n") + "\n",
  );
  return EXIT_OK;
}

async function runAdd(o: KeysOptions, rawIo: Io, ui: WizardUi | undefined): Promise<number> {
  const worker = o.names.worker.ingest;
  const project = (o.target ?? "").trim();
  if (!PROJECT_RE.test(project))
    throw new UsageError("hapsu keys add <project>: 1-64 letters, digits, '.', '_' or '-'");
  if (o.key !== undefined && !WRITE_KEY_RE.test(o.key))
    throw new UsageError(
      "--key: 8-128 characters of letters, digits and . _ ~ + / = - (omit it to generate one)",
    );
  const loaded = await loadIngestKeys(o, rawIo);
  const current = editableMap(o.names, loaded, true);
  const key = o.key ?? generateWriteKey(deps(rawIo).randomBytes);
  if (Object.hasOwn(current, key)) {
    throw new Error(
      `the key with key_id ${writeKeyId(key)} is already in ${WRITE_KEYS_BINDING} (project ${current[key]}); nothing was changed`,
    );
  }
  const next = { ...current, [key]: project };
  const total = Object.keys(next).length;
  if (o.dryRun) {
    // Never print a generated key that is not written: it would look valid and is not.
    if (o.json)
      rawIo.stdout(
        `${JSON.stringify({ ok: true, instance: o.names.instance, worker, project, total, dry_run: true }, null, 2)}\n`,
      );
    else
      rawIo.stdout(
        `Dry run (not written). Would add a write key for project ${project} to ${worker} (${total} key${total === 1 ? "" : "s"} after).\n`,
      );
    return EXIT_OK;
  }
  ui?.intro("hapsu keys add");
  await writeWriteKeyMap({
    api: loaded.api,
    names: o.names,
    exports: loaded.exports,
    expected: loaded.state,
    priorNames: loaded.priorNames,
    next,
  });
  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify({ ok: true, instance: o.names.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), worker, project, key, key_id: writeKeyId(key), total, keys: heldJson(next), ingest_url: loaded.ingestUrl, dry_run: false }, null, 2)}\n`,
    );
    return EXIT_OK;
  }
  // The key goes to the raw stream on purpose: printing it is the point, and hapsu keys list
  // shows it again.
  rawIo.stdout(
    `Added a write key for project ${project} to ${worker} (${total} key${total === 1 ? "" : "s"} now; the others are unchanged).\n\n` +
      `  Write key   ${key}\n  key_id      ${writeKeyId(key)}\n\n` +
      `${heldLines(worker, next).join("\n")}\n\n` +
      "New isolates accept it within seconds; nothing is redeployed. Show it again: " +
      `hapsu keys list --name ${o.names.instance}\n` +
      (loaded.ingestUrl ? `\n${sdkSnippets({ ingest: loaded.ingestUrl, writeKey: key })}` : ""),
  );
  return EXIT_OK;
}

async function runRemove(
  o: KeysOptions,
  rawIo: Io,
  redactor: Redactor,
  ui: WizardUi | undefined,
): Promise<number> {
  const worker = o.names.worker.ingest;
  // Compared exactly as given: a stored key may contain spaces (import keeps them verbatim).
  const target = o.target ?? "";
  if (target.trim() === "")
    throw new UsageError("usage: hapsu keys remove <key | key_id> --name <instance>");
  const loaded = await loadIngestKeys(o, rawIo);
  const current = editableMap(o.names, loaded, false);
  const matches = matchingKeys(current, target);
  const key = matches[0];
  if (key === undefined) {
    throw new Error(
      `no write key on ${worker} matches the given key or key_id exactly (see hapsu keys list --name ${o.names.instance}); nothing was changed`,
    );
  }
  if (matches.length > 1) {
    // One key's value can equal another key's key_id; never guess which one is meant.
    throw new Error(
      `the given value matches ${matches.length} write keys on ${worker} (as a key or a key_id: ${matches.map((k) => `key_id ${writeKeyId(k)}, project ${current[k]}`).join("; ")}); nothing was changed. Pass the full key, or a key_id that matches only one key (see hapsu keys list --name ${o.names.instance}).`,
    );
  }
  redactor.add("write-key", key);
  const project = current[key] as string;
  const next = { ...current };
  delete next[key];
  const left = Object.keys(next).length;
  if (left === 0) {
    throw new Error(
      `the key with key_id ${writeKeyId(key)} is the last write key on ${worker}; removing it would make ingest answer 503 for every request. Add its replacement first (hapsu keys add ${project} --name ${o.names.instance}); nothing was changed.`,
    );
  }
  const report = (written: boolean) => ({
    ok: true,
    instance: o.names.instance,
    ...(o.authSource ? { auth_source: o.authSource } : {}),
    worker,
    removed: { key_id: writeKeyId(key), project },
    total: left,
    ...(written ? { keys: heldJson(next) } : {}),
    dry_run: !written,
  });
  const what = `key ${maskWriteKey(key)} (key_id ${writeKeyId(key)}, project ${project})`;
  if (o.dryRun) {
    if (o.json) rawIo.stdout(`${JSON.stringify(report(false), null, 2)}\n`);
    else
      rawIo.stdout(`Dry run (not written). Would remove ${what} from ${worker}; ${left} left.\n`);
    return EXIT_OK;
  }
  const warning = `Apps that still send ${what} are refused and their events are dropped (401 for Segment and PostHog; Mixpanel answers 200 with status 0, "invalid token").`;
  if (ui) {
    ui.intro("hapsu keys remove");
    ui.warn(warning);
    const confirmed = await ui.confirm({
      message: `Remove it from ${worker}? (${left} key${left === 1 ? "" : "s"} stay)`,
      initialValue: false,
    });
    if (!confirmed) {
      rawIo.stderr("Cancelled. Nothing was changed.\n");
      return EXIT_FAILED;
    }
  } else if (!o.yes) {
    throw new Error(`${warning} Re-run with --yes to remove it.`);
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
  else
    rawIo.stdout(
      `Removed ${what} from ${worker}; the other keys are unchanged. New isolates refuse it within seconds.\n${heldLines(worker, next).join("\n")}\n`,
    );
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
    switch (o.action) {
      case "list":
        return await runList(o, rawIo);
      case "add":
        return await runAdd(o, rawIo, ui);
      case "remove":
        return await runRemove(o, rawIo, redactor, ui);
      case "migrate":
        return await runMigrate(o, rawIo, redactor, ui);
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
    io.stderr(`hapsu keys ${o.action} failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
