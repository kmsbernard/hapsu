import { fetchWithDeadline } from "./clients.ts";
import type { E2eContext, InstanceInfo } from "./context.ts";
import { scrubCliTail } from "./redact.ts";
import { parseJsonObject } from "./stage-utils.ts";

const APPS = ["ingest", "mcp", "jobs"];

/**
 * `hapsu upgrade` on the run's own disposable instance (issue #372): redeploys all three Workers
 * in place from the same checkout, which verifies each deployment and the public /healthz. Then
 * the run's MCP token and write key must still work, so the upgrade kept the secrets and the
 * write-key variable. The TTL and GDPR stages that follow run on the upgraded jobs Worker. Runs
 * only on the instance this run created and tears down; never on a long-lived or protected one.
 */
export async function stageUpgrade(ctx: E2eContext): Promise<boolean> {
  const { config, deps, cliEnv, redactor, runStage, runId } = ctx;
  const active = ctx.info as InstanceInfo;
  return runStage(
    "cf_upgrade",
    "Upgrade the instance in place; it stays healthy",
    async (checks) => {
      const res = await deps.cli(
        ["upgrade", "--name", active.instance, "--account-id", config.accountId, "--json"],
        { cwd: config.repoRoot, env: cliEnv, timeoutMs: 900_000 },
      );
      const parsed = parseJsonObject(res.stdout);
      const same = (v: unknown) => JSON.stringify(v) === JSON.stringify(APPS);
      checks.push({
        name: "upgrade_exit_zero",
        ok: res.code === 0 && parsed?.ok === true,
        detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}`,
      });
      checks.push({
        name: "upgrade_all_workers_verified",
        ok: same(parsed?.deployed) && same(parsed?.verified),
      });
      if (res.code !== 0 && res.stderr.trim()) {
        // Scrub before joining lines, so a credential wrapped over lines is wiped whole.
        const tail = scrubCliTail(res.stderr, redactor, 4).split("\n").join(" | ");
        checks.push({ name: "upgrade_error_detail", ok: false, detail: tail });
      }

      const mcp = await fetchWithDeadline(deps.fetch, active.mcpUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${active.mcpToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      await mcp.body?.cancel();
      checks.push({
        name: "mcp_token_still_200",
        ok: mcp.status === 200,
        detail: `HTTP ${mcp.status}`,
      });

      const ingest = await fetchWithDeadline(
        deps.fetch,
        `${active.ingestUrl.replace(/\/$/, "")}/v1/batch`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            writeKey: active.writeKey,
            batch: [
              {
                type: "track",
                event: "e2e_upgrade_check",
                anonymousId: `e2e-upgrade-${runId}`,
                messageId: `e2e-${runId}-upgrade-1`,
                timestamp: deps.now().toISOString(),
              },
            ],
          }),
        },
      );
      const body = (await ingest.json().catch(() => null)) as Record<string, unknown> | null;
      checks.push({
        name: "write_key_still_accepted",
        ok: ingest.status === 200 && body?.success === true,
        detail: `HTTP ${ingest.status}`,
      });
      return undefined;
    },
  );
}
