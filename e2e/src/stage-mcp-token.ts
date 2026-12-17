import { fetchWithDeadline } from "./clients.ts";
import { type E2eContext, type InstanceInfo, skipFrom } from "./context.ts";
import { parseJsonObject } from "./stage-utils.ts";

/** How long a rotated secret may take to reach every edge isolate. */
const PROPAGATION_MS = 120_000;
const POLL_MS = 5_000;

async function toolsListStatus(ctx: E2eContext, mcpUrl: string, token: string): Promise<number> {
  const res = await fetchWithDeadline(ctx.deps.fetch, mcpUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  await res.body?.cancel();
  return res.status;
}

/** Polls until `token` answers `want`; returns the last status seen. */
async function waitForStatus(
  ctx: E2eContext,
  mcpUrl: string,
  token: string,
  want: number,
): Promise<number> {
  const deadline = ctx.deps.now().getTime() + PROPAGATION_MS;
  for (;;) {
    const status = await toolsListStatus(ctx, mcpUrl, token).catch(() => 0);
    if (status === want || ctx.deps.now().getTime() >= deadline) return status;
    await ctx.deps.sleep(POLL_MS);
  }
}

/**
 * `hapsu mcp-token rotate` on the run's own disposable instance (issue #328): the new token gets
 * 200 on tools/list and the old one 401. Every later stage uses the new token.
 */
export async function stageMcpTokenRotate(ctx: E2eContext): Promise<boolean> {
  const { config, deps, redactor, cliEnv, runStage } = ctx;
  const active = ctx.info as InstanceInfo;
  const ok = await runStage(
    "mcp_token_rotate",
    "Rotate the MCP token with the CLI",
    async (checks) => {
      const res = await deps.cli(
        [
          "mcp-token",
          "rotate",
          "--name",
          active.instance,
          "--account-id",
          config.accountId,
          "--yes",
          "--json",
        ],
        { cwd: config.repoRoot, env: cliEnv, timeoutMs: 300_000 },
      );
      const parsed = parseJsonObject(res.stdout);
      const token = typeof parsed?.mcp_token === "string" ? parsed.mcp_token : null;
      if (token) redactor.add("mcp-token", token);
      checks.push({
        name: "rotate_exit_zero",
        ok: res.code === 0 && parsed?.ok === true && parsed?.replaced === true,
        detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}`,
      });
      checks.push({ name: "rotate_verified", ok: parsed?.verified === true });
      const fresh = token !== null && token.length >= 32 && token !== active.mcpToken;
      checks.push({ name: "new_token_returned", ok: fresh });
      if (!fresh || token === null) {
        if (res.stderr.trim()) {
          const tail = res.stderr.trim().split("\n").slice(-4).join(" | ");
          checks.push({ name: "rotate_error_detail", ok: false, detail: redactor.scrubText(tail) });
        }
        return undefined;
      }
      const started = deps.now().getTime();
      const newStatus = await waitForStatus(ctx, active.mcpUrl, token, 200);
      checks.push({ name: "new_token_200", ok: newStatus === 200, detail: `HTTP ${newStatus}` });
      const oldStatus = await waitForStatus(ctx, active.mcpUrl, active.mcpToken, 401);
      checks.push({ name: "old_token_401", ok: oldStatus === 401, detail: `HTTP ${oldStatus}` });
      // Every later stage uses the new token.
      ctx.info = { ...active, mcpToken: token };
      return { cutover_ms: Math.max(0, deps.now().getTime() - started) };
    },
  );
  if (!ok) skipFrom(ctx, "ingest", "skipped because mcp_token_rotate failed");
  return ok;
}
