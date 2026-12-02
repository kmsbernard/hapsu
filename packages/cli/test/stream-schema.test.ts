import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CloudflareApi } from "../src/cf/api.ts";
import { repoSource } from "../src/cf/source.ts";
import { requireMatchingStreamSchemas } from "../src/cf/stream-schema.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN } from "./fake-cloudflare.ts";

const temp = mkdtempSync(join(tmpdir(), "hapsu-stream-schema-test-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe("upgrade source schema validation", () => {
  it.each([
    ["missing file", undefined],
    ["invalid JSON", "not JSON with sensitive file contents"],
    ["missing schema", "null"],
    ["empty fields", '{"fields":[]}'],
    ["unsupported field", '{"fields":[{"name":"x","type":"future-type"}]}'],
  ])("refuses %s before accessing Cloudflare", async (name, contents) => {
    const path = join(temp, `${name}.json`);
    if (contents !== undefined) writeFileSync(path, contents);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const source = {
      ...repoSource(resolve(import.meta.dirname, "../../..")),
      schemaFile: () => path,
    };
    const validation = requireMatchingStreamSchemas(
      new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, fetch),
      source,
      {
        events: "e".repeat(32),
        identity_edges: "f".repeat(32),
      },
    );
    await expect(validation).rejects.toThrow(
      /^Cannot verify events schema from repo deployment assets/,
    );
    await expect(validation).rejects.not.toThrow("sensitive file contents");
    expect(fetch).not.toHaveBeenCalled();
  });
});
