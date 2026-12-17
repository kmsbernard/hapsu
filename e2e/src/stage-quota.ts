import { fetchWithDeadline } from "./clients.ts";
import type { E2eContext, InstanceInfo } from "./context.ts";
import { parseJsonObject, toNumber } from "./stage-utils.ts";

/**
 * `hapsu quota set` on the run's own disposable instance (issue #332): raise the hourly budget
 * by 1 GB, then the write key must still be listed and still accepted. Runs only on the
 * instance this run created and tears down; never on a long-lived or protected one.
 */
export async function stageQuota(ctx: E2eContext): Promise<boolean> {
  const { config, deps, cliEnv, runStage, runId } = ctx;
  const active = ctx.info as InstanceInfo;
  const cli = (args: string[]) =>
    deps.cli([...args, "--name", active.instance, "--account-id", config.accountId, "--json"], {
      cwd: config.repoRoot,
      env: cliEnv,
      timeoutMs: 120_000,
    });
  return runStage("quota_keys", "Raise the hourly quota; key still works", async (checks) => {
    const show = await cli(["quota", "show"]);
    const current = toNumber(parseJsonObject(show.stdout)?.hourly_bytes);
    checks.push({
      name: "quota_show",
      ok: show.code === 0 && current !== null,
      detail: `exit=${show.code}`,
    });
    if (current === null) return undefined;

    const target = current + 1_000_000_000;
    const set = await cli(["quota", "set", "--quota-hourly", String(target)]);
    const setJson = parseJsonObject(set.stdout);
    const after = toNumber((setJson?.after as Record<string, unknown> | undefined)?.hourly_bytes);
    checks.push({
      name: "quota_set_raised_hourly",
      ok: set.code === 0 && setJson?.ok === true && after === target,
      detail: `exit=${set.code}`,
    });

    const list = await cli(["keys", "list"]);
    const keys = parseJsonObject(list.stdout)?.keys;
    checks.push({
      name: "keys_list_still_has_key",
      ok:
        list.code === 0 &&
        Array.isArray(keys) &&
        keys.some((k) => (k as { key?: unknown }).key === active.writeKey),
      detail: `exit=${list.code}`,
    });

    const res = await fetchWithDeadline(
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
              event: "e2e_quota_check",
              anonymousId: `e2e-quota-${runId}`,
              messageId: `e2e-${runId}-quota-1`,
              timestamp: deps.now().toISOString(),
            },
          ],
        }),
      },
    );
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    checks.push({
      name: "event_still_accepted",
      ok: res.status === 200 && body?.success === true,
      detail: `HTTP ${res.status}`,
    });
    return { hourly_bytes_before: current, hourly_bytes_after: after };
  });
}
