import { parseArgs } from "node:util";
import { BUCKET_MARKER_KEY, parseInstanceMarker } from "../cf/marker.ts";
import { missingError, resolveTarget, resolveToken, type Target } from "../config.ts";
import { checkId, showId } from "../gdpr/ids.ts";
import {
  type AddResult,
  addRequest,
  type CancelResult,
  cancelRequest,
  HISTORY_LIMIT,
  type History,
  type Listing,
  listHistory,
  listRequests,
} from "../gdpr/ops.ts";
import {
  DEFAULT_GDPR_PREFIX,
  type DeleteRequest,
  formatRequestedAt,
  INDEX_KEY,
  newRequestId,
  QUEUE_KEY,
  QueueFormatError,
} from "../gdpr/queue.ts";
import { eligibleThrough, isoSeconds, nextWeeklyRun, WEEKLY_CRON } from "../gdpr/schedule.ts";
import {
  type ObjectStore,
  type R2Credentials,
  R2Store,
  r2CredentialsFromToken,
  StoreError,
} from "../gdpr/store.ts";
import { EXIT_FAILED, EXIT_OK, type Io, redacting, UsageError } from "../io.ts";
import { table } from "../text.ts";

export const QUEUE_HELP = `Usage:
  hapsu queue-delete-user add <user-id> --project <project-id> [--yes] [--dry-run]
  hapsu queue-delete-user list [--project <project-id>]
  hapsu queue-delete-user cancel <request-id> [--dry-run]
  hapsu queue-delete-user history [--json]

Queues a GDPR deletion of one user's events and identity edges. The weekly hapsu-jobs run
deletes every queued user in one batch. Deletion cannot be undone.

The request goes to ${DEFAULT_GDPR_PREFIX}${QUEUE_KEY} in your data bucket (the queue the job
reads), written with conditional PUTs so concurrent writers never lose a request. A bucket
whose _hapsu/instance.json marker names another instance is refused.

Subcommands:
  add <user-id>          Queue the deletion of one user in one project.
  list                   Show queued requests and the batch the job is running.
  cancel <request-id>    Remove a queued request that the job has not claimed yet.
  history                Show the latest ${HISTORY_LIMIT} batches the job ran, with their deletion
                         counts (from each batch's report.json).

Arguments:
  <user-id>              The user ID exactly as your app sent it (events.user_id). Case,
                         leading zeros and characters matter. Put -- before an ID that
                         starts with "-", after the options:
                         add --project <id> --yes -- -legacy-id

Options:
  -p, --project <id>     Project the user's events carry (required for add; filters list).
  -y, --yes              Do not ask for confirmation (for scripts).
      --dry-run          Show the queue file that would be written; write nothing.
      --json             Print one JSON object instead of text.
      --account-id <id>  Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).
      --name <instance>  Hapsu instance whose bucket holds the queue (or --bucket / HAPSU_BUCKET;
                         or HAPSU_INSTANCE).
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
  json: { type: "boolean" },
  "account-id": { type: "string" },
  bucket: { type: "string" },
  name: { type: "string" },
  prefix: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

type Flags = ReturnType<typeof parse>["values"];

function parse(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

const SUBCOMMANDS: ReadonlySet<string> = new Set(["add", "list", "cancel", "history"]);
type Mode = "add" | "list" | "cancel" | "history";

/** The mode flags before #346, refused with the subcommand that replaced each. */
const REMOVED_FLAGS: ReadonlyMap<string, string> = new Map([
  ["--list", "hapsu queue-delete-user list"],
  ["--cancel", "hapsu queue-delete-user cancel <request-id>"],
  ["--history", "hapsu queue-delete-user history"],
]);

const ADD_HINT =
  "to queue a deletion use hapsu queue-delete-user add <user-id> --project <project-id>";

function refuseRemovedForms(args: readonly string[]): void {
  const end = args.indexOf("--");
  for (const arg of end === -1 ? args : args.slice(0, end)) {
    const flag = arg.split("=")[0] as string;
    const replacement = REMOVED_FLAGS.get(flag);
    if (replacement) throw new UsageError(`${flag} was removed; use ${replacement}`);
  }
}

export async function queueDeleteUser(args: readonly string[], rawIo: Io): Promise<number> {
  refuseRemovedForms(args);
  const { values: flags, positionals: all, tokens } = parse(args);
  if (flags.help) {
    rawIo.stdout(QUEUE_HELP);
    return EXIT_OK;
  }
  // The subcommand comes before any "--": after it, an argument is always a user ID (the old
  // `--project p -- <user-id>` form), never a subcommand. Never echo it.
  const first = tokens.find((t) => t.kind === "positional" || t.kind === "option-terminator");
  if (first?.kind === "option-terminator")
    throw new UsageError(
      `a subcommand must come before "--" (a bare user ID was removed); ${ADD_HINT}`,
    );
  const [sub, ...positionals] = all;
  if (sub === undefined)
    throw new UsageError(
      "missing subcommand: add, list, cancel or history (see: hapsu queue-delete-user --help)",
    );
  if (!SUBCOMMANDS.has(sub)) {
    throw new UsageError(`unknown subcommand (a bare user ID was removed); ${ADD_HINT}`);
  }
  const mode = sub as Mode;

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
    const expected = mode === "cancel" ? 1 : 0;
    if (mode === "cancel" && (positionals[0] ?? "").trim() === "")
      throw new UsageError("cancel needs a <request-id>");
    if (positionals.length > expected)
      throw new UsageError(
        `unexpected argument ${showId(positionals[expected] as string)} with ${mode}`,
      );
    if (flags.yes) throw new UsageError(`--yes applies only to add, not to ${mode}`);
    if (mode === "list" && flags["dry-run"])
      throw new UsageError("--dry-run does not apply to list");
    if (mode === "history" && flags["dry-run"])
      throw new UsageError("--dry-run does not apply to history");
    if (mode === "history" && projectId !== undefined)
      throw new UsageError("--project does not apply to history (batches carry no project)");
  }

  const { store, io, checkMarker } = await openStore(flags, rawIo);
  try {
    await checkMarker();
    if (mode === "history") return printHistory(io, flags, await listHistory(store), store);
    if (mode === "list") return printList(io, flags, await listRequests(store, projectId), store);
    if (mode === "cancel") {
      const requestId = (positionals[0] as string).trim();
      const result = await cancelRequest(store, {
        requestId,
        dryRun: flags["dry-run"] === true,
        sleep: io.sleep,
      });
      return printCancel(io, flags, result, requestId);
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

async function openStore(
  flags: Flags,
  rawIo: Io,
): Promise<{ store: ObjectStore; io: Io; checkMarker: () => Promise<void> }> {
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
  return {
    store: new R2Store({ ...target, prefix, credentials, fetch: io.fetch }),
    io,
    checkMarker: () => checkBucketMarker(target, credentials, io.fetch),
  };
}

/**
 * An instance's bucket has the instance's name and carries `_hapsu/instance.json` naming it.
 * A bucket whose marker names another instance, or that is not a valid marker, is refused. A
 * bucket with no marker (one you named yourself) is used as given.
 */
async function checkBucketMarker(
  target: Target,
  credentials: R2Credentials,
  fetchImpl: typeof fetch,
): Promise<void> {
  const root = new R2Store({ ...target, prefix: "", credentials, fetch: fetchImpl });
  const obj = await root.get(BUCKET_MARKER_KEY);
  if (obj === null) return;
  const marker = parseInstanceMarker(new TextDecoder().decode(obj.data));
  if (marker === null) {
    throw new StoreError(
      `refusing bucket "${target.bucket}": ${root.describe(BUCKET_MARKER_KEY)} is not a valid Hapsu instance marker`,
    );
  }
  if (marker.instance !== target.bucket) {
    throw new StoreError(
      `refusing bucket "${target.bucket}": its ${BUCKET_MARKER_KEY} names instance "${marker.instance}"`,
    );
  }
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
        `${t.lines}Cancel (until the job claims it): hapsu queue-delete-user cancel ${result.request.request_id}\n`,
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
    // The batch as before #335: index fields that history reads stay out of this output.
    const projected =
      "batch" in result
        ? {
            ...result,
            batch: {
              batch_id: result.batch.batch_id,
              status: result.batch.status,
              request_ids: result.batch.request_ids,
            },
          }
        : result;
    json(io, {
      ok: result.status === "cancelled" || result.status === "dry_run",
      request_id: requestId,
      ...projected,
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
          "processed and removed. Nothing to cancel. See: hapsu queue-delete-user list\n",
      );
      return EXIT_FAILED;
  }
}

function count(n: unknown): string {
  return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : "-";
}

/** rows_deleted of one table in a stored report, if the report has it. */
function rowsDeleted(report: unknown, tableName: string): unknown {
  if (typeof report !== "object" || report === null) return undefined;
  const tables = (report as { tables?: unknown }).tables;
  if (typeof tables !== "object" || tables === null) return undefined;
  const t = (tables as Record<string, unknown>)[tableName];
  return typeof t === "object" && t !== null
    ? (t as { rows_deleted?: unknown }).rows_deleted
    : undefined;
}

function printHistory(io: Io, flags: Flags, history: History, store: ObjectStore): number {
  if (flags.json) {
    json(io, { ok: true, batches: history.batches });
    return EXIT_OK;
  }
  if (history.batches.length === 0) {
    io.stdout(`No GDPR batches in ${store.describe(INDEX_KEY)}.\n`);
    return EXIT_OK;
  }
  const rows = history.batches.map((b) => {
    const running = b.status === "open" || b.status === "claiming";
    const finished = b.finished_at ?? (running ? "(running)" : "-");
    const events = b.report === null ? "(no report)" : count(rowsDeleted(b.report, "events"));
    const edges = b.report === null ? "-" : count(rowsDeleted(b.report, "identity_edges"));
    const carry = b.carry_over === null ? "-" : b.carry_over ? "yes" : "no";
    return [b.batch_id, finished, String(b.request_ids.length), events, edges, carry];
  });
  io.stdout(
    `${table([["BATCH_ID", "FINISHED_AT", "REQUESTS", "EVENTS_DELETED", "EDGES_DELETED", "CARRY_OVER"], ...rows])}\n`,
  );
  if (history.total > history.batches.length)
    io.stdout(`Showing the latest ${history.batches.length} of ${history.total} batches.\n`);
  io.stdout(
    "Requests of a batch: hapsu queue-delete-user history --json (request_ids per batch).\n",
  );
  return EXIT_OK;
}
