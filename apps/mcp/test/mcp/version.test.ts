import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import app from "../../src/index.ts";
import { HOST, TOKEN } from "./helpers.ts";

/** `serverInfo` from `initialize`, with HAPSU_VERSION bound as the CLI deploys it. */
async function serverInfo(version: string | undefined): Promise<unknown> {
  const ctx = createExecutionContext();
  const response = await app.fetch(
    new Request(`${HOST}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: new URL(HOST).host,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "version-test", version: "1.0" },
        },
      }),
    }),
    version === undefined ? env : { ...env, HAPSU_VERSION: version },
    ctx,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  const data = text.split("\n").find((line) => line.startsWith("data:"));
  const message = JSON.parse(data?.slice(5) ?? text) as { result?: { serverInfo?: unknown } };
  return message.result?.serverInfo;
}

describe("serverInfo.version", () => {
  it.each([
    ["the deployed release", "0.1.0-rc.1", "0.1.0-rc.1"],
    ["the dev fallback without the var", undefined, "0.0.0"],
    ["the dev fallback for a blank var", " ", "0.0.0"],
  ])("is %s", async (_label, bound, expected) => {
    expect(await serverInfo(bound)).toEqual({ name: "hapsu-mcp", version: expected });
  });
});
