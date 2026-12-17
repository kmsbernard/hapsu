/**
 * `hapsu snippets` (issue #329): prints the SDK and MCP connection snippets of an existing
 * instance again. Read-only.
 *
 * The write key is not a secret (it ships in apps and stays readable in INGEST_WRITE_KEYS), so it
 * is printed in full. The MCP token is a secret that cannot be read back: it is always the
 * `<MCP_TOKEN>` placeholder.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import { CloudflareApi } from "./api.ts";
import type { Tokens } from "./context.ts";
import { editableMap, matchingKeys, readIngestKeys } from "./keys.ts";
import { loadMcpWorker } from "./mcp-token.ts";
import type { InstanceNames } from "./naming.ts";
import { lostMcpTokenNote, mcpSnippets, sdkSnippets, snippets } from "./snippets.ts";
import { type WriteKeyMap, writeKeyId } from "./write-keys.ts";

export const MCP_TOKEN_PLACEHOLDER = "<MCP_TOKEN>";

export interface SnippetsOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  /** `--key`: a write key or key_id, matched exactly. */
  readonly key?: string;
  readonly json: boolean;
}

/** One key: the only one, or the one `--key` names exactly (in full or by key_id). */
function chooseKey(map: WriteKeyMap, names: InstanceNames, target: string | undefined): string {
  const worker = names.worker.ingest;
  const keys = Object.keys(map);
  const list = keys.map((k) => `key_id ${writeKeyId(k)} (project ${map[k]})`).join(", ");
  const matches = target === undefined ? keys : matchingKeys(map, target);
  const key = matches[0];
  if (key !== undefined && matches.length === 1) return key;
  if (target === undefined)
    throw new Error(
      `${worker} has ${keys.length} write keys: ${list}. Pass --key <key_id> to choose one (hapsu keys list --name ${names.instance} shows them).`,
    );
  if (key === undefined)
    throw new Error(
      `no write key on ${worker} matches the given key or key_id exactly; its keys are ${list}`,
    );
  // One key's value can equal another key's key_id; never guess which one is meant.
  throw new Error(
    `the given value matches ${matches.length} write keys on ${worker} (as a key or a key_id: ${matches.map((k) => `key_id ${writeKeyId(k)}, project ${map[k]}`).join("; ")}). Pass the full key, or a key_id that matches only one key.`,
  );
}

const noUrl = (worker: string, what: string) =>
  `${worker} has no public URL (workers.dev off and no Custom Domain), so there are no ${what} snippets.\n`;

async function render(o: SnippetsOptions, rawIo: Io): Promise<number> {
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, {
    sleep: rawIo.sleep,
    now: () => rawIo.now().getTime(),
  });
  const ingest = await readIngestKeys(api, o.names, "read");
  const map = editableMap(o.names, ingest, false);
  const key = chooseKey(map, o.names, o.key);
  const project = map[key] as string;
  const mcp = await loadMcpWorker(api, o.names, "read");
  const { ingestUrl } = ingest;
  const { mcpUrl, accessProtected } = mcp;
  const mcpToken = MCP_TOKEN_PLACEHOLDER;

  const text =
    ingestUrl !== null && mcpUrl !== null
      ? snippets({
          ingest: ingestUrl,
          mcp: mcpUrl,
          writeKey: key,
          mcpToken,
          names: o.names,
          accessProtected,
        })
      : [
          ingestUrl === null
            ? noUrl(o.names.worker.ingest, "SDK")
            : sdkSnippets({ ingest: ingestUrl, writeKey: key }),
          mcpUrl === null
            ? noUrl(o.names.worker.mcp, "MCP")
            : `${mcpSnippets({ mcp: mcpUrl, mcpToken, accessProtected })}\n\n${lostMcpTokenNote(o.names)}\n`,
        ].join("\n");

  if (o.json) {
    rawIo.stdout(
      `${JSON.stringify(
        {
          ok: true,
          instance: o.names.instance,
          ingest_url: ingestUrl,
          mcp_url: mcpUrl,
          write_key: key,
          key_id: writeKeyId(key),
          project,
          access_protected: accessProtected,
          snippets: text,
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_OK;
  }
  const tokenLine = accessProtected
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
  try {
    return await render(o, rawIo);
  } catch (err) {
    const message = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (o.json)
      rawIo.stdout(
        `${JSON.stringify({ ok: false, instance: o.names.instance, error: message })}\n`,
      );
    redactor.wrap(rawIo).stderr(`hapsu snippets failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
