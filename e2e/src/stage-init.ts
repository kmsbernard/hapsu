import { E2E_INSTANCE_RE, extractInitInstanceName } from "./clients.ts";
import { type E2eContext, skipFrom } from "./context.ts";
import { parseJsonObject } from "./stage-utils.ts";

export async function stageInit(ctx: E2eContext): Promise<boolean> {
  const { config, deps, runId, redactor, say, cliEnv, persistState, runStage } = ctx;
  const ok = await runStage("cf_init", "Provision disposable instance", async (checks) => {
    let stderrBuf = "";
    const res = await deps.cli(
      [
        "init",
        "--disposable",
        "--label",
        "e2e",
        "--single-token",
        "--project",
        config.project,
        "--account-id",
        config.accountId,
        "--json",
      ],
      {
        cwd: config.repoRoot,
        env: cliEnv,
        timeoutMs: 900_000,
        onStderrChunk(chunk) {
          stderrBuf += chunk;
          if (!ctx.instanceName) {
            const found = extractInitInstanceName(stderrBuf);
            if (found) {
              ctx.instanceName = found;
              say(`captured disposable instance name: ${found}`);
              persistState({
                instance: found,
                run_id: runId,
                created_at: deps.now().toISOString(),
              });
            }
          }
        },
      },
    );

    const parsed = parseJsonObject(res.stdout);
    const parsedInstance = typeof parsed?.instance === "string" ? parsed.instance : null;
    if (parsedInstance && E2E_INSTANCE_RE.test(parsedInstance) && !ctx.instanceName) {
      ctx.instanceName = parsedInstance;
      persistState({
        instance: parsedInstance,
        run_id: runId,
        created_at: deps.now().toISOString(),
      });
    }

    const creds = parsed?.credentials as { write_key?: unknown; mcp_token?: unknown } | undefined;
    const urls = parsed?.urls as { ingest?: unknown; mcp?: unknown } | undefined;
    if (typeof creds?.write_key === "string") redactor.addWriteKey(creds.write_key);
    if (typeof creds?.mcp_token === "string") redactor.add("mcp-token", creds.mcp_token);

    const resolvedInstance = parsedInstance ?? ctx.instanceName;
    checks.push({
      name: "cf_init_exit_zero",
      ok: res.code === 0 && parsed?.ok === true,
      detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}`,
    });
    checks.push({
      name: "disposable_instance_name",
      ok: resolvedInstance !== null && E2E_INSTANCE_RE.test(resolvedInstance),
      detail: resolvedInstance ?? "missing",
    });
    const hasUrls =
      typeof urls?.ingest === "string" &&
      urls.ingest.startsWith("https://") &&
      typeof urls?.mcp === "string" &&
      urls.mcp.startsWith("https://");
    checks.push({ name: "worker_urls_returned", ok: hasUrls });
    const hasCreds =
      typeof creds?.write_key === "string" &&
      creds.write_key.length > 0 &&
      typeof creds?.mcp_token === "string" &&
      creds.mcp_token.length > 0;
    checks.push({ name: "credentials_returned", ok: hasCreds });

    if (res.code === 0 && parsed?.ok === true && parsedInstance && hasUrls && hasCreds) {
      ctx.info = {
        instance: parsedInstance,
        project: config.project,
        ingestUrl: urls.ingest as string,
        mcpUrl: urls.mcp as string,
        writeKey: creds.write_key as string,
        mcpToken: creds.mcp_token as string,
      };
      persistState({
        instance: ctx.info.instance,
        run_id: runId,
        created_at: deps.now().toISOString(),
      });
    } else if (res.stderr.trim()) {
      const tail = res.stderr.trim().split("\n").slice(-6).join(" | ");
      checks.push({
        name: "cf_init_error_detail",
        ok: false,
        detail: redactor.scrubText(tail),
      });
    }

    return {
      instance: resolvedInstance,
      init_total_seconds:
        typeof parsed?.total_seconds === "number" ? parsed.total_seconds : undefined,
      failed_step: typeof parsed?.failed_step === "string" ? parsed.failed_step : undefined,
    };
  });

  if (!ok || !ctx.info) {
    skipFrom(ctx, "mcp_token_rotate", "skipped because cf_init failed");
    return false;
  }
  return true;
}
