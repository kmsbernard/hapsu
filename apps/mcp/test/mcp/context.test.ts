import { describe, expect, it } from "vitest";
import { DEFAULT_NAMESPACE, toolContextFromEnv } from "../../src/mcp/context.ts";
import { BasinSqlClient } from "../../src/sql/basin.ts";
import { DEFAULT_MAX_SCAN_BYTES } from "../../src/sql/guarded.ts";
import { createToolRegistry } from "../../src/tools/index.ts";

const SECRETS = { BASIN_ACCOUNT_ID: "acc", BASIN_BUCKET: "bucket", BASIN_SQL_TOKEN: "secret-xyz" };

describe("toolContextFromEnv", () => {
  it("builds the Basin engine from secrets and reads the vars", () => {
    const ctx = toolContextFromEnv({
      ...SECRETS,
      HAPSU_NAMESPACE: "analytics",
      DEFAULT_PROJECT_ID: "app-1",
      MAX_SCAN_BYTES: "1024",
    });
    expect(ctx.engine).toBeInstanceOf(BasinSqlClient);
    expect(ctx.namespace).toBe("analytics");
    expect(ctx.defaultProjectId).toBe("app-1");
    expect(ctx.maxScanBytes).toBe(1024);
  });

  it("defaults the namespace, every project and the scan limit", () => {
    const ctx = toolContextFromEnv({ ...SECRETS, DEFAULT_PROJECT_ID: " " });
    expect(ctx.namespace).toBe(DEFAULT_NAMESPACE);
    expect(ctx.defaultProjectId).toBeUndefined();
    expect(ctx.maxScanBytes).toBe(DEFAULT_MAX_SCAN_BYTES);
  });

  it("still answers get_schema without Basin secrets, and reports queries as misconfigured", async () => {
    const registry = createToolRegistry();
    const ctx = toolContextFromEnv({ BASIN_SQL_TOKEN: "secret-xyz" });
    expect((await registry.call("get_schema", {}, ctx)).ok).toBe(true);
    const res = await registry.call("list_events", {}, ctx);
    if (res.ok) throw new Error("expected failure");
    expect(res.error.code).toBe("auth");
    expect(res.error.message).toContain("BASIN_ACCOUNT_ID");
    expect(res.error.hint).toContain("operator");
    expect(JSON.stringify(res)).not.toContain("secret-xyz");
  });
});
