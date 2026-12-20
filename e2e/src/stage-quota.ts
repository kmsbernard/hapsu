import { type CliResult, fetchWithDeadline } from "./clients.ts";
import type { E2eContext, InstanceInfo } from "./context.ts";
import { type Redactor, scrubCliTail } from "./redact.ts";
import { parseJsonObject, toNumber } from "./stage-utils.ts";

/** The CLI's class-mismatch refusal (packages/cli/src/cf/write-keys.ts), kept whole when present. */
const CLASS_MISMATCH_RE =
  /has Durable Object classes \[[^\]\n]*\], but this CLI's ingest config declares \[[^\]\n]*\]/;

/**
 * A failed CLI call's reason for the check detail (#397), from the `--json` `error` string, else
 * the stderr. The HTTP status, the Cloudflare code (`HTTP 403 (10000 ...`, cf/api.ts apiError)
 * and the class-mismatch sentence always come first; then a bounded tail of the rest, cut at
 * the first `{`, `[` or escaped quote so no serialized payload is ever kept. All of it goes
 * through the strict CLI scrubber (#114). Empty when there is no text.
 */
function cliFailureReason(res: CliResult, redactor: Redactor): string {
  const error = parseJsonObject(res.stdout)?.error;
  const raw = typeof error === "string" && error.trim() ? error : res.stderr.trim();
  if (!raw) return "";
  const status = /\bHTTP (\d{3})\b/.exec(raw)?.[1];
  const code = /\bHTTP \d{3} \((\d{3,6})\b/.exec(raw)?.[1];
  const mismatch = CLASS_MISMATCH_RE.exec(raw)?.[0];
  const cut = raw.search(/[{[]|\\"/);
  const rest = (cut >= 0 ? raw.slice(0, cut) : raw).trim();
  const parts = [
    status && `HTTP ${status}`,
    code && `code ${code}`,
    mismatch && scrubCliTail(mismatch, redactor, 1, 400),
    rest && scrubCliTail(rest, redactor, 3, 300).replace(/\n/g, " | "),
  ].filter(Boolean);
  return parts.length > 0 ? `: ${parts.join("; ")}` : "";
}

/**
 * `hapsu quota set` on the run's own disposable instance (issue #332): raise the hourly budget
 * by 1 GB, then the write key must still be listed and still accepted. Runs only on the
 * instance this run created and tears down; never on a long-lived or protected one.
 */
export async function stageQuota(ctx: E2eContext): Promise<boolean> {
  const { config, deps, cliEnv, runStage, runId, redactor } = ctx;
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
    const set = await cli(["quota", "set", "--hourly", String(target)]);
    const setJson = parseJsonObject(set.stdout);
    const after = toNumber((setJson?.after as Record<string, unknown> | undefined)?.hourly_bytes);
    const setOk = set.code === 0 && setJson?.ok === true && after === target;
    checks.push({
      name: "quota_set_raised_hourly",
      ok: setOk,
      detail: `exit=${set.code}${setOk ? "" : cliFailureReason(set, redactor)}`,
    });

    const list = await cli(["keys", "list"]);
    const keys = parseJsonObject(list.stdout)?.keys;
    const listOk =
      list.code === 0 &&
      Array.isArray(keys) &&
      keys.some((k) => (k as { key?: unknown }).key === active.writeKey);
    checks.push({
      name: "keys_list_still_has_key",
      ok: listOk,
      detail: `exit=${list.code}${listOk ? "" : cliFailureReason(list, redactor)}`,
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
