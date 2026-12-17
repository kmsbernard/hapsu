/**
 * `hapsu snippets` (issue #329): prints the SDK and MCP connection snippets of an existing
 * instance again. Read-only.
 *
 * The write key is not a secret (it ships in apps and stays readable in INGEST_WRITE_KEYS), so it
 * is printed in full. The MCP token is a secret that cannot be read back: it is always the
 * `<MCP_TOKEN>` placeholder.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor, UsageError } from "../io.ts";
import { CloudflareApi } from "./api.ts";
import type { AuthSourceKind } from "./auth-resolver.ts";
import type { Tokens } from "./context.ts";
import { assertWorkerMarker, loadMcpWorker, publicWorkerUrl } from "./mcp-token.ts";
import type { InstanceNames } from "./naming.ts";
import { lostMcpTokenNote, mcpSnippets, snippets } from "./snippets.ts";
import {
  parseWriteKeyMap,
  WRITE_KEYS_BINDING,
  type WriteKeyMap,
  writeKeyId,
  writeKeysState,
} from "./write-keys.ts";

export const MCP_TOKEN_PLACEHOLDER = "<MCP_TOKEN>";

export interface SnippetsOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  /** `--key`: a write key or key_id, matched exactly. */
  readonly key?: string;
  readonly json: boolean;
  readonly authSource?: AuthSourceKind;
}

/** The ingest Worker's readable write-key map and public URL. */
async function loadIngest(
  api: CloudflareApi,
  names: InstanceNames,
): Promise<{ map: WriteKeyMap; ingestUrl: string | null }> {
  const worker = names.worker.ingest;
  if (!(await api.listWorkers()).includes(worker)) {
    throw new Error(
      `Worker ${worker} does not exist. Check the account and instance name with hapsu status --name ${names.instance}.`,
    );
  }
  const [bindings, secrets, ingestUrl] = await Promise.all([
    api.workerSettingsBindings(worker),
    api.workerSecretNames(worker),
    publicWorkerUrl(api, worker),
  ]);
  assertWorkerMarker(worker, bindings, names.instance, "read");
  const state = writeKeysState(bindings, secrets);
  switch (state.kind) {
    case "variable":
      try {
        return { map: parseWriteKeyMap(state.text), ingestUrl };
      } catch (err) {
        throw new Error(
          `the ${WRITE_KEYS_BINDING} variable on ${worker} is not a valid map (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    case "absent":
      throw new Error(
        `${worker} has no write keys; add one with hapsu keys add <project> --name ${names.instance}`,
      );
    case "secret":
      throw new Error(
        `${worker} holds its write keys in a secret (an instance made before 0.1.0-rc.6), which cannot be read back. Run hapsu keys import --name ${names.instance} once first.`,
      );
    case "unreadable":
      throw new Error(`the settings of ${worker} could not be read`);
  }
}

/** One key: the only one, or the one `--key` names exactly (in full or by key_id). */
function chooseKey(map: WriteKeyMap, names: InstanceNames, target: string | undefined): string {
  const worker = names.worker.ingest;
  const keys = Object.keys(map);
  const list = keys.map((k) => `key_id ${writeKeyId(k)} (project ${map[k]})`).join(", ");
  if (target === undefined) {
    const only = keys[0];
    if (keys.length === 1 && only !== undefined) return only;
    throw new Error(
      `${worker} has ${keys.length} write keys: ${list}. Pass --key <key_id> to choose one (hapsu keys list --name ${names.instance} shows them).`,
    );
  }
  const matches = keys.filter((k) => k === target || writeKeyId(k) === target);
  const key = matches[0];
  if (key === undefined) {
    throw new Error(
      `no write key on ${worker} matches the given key or key_id exactly; its keys are ${list}`,
    );
  }
  if (matches.length > 1) {
    // One key's value can equal another key's key_id; never guess which one is meant.
    throw new Error(
      `the given value matches ${matches.length} write keys on ${worker} (as a key or a key_id: ${matches.map((k) => `key_id ${writeKeyId(k)}, project ${map[k]}`).join("; ")}). Pass the full key, or a key_id that matches only one key.`,
    );
  }
  return key;
}

async function render(o: SnippetsOptions, rawIo: Io): Promise<number> {
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, {
    sleep: rawIo.sleep,
    now: () => rawIo.now().getTime(),
  });
  const ingest = await loadIngest(api, o.names);
  const key = chooseKey(ingest.map, o.names, o.key);
  const project = ingest.map[key] as string;
  const mcp = await loadMcpWorker(api, o.names, "read");
  const mcpUrl = mcp.mcpUrl;

  const parts: string[] = [];
  if (ingest.ingestUrl !== null && mcpUrl !== null) {
    parts.push(
      snippets({
        ingest: ingest.ingestUrl,
        mcp: mcpUrl,
        writeKey: key,
        mcpToken: MCP_TOKEN_PLACEHOLDER,
        names: o.names,
        accessProtected: mcp.accessProtected,
      }),
    );
  } else {
    if (ingest.ingestUrl === null)
      parts.push(
        `${o.names.worker.ingest} has no public URL (workers.dev off and no Custom Domain), so there are no SDK snippets.\n`,
      );
    if (mcpUrl === null)
      parts.push(
        `${o.names.worker.mcp} has no public URL (workers.dev off and no Custom Domain), so there are no MCP snippets.\n`,
      );
    else
      parts.push(
        `${mcpSnippets({ mcp: mcpUrl, mcpToken: MCP_TOKEN_PLACEHOLDER, accessProtected: mcp.accessProtected })}\n\n${lostMcpTokenNote(o.names)}\n`,
      );
  }
  const text = parts.join("\n");

  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify(
        {
          ok: true,
          instance: o.names.instance,
          ingest_url: ingest.ingestUrl,
          mcp_url: mcpUrl,
          write_key: key,
          key_id: writeKeyId(key),
          project,
          access_protected: mcp.accessProtected,
          snippets: text,
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_OK;
  }
  const tokenLine = mcp.accessProtected
    ? "The MCP Worker is behind Cloudflare Access: clients send an Access Service Token."
    : `The MCP token is a secret and is never shown again: replace ${MCP_TOKEN_PLACEHOLDER} with yours\n(lost it? hapsu mcp-token rotate --name ${o.names.instance}).`;
  rawIo.stdout(
    `Connection snippets for ${o.names.instance} (write key ${writeKeyId(key)}, project ${project}).\n${tokenLine}\n\n${text}`,
  );
  return EXIT_OK;
}

export async function runSnippets(o: SnippetsOptions, rawIo: Io): Promise<number> {
  const redactor = new Redactor({
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const io = redactor.wrap(rawIo);
  try {
    return await render(o, rawIo);
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const message = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (o.json) {
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: o.names.instance, error: message })}\n`,
      );
    }
    io.stderr(`hapsu snippets failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
