#!/usr/bin/env node
// Staging check for what Vitest cannot run: Workers Caching on a deployed hapsu-mcp.
//
//   HAPSU_MCP_URL=https://hapsu-mcp-staging.<subdomain>.workers.dev/mcp \
//   HAPSU_MCP_TOKEN=<a token from MCP_AUTH_TOKENS> \
//   node apps/mcp/scripts/staging-cache-check.mjs
//
// It runs no paid workload beyond a few metadata queries. Exit code 0 when every check passes.
// The token is read from the environment and never printed.

const url = process.env.HAPSU_MCP_URL;
const token = process.env.HAPSU_MCP_TOKEN;
if (!url || !token) {
  console.error("Set HAPSU_MCP_URL (ending in /mcp) and HAPSU_MCP_TOKEN.");
  process.exit(2);
}

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

async function post(body, authorization) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // JSON, or SSE whose data: lines hold the JSON-RPC response.
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5))
        .join("");
  return { status: res.status, text, rpc: json ? JSON.parse(json) : undefined };
}

async function callTool(name, args, authorization = `Bearer ${token}`) {
  const { status, rpc, text } = await post(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    authorization,
  );
  const block = rpc?.result?.content?.[0]?.text;
  return { status, text, envelope: block ? JSON.parse(block) : undefined };
}

// A fresh input per run, so the first call cannot already be cached.
const days = 300 + Math.floor(Math.random() * 60);

const first = await callTool("list_events", { days });
check("first call answers", first.status === 200 && first.envelope?.ok === true);
check(
  'first call reports "miss" (Workers Caching running, Cf-Cache-Status visible over ctx.exports)',
  first.envelope?.cache?.status === "miss",
  `got ${JSON.stringify(first.envelope?.cache)}`,
);

const second = await callTool("list_events", { days });
check(
  'second call reports "hit" with an age',
  second.envelope?.cache?.status === "hit" && typeof second.envelope.cache.age_seconds === "number",
  `got ${JSON.stringify(second.envelope?.cache)}`,
);
check(
  "the hit carries the first call's query metrics",
  JSON.stringify(second.envelope?.query) === JSON.stringify(first.envelope?.query),
);

const otherInput = await callTool("list_events", { days: days + 1 });
check("another input misses", otherInput.envelope?.cache?.status === "miss");

for (const [label, authorization] of [
  // null, not undefined: undefined would select callTool's default (the valid token).
  ["no Authorization", null],
  ["wrong token", "Bearer not-a-real-token-000000000000000000"],
]) {
  const refused = await callTool("list_events", { days }, authorization);
  check(
    `${label}: 401 and no cached body`,
    refused.status === 401 &&
      !refused.text.includes("approx_events") &&
      !refused.text.includes('"cache"'),
    `status ${refused.status}`,
  );
}

// Public HTTP must never reach the cached entrypoint: a GET to its path shape is refused.
const probe = await fetch(new URL(`/v1/list_events/${"0".repeat(64)}`, url));
check("cache-path probe without a token gets 401", probe.status === 401, `status ${probe.status}`);

const health = await fetch(new URL("/healthz", url));
check("/healthz is public", health.status === 200);

console.log(failures === 0 ? "All staging cache checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
