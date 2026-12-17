/**
 * Copy-paste client configuration printed at the end of `hapsu init`, by `hapsu keys add` and by
 * `hapsu snippets`.
 */

import { ACCESS_SERVICE_TOKENS_URL } from "./access.ts";
import type { InstanceNames } from "./naming.ts";

export function snippets(v: {
  ingest: string;
  mcp: string;
  writeKey: string;
  mcpToken: string;
  names: InstanceNames;
  accessProtected?: boolean;
}): string {
  return `${sdkSnippets(v)}
${mcpSnippets(v)}

Write keys are not secret (they ship in your apps): they stay readable in the INGEST_WRITE_KEYS
variable on ${v.names.worker.ingest}, visible to anyone with Workers read access on the account.
  Show them again: hapsu keys list --name ${v.names.instance}
  Rotate: hapsu keys add <project> --name ${v.names.instance}, ship the new key, then hapsu keys remove <old key>
${lostMcpTokenNote(v.names)}
Remove this instance and all its data: hapsu teardown --name ${v.names.instance}
`;
}

/** How to replace a lost MCP token (#328): the CLI one-step path, then the zero-downtime runbook. */
export function lostMcpTokenNote(names: InstanceNames): string {
  return `Lost the MCP token? Replace it (every client using the old one gets 401 until updated):
  hapsu mcp-token rotate --name ${names.instance}
  Zero-downtime rotation: https://github.com/kmsbernard/hapsu/blob/main/docs/guides/operations.md#3-credential-rotation-runbook`;
}

/** The MCP client snippets (Claude Code, mcp.json): Bearer token, or an Access Service Token. */
export function mcpSnippets(v: {
  mcp: string;
  mcpToken: string;
  accessProtected?: boolean;
}): string {
  return v.accessProtected
    ? `Claude Code (Cloudflare Access Service Token — create at ${ACCESS_SERVICE_TOKENS_URL}):
  claude mcp add --transport http hapsu ${v.mcp} \\
    --header "CF-Access-Client-Id: <client-id>" \\
    --header "CF-Access-Client-Secret: <client-secret>"

Cursor and other clients (mcp.json, Cloudflare Access Service Token):
  {"mcpServers":{"hapsu":{"url":"${v.mcp}","headers":{"CF-Access-Client-Id":"<client-id>","CF-Access-Client-Secret":"<client-secret>"}}}}`
    : `Claude Code:
  claude mcp add --transport http hapsu ${v.mcp} --header "Authorization: Bearer ${v.mcpToken}"

Cursor and other clients (mcp.json):
  {"mcpServers":{"hapsu":{"url":"${v.mcp}","headers":{"Authorization":"Bearer ${v.mcpToken}"}}}}`;
}

/** The SDK and curl snippets for one write key (no MCP part). */
export function sdkSnippets(v: { ingest: string; writeKey: string }): string {
  const ingestUrl = v.ingest.replace(/\/+$/, "");
  const ingestHost = ingestUrl.replace(/^https?:\/\//, "");
  return `Segment React Native (@segment/analytics-react-native):
  createClient({
    writeKey: "${v.writeKey}",
    proxy: "${v.ingest}/v1",
    cdnProxy: "${v.ingest}/v1",
    useSegmentEndpoints: true,
    defaultSettings: { integrations: { "Segment.io": {} } },
  })

Segment Web (@segment/analytics-next):
  AnalyticsBrowser.load(
    { writeKey: "${v.writeKey}", cdnURL: "${v.ingest}" },
    { integrations: { "Segment.io": { apiKey: "${v.writeKey}", apiHost: "${ingestHost}/v1", protocol: "https" } } },
  )

Segment Python (segment-analytics-python):
  analytics.write_key = "${v.writeKey}"
  analytics.host = "${v.ingest}"

PostHog (posthog-react-native / posthog-js / posthog Python):
  new PostHog("${v.writeKey}", { host: "${v.ingest}" })
  posthog.init("${v.writeKey}", { api_host: "${v.ingest}", disable_external_dependency_loading: true })
  Posthog("${v.writeKey}", host="${v.ingest}")

Mixpanel React Native (mixpanel-react-native; serverURL has no trailing slash):
  const mixpanel = new Mixpanel("${v.writeKey}", true, true);   // trackAutomaticEvents, useNative
  await mixpanel.init(false, {}, "${ingestUrl}", false);

Mixpanel Web (mixpanel-browser):
  mixpanel.init("${v.writeKey}", { api_host: "${ingestUrl}" })

Mixpanel Python (mixpanel; api_host is a bare host, no https:// scheme):
  mp = Mixpanel("${v.writeKey}", consumer=BufferedConsumer(api_host="${ingestHost}"))

curl:
  curl -u "${v.writeKey}:" -H 'content-type: application/json' ${v.ingest}/v1/track \\
    -d '{"event":"Signed Up","userId":"user-1"}'
`;
}
