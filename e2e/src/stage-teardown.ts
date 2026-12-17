import { join } from "node:path";
import {
  catalogRecordLeft,
  createNodeCliRunner,
  listInstanceResources,
  listRegistryImages,
} from "./clients.ts";
import { type E2eContext, skippedStage } from "./context.ts";
import { parseJsonObject } from "./stage-utils.ts";

export async function stageTeardown(ctx: E2eContext): Promise<void> {
  const { config, deps, runId, startedAt, redactor, cliEnv, stages, persistState, runStage } = ctx;
  if (ctx.instanceName) {
    const targetInstance = ctx.instanceName;
    await runStage("cf_teardown", "Tear down disposable instance", async (checks) => {
      const teardownArgs = [
        "teardown",
        "--name",
        targetInstance,
        "--account-id",
        config.accountId,
        "--yes",
        "--json",
      ];
      let res = await deps.cli(teardownArgs, {
        cwd: config.repoRoot,
        env: cliEnv,
        timeoutMs: 300_000,
      });
      let parsed = parseJsonObject(res.stdout);
      let attempts = 1;
      // Retry a failed CLI invocation once before independent post-listing verification.
      // This also covers failures after the shared API retry budget is exhausted.
      if (res.code !== 0 && parsed === null) {
        attempts++;
        await deps.sleep(3_000);
        res = await deps.cli(teardownArgs, {
          cwd: config.repoRoot,
          env: cliEnv,
          timeoutMs: 300_000,
        });
        parsed = parseJsonObject(res.stdout);
      }

      const stderrTail = res.stderr.trim()
        ? redactor.scrubText(res.stderr.trim().split("\n").slice(-4).join(" | "))
        : undefined;
      const reportedLeftovers = Array.isArray(parsed?.leftovers)
        ? parsed.leftovers.map((item) => redactor.scrubText(String(item)))
        : null;

      const cliClean =
        res.code === 0 &&
        parsed?.ok === true &&
        (!Array.isArray(parsed?.verificationErrors) || parsed.verificationErrors.length === 0) &&
        reportedLeftovers !== null &&
        reportedLeftovers.length === 0;

      let postListingVerified = false;
      let postListingError: string | undefined;
      let finalLeftovers: string[] = reportedLeftovers ?? [];
      let verifiedClean = cliClean;

      if (!cliClean && (reportedLeftovers === null || reportedLeftovers.length === 0)) {
        // Teardown exited non-zero without reporting leftovers (for example, `discover()`
        // hit a transient `/workers/subdomain` error when zero resources existed). Verify
        // directly against Cloudflare's resource listings whether anything actually remains.
        try {
          const listed = await listInstanceResources(
            deps.fetch,
            config.accountId,
            config.apiToken,
            targetInstance,
            deps.sleep,
            redactor,
          );
          const images = await listRegistryImages(
            deps.wrangler ??
              createNodeCliRunner(join(config.repoRoot, "node_modules/wrangler/bin/wrangler.js")),
            targetInstance,
            { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
          );
          postListingVerified = true;
          finalLeftovers = [...listed, ...images].map((item) => redactor.scrubText(item));
          verifiedClean = finalLeftovers.length === 0;
        } catch (err) {
          postListingError = redactor.scrubText(err instanceof Error ? err.message : String(err));
          verifiedClean = false;
        }
      }

      ctx.leftovers = finalLeftovers;

      if (cliClean) {
        checks.push({
          name: "cf_teardown_exit_zero",
          ok: true,
          detail: `exit=${res.code}, ok=true`,
        });
        checks.push({
          name: "no_leftover_resources",
          ok: true,
          detail: "leftovers=0",
        });
      } else if (postListingVerified && finalLeftovers.length === 0) {
        checks.push({
          name: "cf_teardown_verified_empty",
          ok: true,
          detail: `teardown exit=${res.code}, ok=${String(parsed?.ok ?? false)}, post_listing=0 resources${stderrTail ? ` (${stderrTail})` : ""}`,
        });
        checks.push({
          name: "no_leftover_resources",
          ok: true,
          detail: "leftovers=0 (verified by post-listing)",
        });
      } else {
        checks.push({
          name: "cf_teardown_exit_zero",
          ok: false,
          detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}${stderrTail ? ` (${stderrTail})` : ""}`,
        });
        const leftoversKnown =
          postListingVerified || (reportedLeftovers !== null && reportedLeftovers.length > 0);
        checks.push({
          name: "no_leftover_resources",
          ok: leftoversKnown && finalLeftovers.length === 0,
          detail: leftoversKnown
            ? `leftovers=${finalLeftovers.length}`
            : `unverified (${postListingError ?? "no JSON output"})`,
        });
      }

      // Issue #351: teardown deletes the bucket's R2 Data Catalog record too. Confirm with a
      // read-only GET on this run's own instance that the record is gone.
      let catalogRecord: string | null | undefined;
      if (verifiedClean) {
        try {
          catalogRecord = await catalogRecordLeft(
            deps.fetch,
            config.accountId,
            config.apiToken,
            targetInstance,
            deps.sleep,
            redactor,
          );
          checks.push({
            name: "catalog_record_removed",
            ok: catalogRecord === null,
            detail:
              catalogRecord === null
                ? "GET r2-catalog/<bucket>: no record"
                : `record still there (status ${catalogRecord})`,
          });
        } catch (err) {
          checks.push({
            name: "catalog_record_removed",
            ok: false,
            detail: `unverified (${redactor.scrubText(err instanceof Error ? err.message : String(err))})`,
          });
        }
      }

      if (config.statePath) {
        if (verifiedClean) {
          deps.stateStore.remove(config.statePath);
        } else {
          // Keep the instance name so a CI fallback step can retry teardown.
          persistState({
            instance: targetInstance,
            run_id: runId,
            created_at: startedAt.toISOString(),
          });
        }
      }

      return {
        instance: targetInstance,
        attempts,
        teardown_exit_code: res.code,
        deleted_count: Array.isArray(parsed?.deleted) ? parsed.deleted.length : undefined,
        leftovers_count: finalLeftovers.length,
        post_listing_verified: postListingVerified || undefined,
        verificationErrors: postListingVerified
          ? []
          : [
              ...(Array.isArray(parsed?.verificationErrors)
                ? parsed.verificationErrors.map((error) => redactor.scrubText(String(error)))
                : []),
              ...(postListingError ? [postListingError] : []),
            ],
        teardown_total_seconds:
          typeof parsed?.total_seconds === "number" ? parsed.total_seconds : undefined,
      };
    });
  } else {
    stages.push(
      skippedStage("cf_teardown", "Tear down disposable instance", "no instance was created"),
    );
  }
}
