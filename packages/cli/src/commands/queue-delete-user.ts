import { parseArgs } from "node:util";
import { missingError, resolveTarget, resolveToken } from "../config.ts";
import { checkId, showId } from "../gdpr/ids.ts";
import {
  type AddResult,
  addRequest,
  type CancelResult,
  cancelRequest,
  type Listing,
  listRequests,
} from "../gdpr/ops.ts";
import {
  DEFAULT_GDPR_PREFIX,
  type DeleteRequest,
  formatRequestedAt,
  newRequestId,
  QUEUE_KEY,
  QueueFormatError,
} from "../gdpr/queue.ts";
import { eligibleThrough, isoSeconds, nextWeeklyRun, WEEKLY_CRON } from "../gdpr/schedule.ts";
import { type ObjectStore, R2Store, r2CredentialsFromToken, StoreError } from "../gdpr/store.ts";
import { EXIT_FAILED, EXIT_OK, type Io, redacting, UsageError } from "../io.ts";
import { table } from "../text.ts";

export const QUEUE_HELP = `Usage:
  hapsu queue-delete-user <user-id> --project <project-id> [--yes] [--dry-run]
  hapsu queue-delete-user --list [--project <project-id>]
  hapsu queue-delete-user --cancel <request-id> [--dry-run]

Queues a GDPR deletion of one user's events and identity edges. The weekly hapsu-jobs run
deletes every queued user in one batch. Deletion cannot be undone.

The request goes to ${DEFAULT_GDPR_PREFIX}${QUEUE_KEY} in your data bucket (the queue the job
reads), written with conditional PUTs so concurrent writers never lose a request.

Arguments:
  <user-id>              The user ID exactly as your app sent it (events.user_id). Case,
                         leading zeros and characters matter. Put -- before an ID that
                         starts with "-".

Options:
  -p, --project <id>     Project the user's events carry (required to queue).
  -y, --yes              Do not ask for confirmation (for scripts).
      --dry-run          Show the queue file that would be written; write nothing.
      --list             Show queued requests and the batch the job is running.
      --cancel <id>      Remove a queued request that the job has not claimed yet.
      --json             Print one JSON object instead of text.
      --account-id <id>  Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).
      --bucket <name>    R2 data bucket (or HAPSU_BUCKET).
      --prefix <prefix>  Queue location in the bucket (or HAPSU_GDPR_PREFIX;
                         default ${DEFAULT_GDPR_PREFIX}).
  -h, --help             Show this help.

Credentials (environment only):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN       API token with R2 read and write on the bucket;
                                            S3 credentials are derived from it.
  HAPSU_R2_ACCESS_KEY_ID + HAPSU_R2_SECRET_ACCESS_KEY
                                            R2 S3 keys, used instead of the token if set.

Exit status: 0 done, 1 refused or failed (duplicate, claimed, invalid queue), 2 usage or
configuration error.
`;

const OPTIONS = {
  project: { type: "string", short: "p" },
  yes: { type: "boolean", short: "y" },
  "dry-run": { type: "boolean" },
  list: { type: "boolean" },
  cancel: { type: "string" },
  json: { type: "boolean" },
  "account-id": { type: "string" },
  bucket: { type: "string" },
  prefix: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

type Flags = ReturnType<typeof parse>["values"];

function parse(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

export async function queueDeleteUser(args: readonly string[], rawIo: Io): Promise<number> {
  const { values: flags, positionals } = parse(args);
  if (flags.help) {
    rawIo.stdout(QUEUE_HELP);
    return EXIT_OK;
  }
  const modes = [
    flags.list ? "--list" : null,
    flags.cancel !== undefined ? "--cancel" : null,
  ].filter(Boolean);
  if (modes.length > 1) throw new UsageError("use only one of --list and --cancel");
  const mode = flags.list ? "list" : flags.cancel !== undefined ? "cancel" : "add";

  // Validate everything that needs no network first.
  let userId: string | undefined;
  let projectId: string | undefined;
  if (flags.project !== undefined) {
    const p = checkId(flags.project, "project ID");
    if (!p.ok) throw new UsageError(p.reason);
    projectId = p.value;
  }
  if (mode === "add") {
    if (positionals.length !== 1) {
      throw new UsageError(
        positionals.length === 0
          ? "missing <user-id>"
          : `expected one <user-id>, got ${positionals.length} arguments`,
      );
    }
    const u = checkId(positionals[0] as string, "user ID", { person: true });
    if (!u.ok) throw new UsageError(u.reason);
    userId = u.value;
    if (projectId === undefined)
      throw new UsageError("missing --project <project-id>: deletion is scoped to one project");
    if (!flags.yes && !flags["dry-run"] && !rawIo.interactive) {
      throw new UsageError(
        "refusing to queue an irreversible deletion without confirmation: pass --yes (no terminal to ask on)",
      );
    }
  } else {
    if (positionals.length > 0)
      throw new UsageError(
        `unexpected argument ${showId(positionals[0] as string)} with ${modes[0]}`,
      );
    if (mode === "cancel" && (flags.cancel ?? "").trim() === "")
      throw new UsageError("--cancel needs a request ID");
    if (flags.yes) throw new UsageError(`--yes applies only when queueing, not with ${modes[0]}`);
    if (mode === "list" && flags["dry-run"])
      throw new UsageError("--dry-run does not apply to --list");
  }

  const { store, io } = await openStore(flags, rawIo);
  try {
    if (mode === "list") return printList(io, flags, await listRequests(store, projectId), store);
    if (mode === "cancel") {
      const result = await cancelRequest(store, {
        requestId: (flags.cancel as string).trim(),
        dryRun: flags["dry-run"] === true,
        sleep: io.sleep,
      });
      return printCancel(io, flags, result, (flags.cancel as string).trim());
    }
    const now = io.now();
    const request: DeleteRequest = {
      request_id: newRequestId(now),
      project_id: projectId as string,
      user_id: userId as string,
      requested_at: formatRequestedAt(now),
    };
    const result = await addRequest(store, {
      request,
      dryRun: flags["dry-run"] === true,
      sleep: io.sleep,
      confirm: (r) => (flags.yes ? Promise.resolve(true) : confirmInteractively(io, r, store)),
    });
    return printAdd(io, flags, result, store, now);
  } catch (err) {
    if (err instanceof QueueFormatError) {
      io.stderr(
        `error: ${store.describe(QUEUE_KEY)} (or index.json) is not a valid queue file: ${err.message}\n` +
          "Nothing was written. The weekly job refuses this file too, so no queued deletion runs until it is fixed.\n",
      );
      return EXIT_FAILED;
    }
    if (err instanceof StoreError) {
      io.stderr(`error: ${err.message}\n`);
      return EXIT_FAILED;
    }
    throw err;
  }
}

async function openStore(flags: Flags, rawIo: Io): Promise<{ store: ObjectStore; io: Io }> {
  const env = rawIo.env;
  const { target, missing } = resolveTarget(flags, env);
  const token = resolveToken(env);
  const keyId = env.HAPSU_R2_ACCESS_KEY_ID?.trim();
  const secret = env.HAPSU_R2_SECRET_ACCESS_KEY?.trim();
  if (!token && !(keyId && secret)) {
    missing.push(
      "credentials: CLOUDFLARE_API_TOKEN / CF_API_TOKEN, or HAPSU_R2_ACCESS_KEY_ID + HAPSU_R2_SECRET_ACCESS_KEY",
    );
  }
  if (!target || missing.length > 0) throw missingError(missing);
  const io = redacting(rawIo, { token, "r2-secret": secret, account: target.accountId });
  const prefix = normalizePrefix(flags.prefix ?? env.HAPSU_GDPR_PREFIX ?? DEFAULT_GDPR_PREFIX);
  let credentials: { accessKeyId: string; secretAccessKey: string };
  try {
    credentials =
      keyId && secret
        ? { accessKeyId: keyId, secretAccessKey: secret }
        : await r2CredentialsFromToken(token as string, target.accountId, io.fetch, {
            sleep: io.sleep,
            now: () => io.now().getTime(),
          });
  } catch (err) {
    if (err instanceof StoreError) throw new UsageError(err.message);
    throw err;
  }
  return { store: new R2Store({ ...target, prefix, credentials, fetch: io.fetch }), io };
}

function normalizePrefix(raw: string): string {
  const p = raw.trim().replace(/^\/+/, "");
  if (p.split("/").some((s) => s === "..")) throw new UsageError("--prefix may not contain '..'");
  return p === "" || p.endsWith("/") ? p : `${p}/`;
}

function describeRequest(r: DeleteRequest): string {
  return table(
    [
      ["request_id", r.request_id],
      ["project_id", showId(r.project_id)],
      ["user_id", showId(r.user_id)],
      ["requested_at", r.requested_at],
    ],
    { indent: "  " },
  );
}

function timing(now: Date): { next: string; through: string; lines: string } {
  const next = nextWeeklyRun(now);
  const through = eligibleThrough(next);
  return {
    next: isoSeconds(next),
    through,
    lines:
      `When: the weekly hapsu-jobs run (cron "${WEEKLY_CRON}", UTC) claims it; next run ${isoSeconds(next)}.\n` +
      `  That run deletes the user's rows in partitions through ${through} (closed 48 hours before\n` +
      "  the run). Rows in newer partitions are deleted by a following weekly run. Deleted files are\n" +
      "  removed from storage about a day after each rewrite (snapshot expiry).\n" +
      "Stop ingestion: Hapsu keeps no per-user state, so it does not block this user. Your app must\n" +
      "  stop sending events for this user ID; events sent later are collected again.\n",
  };
}

async function confirmInteractively(
  io: Io,
  r: DeleteRequest,
  store: ObjectStore,
): Promise<boolean> {
  io.stderr(
    `About to queue an irreversible deletion of every event and identity edge of:\n${describeRequest(r)}\n` +
      `  queue         ${store.describe(QUEUE_KEY)}\n`,
  );
  const answer = await io.prompt("Type the user ID again to confirm (anything else cancels): ");
  return answer.replace(/\r?\n$/, "") === r.user_id;
}

function json(io: Io, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function printAdd(io: Io, flags: Flags, result: AddResult, store: ObjectStore, now: Date): number {
  const queueObject = store.describe(QUEUE_KEY);
  if (result.status === "duplicate") {
    const e = result.existing;
    if (flags.json)
      json(io, { ok: false, status: "duplicate", existing: e, queue_object: queueObject });
    else {
      io.stderr(
        `error: this user is already queued for deletion in this project; not adding a second request.\n${describeRequest(e)}\n`,
      );
    }
    return EXIT_FAILED;
  }
  if (result.status === "declined") {
    if (flags.json) json(io, { ok: false, status: "declined" });
    else io.stderr("Not confirmed: nothing was queued.\n");
    return EXIT_FAILED;
  }
  const t = timing(now);
  if (result.status === "dry_run") {
    if (flags.json) {
      json(io, {
        ok: true,
        status: "dry_run",
        request: result.request,
        queue_object: queueObject,
        queue_file: result.queue,
        next_run: t.next,
        eligible_through_day: t.through,
      });
    } else {
      io.stdout(
        `Dry run: nothing was written. This request would be queued:\n${describeRequest(result.request)}\n\n` +
          `${queueObject} would become:\n${result.queue}`,
      );
    }
    return EXIT_OK;
  }
  if (flags.json) {
    json(io, {
      ok: true,
      status: "queued",
      request: result.request,
      queue_object: queueObject,
      attempts: result.attempts,
      next_run: t.next,
      eligible_through_day: t.through,
    });
  } else {
    io.stdout(
      `Queued GDPR deletion request:\n${describeRequest(result.request)}\n  queue         ${queueObject}\n\n` +
        `${t.lines}Cancel (until the job claims it): hapsu queue-delete-user --cancel ${result.request.request_id}\n`,
    );
  }
  return EXIT_OK;
}

function printList(io: Io, flags: Flags, listing: Listing, store: ObjectStore): number {
  if (flags.json) {
    json(io, {
      ok: true,
      queue_object: store.describe(QUEUE_KEY),
      requests: listing.requests,
      open_batch: listing.openBatch
        ? { batch_id: listing.openBatch.batch_id, request_ids: listing.openBatch.request_ids }
        : null,
    });
    return EXIT_OK;
  }
  if (listing.requests.length === 0)
    io.stdout(`No queued deletion requests in ${store.describe(QUEUE_KEY)}.\n`);
  else {
    const rows = listing.requests.map((r) => [
      r.request_id,
      showId(r.project_id),
      showId(r.user_id),
      r.requested_at,
      r.claimed_by ? `claimed by ${r.claimed_by}` : "pending",
    ]);
    io.stdout(`${table([["REQUEST_ID", "PROJECT", "USER", "REQUESTED_AT", "STATE"], ...rows])}\n`);
  }
  if (listing.openBatch) {
    io.stdout(
      `The job is running batch ${listing.openBatch.batch_id} (${listing.openBatch.request_ids.length} claimed requests).\n`,
    );
  }
  return EXIT_OK;
}

function printCancel(io: Io, flags: Flags, result: CancelResult, requestId: string): number {
  if (flags.json) {
    json(io, {
      ok: result.status === "cancelled" || result.status === "dry_run",
      request_id: requestId,
      ...result,
    });
    return result.status === "cancelled" || result.status === "dry_run" ? EXIT_OK : EXIT_FAILED;
  }
  switch (result.status) {
    case "cancelled":
      io.stdout(`Cancelled; removed from the queue:\n${describeRequest(result.request)}\n`);
      return EXIT_OK;
    case "dry_run":
      io.stdout(
        `Dry run: nothing was written. This request would be removed:\n${describeRequest(result.request)}\n\n` +
          `queue.json would become:\n${result.queue}`,
      );
      return EXIT_OK;
    case "claimed":
      io.stderr(
        `error: ${requestId} was already claimed by batch ${result.batch.batch_id} (${result.batch.status}); it cannot be cancelled.\n`,
      );
      return EXIT_FAILED;
    case "claimed_during_cancel":
      io.stderr(
        `error: ${requestId} was removed from the queue, but batch ${result.batch.batch_id} claimed it at the same moment; ` +
          "the deletion will run.\n",
      );
      return EXIT_FAILED;
    case "not_found":
      io.stderr(
        `error: ${requestId} is not in the queue and no batch lists it: it was never queued, or it was already\n` +
          "processed and removed. Nothing to cancel. See: hapsu queue-delete-user --list\n",
      );
      return EXIT_FAILED;
  }
}
