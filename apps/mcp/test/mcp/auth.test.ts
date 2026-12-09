// spec: 6.7.requirements
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredTokens, MIN_TOKEN_LENGTH, matchToken } from "../../src/auth/index.ts";
import type { Env } from "../../src/env.ts";
import app from "../../src/index.ts";
import { captureConsole, HOST, mockBasin, NEXT_TOKEN, SECRETS, TOKEN, worker } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function mcpPost(headers: Record<string, string> = {}, path = "/mcp", body = LIST_TOOLS) {
  return worker(`${HOST}${path}`, {
    method: "POST",
    headers: { ...MCP_HEADERS, ...headers },
    body,
  });
}

async function expect401(res: Response, invalidToken: boolean): Promise<string> {
  expect(res.status).toBe(401);
  const challenge = res.headers.get("WWW-Authenticate") ?? "";
  expect(challenge.startsWith('Bearer realm="hapsu-mcp"')).toBe(true);
  expect(challenge.includes('error="invalid_token"')).toBe(invalidToken);
  // Not an OAuth resource server: no discovery pointer.
  expect(challenge).not.toContain("resource_metadata");
  const body = await res.text();
  expect(body).not.toContain("get_schema");
  for (const secret of SECRETS) expect(body).not.toContain(secret);
  return body;
}

describe("Bearer authentication matrix", () => {
  it("refuses a request without an Authorization header", async () => {
    await expect401(await mcpPost(), false);
  });

  it.each([
    ["Basic scheme", `Basic ${btoa(`user:${TOKEN}`)}`],
    ["token without scheme", TOKEN],
    ["Token scheme", `Token ${TOKEN}`],
  ])("refuses another scheme (%s) without calling it an invalid token", async (_label, value) => {
    await expect401(await mcpPost({ Authorization: value }), false);
  });

  it.each([
    ["wrong token", "Bearer tok-wrong-00000000000000000000000000000000"],
    ["empty token", "Bearer "],
    ["prefix of the token", `Bearer ${TOKEN.slice(0, -1)}`],
    ["token plus a suffix", `Bearer ${TOKEN}x`],
    ["token in another case", `Bearer ${TOKEN.toUpperCase()}`],
    ["two tokens", `Bearer ${TOKEN} ${NEXT_TOKEN}`],
    ["the token list itself", `Bearer ${TOKEN},${NEXT_TOKEN}`],
    ["the Basin token", "Bearer basin-secret-9d8c7b6a5f4e3d2c1b0a"],
  ])("refuses a %s as invalid_token", async (_label, value) => {
    await expect401(await mcpPost({ Authorization: value }), true);
  });

  it("accepts the current token", async () => {
    const res = await mcpPost({ Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("get_schema");
  });

  it("accepts the second (rotated-in) token", async () => {
    const res = await mcpPost({ Authorization: `Bearer ${NEXT_TOKEN}` });
    expect(res.status).toBe(200);
  });

  it("accepts the scheme in any case (RFC 7235)", async () => {
    const res = await mcpPost({ Authorization: `bearer ${TOKEN}` });
    expect(res.status).toBe(200);
  });

  it.each(["access_token", "token", "auth"])(
    "ignores a token in the query string (?%s=)",
    async (param) => {
      await expect401(await mcpPost({}, `/mcp?${param}=${TOKEN}`), false);
    },
  );

  it("ignores a token in the request body", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { authorization: `Bearer ${TOKEN}` }, token: TOKEN },
    });
    await expect401(await mcpPost({}, "/mcp", body), false);
  });

  it("ignores a token in other headers", async () => {
    await expect401(
      await mcpPost({
        "X-Api-Key": TOKEN,
        Cookie: `token=${TOKEN}`,
        "Proxy-Authorization": `Bearer ${TOKEN}`,
      }),
      false,
    );
  });

  it.each(["GET", "DELETE", "OPTIONS", "PUT"])(
    "refuses %s /mcp without a token",
    async (method) => {
      await expect401(await worker(`${HOST}/mcp`, { method }), false);
    },
  );

  it.each(["/nope", "/mcp/", "/MCP", "/.well-known/oauth-protected-resource", "/healthz/"])(
    "refuses %s without a token",
    async (path) => {
      await expect401(await worker(`${HOST}${path}`), false);
    },
  );

  it("answers unknown paths with 404 once authenticated", async () => {
    const res = await worker(`${HOST}/nope`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(404);
  });

  it("keeps /healthz public and free of data", async () => {
    const res = await worker(`${HOST}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "hapsu-mcp" });
  });

  it("never runs a query for a refused request", async () => {
    const basin = mockBasin();
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_events", arguments: {} },
    });
    await expect401(await mcpPost({ Authorization: "Bearer nope" }, "/mcp", call), true);
    expect(basin.calls).toHaveLength(0);
  });

  it("writes no credential to the log or the response", async () => {
    const lines = captureConsole();
    const presented = "tok-presented-but-wrong-1234567890abcdef";
    await expect401(await mcpPost({ Authorization: `Bearer ${presented}` }), true);
    await expect401(await mcpPost({ Authorization: `Bearer ${TOKEN}x` }), true);
    const ok = await mcpPost({ Authorization: `Bearer ${TOKEN}` });
    for (const secret of SECRETS) expect(await ok.clone().text()).not.toContain(secret);
    const log = lines.join("\n");
    expect(log).toContain("auth: rejected");
    for (const secret of [...SECRETS, presented]) expect(log).not.toContain(secret);
  });
});

/** Runs the Worker with env overrides and an ExecutionContext of our choosing. */
async function fetchWith(
  overrides: Partial<Env>,
  init: { headers?: Record<string, string>; access?: { aud: string } } = {},
): Promise<Response> {
  const base = createExecutionContext();
  const ctx = {
    waitUntil: (p: Promise<unknown>) => base.waitUntil(p),
    passThroughOnException: () => {},
    props: {},
    ...(init.access
      ? { access: { aud: init.access.aud, getIdentity: async () => ({ email: "a@example.com" }) } }
      : {}),
  } as unknown as ExecutionContext;
  const request = new Request(`${HOST}/mcp`, {
    method: "POST",
    headers: { ...MCP_HEADERS, ...init.headers },
    body: LIST_TOOLS,
  });
  return app.fetch(request, { ...env, ...overrides }, ctx);
}

describe("configuration", () => {
  it("fails closed when no token is configured", async () => {
    const lines = captureConsole();
    await expect401(await fetchWith({ MCP_AUTH_TOKENS: "" }), false);
    await expect401(
      await fetchWith({ MCP_AUTH_TOKENS: " , \n" }, { headers: { Authorization: "Bearer " } }),
      true,
    );
    expect(lines.join("\n")).toContain("no credentials configured");
  });

  it("ignores configured tokens shorter than the minimum, without logging them", async () => {
    const short = "a".repeat(MIN_TOKEN_LENGTH - 1);
    const lines = captureConsole();
    await expect401(
      await fetchWith(
        { MCP_AUTH_TOKENS: short },
        { headers: { Authorization: `Bearer ${short}` } },
      ),
      true,
    );
    expect(lines.join("\n")).not.toContain(short);
    expect(configuredTokens(`${short},${TOKEN}`)).toEqual({ tokens: [TOKEN], ignored: 1 });
  });

  it("splits the token list on commas and whitespace", () => {
    expect(configuredTokens(` ${TOKEN},\n${NEXT_TOKEN}  `).tokens).toEqual([TOKEN, NEXT_TOKEN]);
    expect(configuredTokens(undefined)).toEqual({ tokens: [], ignored: 0 });
  });
});

describe("Cloudflare Access (off by default)", () => {
  it("ignores ctx.access while ACCESS_AUD is unset", async () => {
    await expect401(await fetchWith({ MCP_AUTH_TOKENS: "" }, { access: { aud: "aud-1" } }), false);
  });

  it("accepts a request Access authenticated for the configured audience", async () => {
    const res = await fetchWith(
      { MCP_AUTH_TOKENS: "", ACCESS_AUD: "aud-1" },
      { access: { aud: "aud-1" } },
    );
    expect(res.status).toBe(200);
  });

  it("refuses an Access identity for another audience", async () => {
    await expect401(
      await fetchWith({ MCP_AUTH_TOKENS: "", ACCESS_AUD: "aud-1" }, { access: { aud: "aud-2" } }),
      true,
    );
  });

  it("never trusts Cf-Access headers sent by the client", async () => {
    await expect401(
      await fetchWith(
        { MCP_AUTH_TOKENS: "", ACCESS_AUD: "aud-1" },
        {
          headers: {
            "Cf-Access-Jwt-Assertion": "eyJhbGciOiJub25lIn0.eyJhdWQiOiJhdWQtMSJ9.",
            "Cf-Access-Authenticated-User-Email": "a@example.com",
          },
        },
      ),
      false,
    );
  });

  it("still accepts Bearer tokens when Access is enabled", async () => {
    const res = await fetchWith(
      { ACCESS_AUD: "aud-1" },
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    );
    expect(res.status).toBe(200);
  });
});

describe("matchToken", () => {
  const tokens = [TOKEN, NEXT_TOKEN, "tok-third-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"];

  it("returns the position of the matching token, or -1", async () => {
    expect(await matchToken(TOKEN, tokens)).toBe(0);
    expect(await matchToken(NEXT_TOKEN, tokens)).toBe(1);
    expect(await matchToken("nope", tokens)).toBe(-1);
    expect(await matchToken(TOKEN, [])).toBe(-1);
  });

  it("compares digests in constant time against every configured token", async () => {
    const spy = vi.spyOn(crypto.subtle, "timingSafeEqual");
    for (const presented of [TOKEN, NEXT_TOKEN, "nope", `${TOKEN}${TOKEN}`]) {
      spy.mockClear();
      await matchToken(presented, tokens);
      // One comparison per configured token, whether and wherever it matches.
      expect(spy).toHaveBeenCalledTimes(tokens.length);
      // Fixed-length SHA-256 digests, so the token length cannot short-circuit the compare.
      for (const [a, b] of spy.mock.calls) {
        expect((a as ArrayBuffer).byteLength).toBe(32);
        expect((b as ArrayBuffer).byteLength).toBe(32);
      }
    }
  });
});
