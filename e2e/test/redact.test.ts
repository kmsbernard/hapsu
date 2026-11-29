import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.ts";

describe("Redactor", () => {
  it("redacts API token, account ID, write key (raw + Basic), and MCP token", () => {
    const apiToken = "cf_token_super_secret_value_123456";
    const accountId = "0123456789abcdef0123456789abcdef";
    const writeKey = "hk_11223344556677889900aabbccddeeff00112233";
    const mcpToken = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
    const basicHeader = Buffer.from(`${writeKey}:`).toString("base64");

    const r = new Redactor({
      "cf-api-token": apiToken,
      "cf-account-id": accountId,
    });
    r.addWriteKey(writeKey);
    r.add("mcp-token", mcpToken);

    const payload = {
      error: `GET https://api.cloudflare.com/client/v4/accounts/${accountId}/workflows failed with token ${apiToken}`,
      nested: [
        { header: `Authorization: Bearer ${mcpToken}` },
        { auth: `Basic ${basicHeader}` },
        { key: writeKey },
        { r2: `https://${accountId}.r2.cloudflarestorage.com/bucket` },
      ],
    };

    const scrubbed = r.scrubValue(payload);
    const serialized = JSON.stringify(scrubbed);

    expect(serialized).not.toContain(apiToken);
    expect(serialized).not.toContain(accountId);
    expect(serialized).not.toContain(writeKey);
    expect(serialized).not.toContain(basicHeader);
    expect(serialized).not.toContain(mcpToken);
    expect(scrubbed.error).toContain("<cf-account-id>");
    expect(scrubbed.error).toContain("<cf-api-token>");
  });

  it("applies regex fallbacks for unregistered tokens, account paths, and auth headers", () => {
    const r = new Redactor();
    const raw = [
      "https://api.cloudflare.com/client/v4/accounts/deadbeefdeadbeefdeadbeefdeadbeef/r2",
      "https://deadbeefdeadbeefdeadbeefdeadbeef.r2.cloudflarestorage.com/hapsu",
      "key=hk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "Authorization: Bearer some_unregistered_bearer_token_987654321",
      "Authorization: Basic dW5yZWdpc3RlcmVkX2Jhc2ljX3Rva2VuOg==",
    ].join("\n");

    const out = r.scrubText(raw);
    expect(out).not.toContain("deadbeefdeadbeefdeadbeefdeadbeef");
    expect(out).not.toContain("hk_aaaa");
    expect(out).not.toContain("some_unregistered_bearer_token");
    expect(out).not.toContain("dW5yZWdpc3RlcmVk");
    expect(out).toContain("accounts/<account-id>");
    expect(out).toContain("https://<account-id>.r2.cloudflarestorage.com");
    expect(out).toContain("Bearer <redacted>");
    expect(out).toContain("Basic <redacted>");
  });

  it("ignores undefined and very short values so ordinary words are untouched", () => {
    const r = new Redactor({ short: "abc", empty: "", missing: undefined });
    expect(r.scrubText("abc def")).toBe("abc def");
  });
});
