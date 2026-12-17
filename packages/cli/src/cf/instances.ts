/**
 * `hapsu instances` (issue #335): lists the Hapsu instances of one Cloudflare account, read-only.
 * The account is the source of truth (no local list is kept): the same discovery as the
 * instance picker (discovery.ts), Workers carrying the `HAPSU_INSTANCE` marker plus
 * `hapsu-<label>` buckets. "complete" means the three Workers and the bucket exist, not that
 * they are healthy (that is `hapsu status`). A bucket-only candidate is listed and labelled
 * unverified, as the picker does. The full account id is never printed.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import { CloudflareApi } from "./api.ts";
import { formatShortAccountId } from "./auth-resolver.ts";
import type { Tokens } from "./context.ts";
import { describeInstanceHint, discoverAccountInstances } from "./discovery.ts";

export interface InstancesOptions {
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly accountName?: string;
  readonly defaultInstance?: string;
  readonly json: boolean;
}

export async function runInstances(o: InstancesOptions, rawIo: Io): Promise<number> {
  const redactor = new Redactor({
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    analytics: o.tokens.analytics,
    account: o.accountId,
  });
  const io = redactor.wrap(rawIo);
  const short = formatShortAccountId(o.accountId);
  try {
    const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, {
      sleep: rawIo.sleep,
      now: () => rawIo.now().getTime(),
    });
    const found = await discoverAccountInstances(api, { strict: true });
    const rows = found.map((c) => ({ ...c, default: c.name === o.defaultInstance }));
    if (o.json) {
      io.stdout(
        `${JSON.stringify({ ok: true, account_id_short: short, instances: rows }, null, 2)}\n`,
      );
      return EXIT_OK;
    }
    const account = o.accountName ? `${o.accountName} (${short})` : `account ${short}`;
    if (rows.length === 0) {
      io.stdout(`No Hapsu instances in ${account}. Create one: hapsu init\n`);
      return EXIT_OK;
    }
    const states = rows.map((r) => {
      const hint = describeInstanceHint(r, r.default);
      return r.partial ? (hint ?? "partial") : hint ? `complete · ${hint}` : "complete";
    });
    const width = Math.max(4, ...rows.map((r) => r.name.length));
    io.stdout(
      [
        `Hapsu instances in ${account}:`,
        `  ${"NAME".padEnd(width)}  STATE`,
        ...rows.map((r, i) => `  ${r.name.padEnd(width)}  ${states[i]}`),
        "Inspect one: hapsu status --name <instance>",
      ].join("\n") + "\n",
    );
    return EXIT_OK;
  } catch (err) {
    const message = redactor.scrub(err instanceof Error ? err.message : String(err));
    if (o.json) io.stdout(`${JSON.stringify({ ok: false, error: message })}\n`);
    io.stderr(`hapsu instances failed: ${message}\n`);
    return EXIT_FAILED;
  }
}
