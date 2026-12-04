/** Copy-paste client configuration printed once at the end of `cf init`. */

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
  const ingestHost = v.ingest.replace(/^https?:\/\//, "");
  const mcpSnippets = v.accessProtected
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
  posthog.init("${v.writeKey}", { api_host: "${v.ingest}" })
  Posthog("${v.writeKey}", host="${v.ingest}")

curl:
  curl -u "${v.writeKey}:" -H 'content-type: application/json' ${v.ingest}/v1/track \\
    -d '{"event":"Signed Up","userId":"user-1"}'

${mcpSnippets}

Lost a credential? Replace it (this redeploys the Worker):
  wrangler secret put INGEST_WRITE_KEYS --name ${v.names.worker.ingest}   # {"<new key>":"<project>"}
  wrangler secret put MCP_AUTH_TOKENS --name ${v.names.worker.mcp}
Remove this instance and all its data: hapsu cf teardown --name ${v.names.instance}
`;
}
