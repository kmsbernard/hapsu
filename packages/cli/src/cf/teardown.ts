/**
 * `hapsu teardown`: delete everything of one instance, in this order (ported from
 * provision.py `down`, plus the Workers):
 *
 * 1. the jobs Worker's Container applications, found through its Durable Object namespace
 *    while the Worker still exists (deleting a Worker leaves them running and billing);
 * 2. Cloudflare Access applications owned by the instance (`name === <instance>-mcp`),
 *    then Custom Domains attached to the instance's Workers (before deleting Workers;
 *    Cloudflare does not automatically delete associated Advanced Certificates on the zone);
 * 3. the Workers, ingest first so nothing writes to the streams any more. `force=true` also
 *    deletes the Durable Object namespaces each Worker implements, with their objects: the
 *    ingest Worker's per-key quota counters and the jobs Worker's container objects;
 * 4. the Workflow, and the instance's images in Cloudflare's container registry;
 * 5. pipelines, then sinks, then streams;
 * 6. the bucket: drop the Iceberg tables and the `hapsu` namespace, disable the catalog, delete
 *    its R2 Data Catalog record (with force: a 404 counts as gone, any other answer stays a
 *    warning), delete every object (deleting `_hapsu/instance.json` last so an interrupted
 *    teardown stays resumable) and abort incomplete multipart uploads, then delete the bucket
 *    (retried while R2 says not empty).
 *
 * Then a fresh listing proves nothing belonging to the instance is left, Durable Object
 * namespaces included (the API has no call to delete one on its own: a namespace left after
 * its Worker is reported as a leftover). Only names that match the instance scheme (naming.ts)
 * and carry valid ownership markers (marker.ts) are ever touched; everything is looked up by
 * exact name or `<instance>-<app>` generated name.
 */

import { EXIT_FAILED, EXIT_OK, type Io, redacting, UsageError } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import { CloudflareApi } from "./api.ts";
import {
  type AuthSourceKind,
  createStoredAuthManager,
  shouldSkipConfigWrite,
} from "./auth-resolver.ts";
import { dropTables, emptyBucket, writeBucketMarker } from "./bucket.ts";
import { removeInstanceFromConfig } from "./config-store.ts";
import { deps, type Tokens } from "./context.ts";
import { discover, existing, type Snapshot } from "./instance.ts";
import { BUCKET_MARKER_KEY, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import {
  APPS,
  assertTeardownAllowed,
  belongsToWorkerResource,
  type InstanceNames,
  TABLES,
} from "./naming.ts";
import type { DeploySource } from "./source.ts";
import { runWranglerWithRetry, tail, type WranglerRunner } from "./wrangler.ts";

export interface TeardownOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  /** For Wrangler (registry images); without it, images are reported and left. */
  readonly source: DeploySource | undefined;
  readonly json: boolean;
  readonly authSource?: AuthSourceKind;
}

interface Image {
  readonly name: string;
  readonly tags: readonly string[];
}

async function listImages(
  wrangler: WranglerRunner | undefined,
  names: InstanceNames,
  sleep: (ms: number) => Promise<void>,
): Promise<Image[] | string> {
  if (!wrangler) return "no Wrangler available (run inside a Hapsu checkout or pass --repo)";
  let res: Awaited<ReturnType<typeof runWranglerWithRetry>>;
  try {
    res = await runWranglerWithRetry(
      wrangler,
      ["containers", "images", "list", "--json", "--filter", names.instance],
      {
        timeoutMs: 120_000,
        sleep,
      },
    );
  } catch (err) {
    return `registry image listing failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (res.code !== 0) {
    const attempts = res.attempts > 1 ? ` (after ${res.attempts} attempts)` : "";
    return `wrangler containers images list exited ${res.code}${attempts}: ${tail(res.output, 4)}`;
  }
  // The JSON array starts on its own line; warnings before it may contain "[WARNING]".
  const match = /^\[\s*(?:\]|\{|$)/m.exec(res.output);
  const start = match ? match.index : -1;
  try {
    if (start < 0) throw new Error("no JSON");
    const parsed = JSON.parse(res.output.slice(start, res.output.lastIndexOf("]") + 1)) as Image[];
    if (
      !Array.isArray(parsed) ||
      !parsed.every(
        (i) =>
          i &&
          typeof i.name === "string" &&
          Array.isArray(i.tags) &&
          i.tags.every((t) => typeof t === "string"),
      )
    )
      throw new Error("malformed image listing");
    return parsed.filter(
      (i) =>
        typeof i.name === "string" &&
        belongsToWorkerResource(i.name.split("/").pop() ?? "", names.instance),
    );
  } catch {
    return "could not parse the image listing";
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Verifies ownership markers before teardown touches any resource (§3.3).
 * Returns refusal reasons, or an empty array when ownership is proven.
 */
function teardownMarkerProblems(
  before: Snapshot,
  names: InstanceNames,
  doomed: readonly string[],
  imageLines: readonly string[],
): string[] {
  const problems: string[] = [];

  for (const app of APPS) {
    const state = before.workers[app];
    if (!state) continue;
    const problem = workerMarkerProblem(names.worker[app], state, names.instance);
    if (problem) problems.push(problem);
  }

  let hasValidBucketMarker = false;
  let hasEmptyBucket = false;
  if (before.bucket) {
    const m = before.bucketMarker;
    if (!m) {
      problems.push(`bucket ${names.bucket} marker (${BUCKET_MARKER_KEY}) was not inspected`);
    } else if (m.kind === "unreadable") {
      problems.push(
        `bucket ${names.bucket} marker (${BUCKET_MARKER_KEY}) could not be read: ${m.error}`,
      );
    } else if (m.kind === "invalid") {
      problems.push(`bucket ${names.bucket}: ${m.reason}`);
    } else if (m.kind === "valid") {
      if (m.marker.instance !== names.instance) {
        problems.push(
          `bucket ${names.bucket} carries ${BUCKET_MARKER_KEY} for "${m.marker.instance}" (expected "${names.instance}")`,
        );
      } else {
        hasValidBucketMarker = true;
      }
    } else if (m.kind === "absent") {
      if (m.empty) {
        hasEmptyBucket = true;
      } else {
        problems.push(`bucket ${names.bucket} is not empty and has no ${BUCKET_MARKER_KEY} marker`);
      }
    }
  }

  const hasValidWorkerMarker = APPS.some(
    (app) =>
      before.workers[app]?.markerReadable === true &&
      before.workers[app]?.marker === names.instance,
  );
  const existingLines = existing(before, names);
  const emptyBucketOnly = hasEmptyBucket && existingLines.length === 1 && imageLines.length === 0;

  if (
    problems.length === 0 &&
    doomed.length > 0 &&
    !hasValidBucketMarker &&
    !hasValidWorkerMarker &&
    !emptyBucketOnly
  ) {
    problems.push(
      `found resources for ${names.instance} (${doomed.join(", ")}) with no ${BUCKET_MARKER_KEY} or ${WORKER_MARKER_VAR} marker`,
    );
  }

  return problems;
}

/** What to tell the operator when the account's Access applications could not be read. */
function accessUncheckedWarning(before: Snapshot, names: InstanceNames): string {
  const why = before.accessReadError ? ` (${before.accessReadError})` : "";
  return before.mcpAccessAud
    ? `Worker ${names.worker.mcp} had ACCESS_AUD set, but Cloudflare Access applications could not be listed${why} — delete any Access app for this instance manually in Zero Trust if needed`
    : `Cloudflare Access applications could not be checked${why} — if this instance used Access, delete its Access app in Zero Trust manually`;
}

/**
 * Runs the teardown. `confirmed` skips the prompt (the caller already confirmed, for example
 * a failed init whose operator typed the name).
 */
export async function runTeardown(
  o: TeardownOptions,
  rawIo: Io,
  confirmed: boolean,
  options: { yes?: boolean; dryRun?: boolean; allowNonDisposable?: boolean } = {},
): Promise<number> {
  // Before any account call, including a dry run. Init's failure path comes through here too.
  assertTeardownAllowed(o.names.instance, rawIo);
  const d = deps(rawIo);
  const io = redacting(rawIo, {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    account: o.accountId,
  });
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const wrangler = o.source
    ? d.wrangler(o.source.wranglerCommand, { token: o.tokens.deploy, accountId: o.accountId })
    : undefined;
  const n = o.names;
  const t0 = rawIo.now().getTime();
  const elapsed = () => rawIo.now().getTime() - t0;
  const say = (line: string) => io.stderr(`[${seconds(elapsed()).padStart(7)}] ${line}\n`);

  const bucketS3 = {
    accountId: o.accountId,
    storageToken: o.tokens.data,
    fetch: rawIo.fetch,
    retry,
    ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
  };

  const before = await discover(api, n, { bucketS3 }).catch((err: unknown) => {
    const verificationErrors = [
      `resource discovery: ${err instanceof Error ? err.message : String(err)}`,
    ];
    io.stderr(`cleanup could not be verified: ${verificationErrors[0]}\n`);
    if (o.json)
      io.stdout(
        `${JSON.stringify({ ok: false, instance: n.instance, deleted: [], leftovers: [], verificationErrors }, null, 2)}\n`,
      );
    return null;
  });
  if (!before) return EXIT_FAILED;
  const images = await listImages(wrangler, n, rawIo.sleep);
  const imageLines = Array.isArray(images)
    ? images.flatMap((i) =>
        i.tags.length ? i.tags.map((t) => `image       ${i.name}:${t}`) : [`image       ${i.name}`],
      )
    : [];
  // Discovery reads several failed answers as "no catalog": re-read strictly, so only a 404
  // skips the record delete (issue #351).
  const catalogProbe =
    before.bucket && !before.catalog ? await api.catalogRecord(n.bucket) : undefined;
  const catalogResult = {
    removed: false,
    unsure: catalogProbe !== undefined && catalogProbe.kind !== "absent",
    // A recovered strict read keeps its URI and warehouse so the usual table drop runs.
    recovered: catalogProbe?.kind === "present" ? catalogProbe : undefined,
  };
  const catalogLines =
    before.bucket && (before.catalog || catalogResult.unsure)
      ? [`catalog     ${n.bucket} (R2 Data Catalog record)`]
      : [];
  const doomed = [...existing(before, n), ...catalogLines, ...imageLines];
  const accessUnchecked = !before.accessReadable && !before.zeroTrustOff;
  const accessWarning = accessUncheckedWarning(before, n);

  if (doomed.length === 0) {
    const verificationErrors = typeof images === "string" ? [`registry images: ${images}`] : [];
    if (verificationErrors.length === 0 && !options.dryRun && !shouldSkipConfigWrite(rawIo.env)) {
      try {
        createStoredAuthManager(rawIo).updateConfig((cfg, now) =>
          removeInstanceFromConfig(cfg, o.accountId, n.instance, now),
        );
      } catch {
        // Never fail teardown due to local config cleanup.
      }
    }
    say(
      verificationErrors.length
        ? `cleanup of ${n.instance} could not be verified`
        : `nothing of ${n.instance} exists in this account`,
    );
    if (typeof images === "string") say(`note: registry images not checked: ${images}`);
    if (accessUnchecked) io.stderr(`warning: ${accessWarning}\n`);
    if (o.json)
      io.stdout(
        `${JSON.stringify({ ok: verificationErrors.length === 0, instance: n.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), deleted: [], leftovers: [], access_checked: before.accessReadable, verificationErrors, ...(accessUnchecked ? { warnings: [accessWarning] } : {}) }, null, 2)}\n`,
      );
    return verificationErrors.length === 0 ? EXIT_OK : EXIT_FAILED;
  }

  // Verify ownership markers before prompting or deleting anything (also on --dry-run) (§3.3).
  // There is no flag to override this: unmarked resources must be deleted manually in the dashboard.
  const markerProblems = teardownMarkerProblems(before, n, doomed, imageLines);
  if (markerProblems.length > 0) {
    const error =
      `refusing to tear down ${n.instance}: ${markerProblems.join("; ")}. ` +
      "A resource without a matching Hapsu marker is never deleted; remove it manually in the Cloudflare dashboard if it is yours.";
    io.stderr(`error: ${error}\n`);
    io.stderr(`Found:\n${doomed.map((l) => `  ${l}`).join("\n")}\n`);
    if (o.json) {
      io.stdout(
        `${JSON.stringify({ ok: false, instance: n.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), error, found: doomed, deleted: [], leftovers: doomed, verificationErrors: [] }, null, 2)}\n`,
      );
    }
    return EXIT_FAILED;
  }

  const isDisposable =
    before.bucketMarker?.kind === "valid" &&
    before.bucketMarker.marker.instance === n.instance &&
    before.bucketMarker.marker.disposable === true;

  io.stderr(
    `This permanently deletes ${n.instance}${isDisposable ? " (disposable)" : ""}, including every event in its tables:\n` +
      `${doomed.map((l) => `  ${l}`).join("\n")}\n`,
  );
  if (options.dryRun) {
    if (accessUnchecked) io.stderr(`warning: ${accessWarning}\n`);
    io.stdout("Dry run: nothing was deleted.\n");
    return EXIT_OK;
  }
  if (confirmed) {
    if (!isDisposable && !options.allowNonDisposable) {
      throw new UsageError(
        `refusing teardown of non-disposable instance "${n.instance}" without --allow-non-disposable`,
      );
    }
  } else {
    if (!isDisposable) {
      if (!rawIo.interactive) {
        if (!options.allowNonDisposable) {
          throw new UsageError(
            `refusing non-interactive teardown of non-disposable instance "${n.instance}": pass --allow-non-disposable --yes (or run interactively in a terminal)`,
          );
        }
        if (!options.yes) {
          throw new UsageError(
            "refusing an irreversible teardown without confirmation: pass --yes (no terminal to ask on)",
          );
        }
      } else if (options.yes) {
        if (!options.allowNonDisposable) {
          throw new UsageError(
            `refusing --yes teardown of non-disposable instance "${n.instance}" without --allow-non-disposable; omit --yes to type the instance name interactively`,
          );
        }
      } else {
        // A wrong name asks again; an empty answer (or Ctrl+C) deletes nothing.
        let answer = await rawIo.prompt(`Type the instance name (${n.instance}) to delete it: `);
        while (answer.trim() !== "" && answer.trim() !== n.instance) {
          answer = await rawIo.prompt(
            `That is not ${n.instance}. Type it exactly, or press Enter to cancel: `,
          );
        }
        if (answer.trim() !== n.instance) {
          io.stderr("Not confirmed: nothing was deleted.\n");
          return EXIT_FAILED;
        }
      }
    } else if (!options.yes) {
      if (!rawIo.interactive) {
        throw new UsageError(
          "refusing an irreversible teardown without confirmation: pass --yes (no terminal to ask on)",
        );
      }
      const answer = await rawIo.prompt(`Delete disposable instance ${n.instance}? [y/N]: `);
      const normalized = answer.trim().toLowerCase();
      if (normalized !== "y" && normalized !== "yes" && answer.trim() !== n.instance) {
        io.stderr("Not confirmed: nothing was deleted.\n");
        return EXIT_FAILED;
      }
    }
  }

  const warnings: string[] =
    catalogProbe?.kind === "unknown" ? [`catalog read: ${catalogProbe.detail}`] : [];
  const timings: { step: string; seconds: number }[] = [];
  let stepFailed = false;
  const step = async (label: string, fn: () => Promise<void>) => {
    const start = elapsed();
    try {
      await fn();
      say(`${label}: done (${seconds(elapsed() - start)})`);
    } catch (err) {
      stepFailed = true;
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`${label}: ${msg}`);
      say(`${label}: FAILED ${msg}`);
    }
    timings.push({ step: label, seconds: (elapsed() - start) / 1000 });
  };

  // Preserve an ownership anchor (the bucket carrying `_hapsu/instance.json` when present,
  // otherwise one marked Worker carrying `HAPSU_INSTANCE`) until every other resource deletion
  // succeeds and registry images are verified, so partial failures stay resumable (§3.3).
  const hasValidBucketMarker =
    before.bucket &&
    before.bucketMarker?.kind === "valid" &&
    before.bucketMarker.marker.instance === n.instance;
  const anchorWorker = hasValidBucketMarker
    ? undefined
    : APPS.find(
        (app) =>
          before.workers[app]?.markerReadable === true &&
          before.workers[app]?.marker === n.instance,
      );
  const unverifiedImages = typeof images === "string";

  await step("delete container applications", async () => {
    for (const app of before.containerApps) await api.delete(`/containers/applications/${app.id}`);
  });
  if (before.accessApps.length > 0) {
    await step("delete Cloudflare Access applications", async () => {
      for (const app of before.accessApps) await api.deleteAccessApp(app.id);
    });
  } else if (accessUnchecked) {
    warnings.push(accessWarning);
  }
  if (before.domains.length > 0) {
    await step("delete Custom Domains", async () => {
      for (const domain of before.domains) await api.deleteWorkerDomain(domain.id);
    });
  }
  for (const app of ["ingest", "mcp", "jobs"] as const) {
    if (before.workers[app] && app !== anchorWorker) {
      await step(`delete Worker ${n.worker[app]}`, () =>
        api.delete(`/workers/scripts/${n.worker[app]}?force=true`),
      );
    }
  }
  for (const name of before.existingWorkflows)
    await step(`delete Workflow ${name}`, () => api.delete(`/workflows/${name}`));
  if (Array.isArray(images) && images.length > 0 && wrangler) {
    await step("delete registry images", async () => {
      for (const image of images) {
        for (const tag of image.tags) {
          const res = await runWranglerWithRetry(
            wrangler,
            ["containers", "images", "delete", `${image.name}:${tag}`, "--skip-confirmation"],
            {
              timeoutMs: 120_000,
              sleep: rawIo.sleep,
            },
          );
          if (res.code !== 0) {
            const attempts = res.attempts > 1 ? ` (after ${res.attempts} attempts)` : "";
            throw new Error(`${image.name}:${tag}${attempts}: ${tail(res.output, 4)}`);
          }
        }
      }
    });
  } else if (unverifiedImages) {
    warnings.push(`registry images not checked: ${images}`);
  }
  for (const [kind, of] of [
    ["pipelines", before.pipelines],
    ["sinks", before.sinks],
    ["streams", before.streams],
  ] as const) {
    const present = TABLES.map((t) => of[t]).filter((r) => r !== undefined);
    if (present.length) {
      await step(`delete ${kind}`, async () => {
        for (const r of present) await api.delete(`/pipelines/v1/${kind}/${r.id}`);
      });
    }
  }
  if (anchorWorker) {
    if (stepFailed || unverifiedImages) {
      warnings.push(
        `preserved Worker ${n.worker[anchorWorker]} (${WORKER_MARKER_VAR}) because earlier cleanup steps failed or were unverified; re-run hapsu teardown --name ${n.instance}`,
      );
      say(`preserve Worker ${n.worker[anchorWorker]} (${WORKER_MARKER_VAR}) for retry`);
    } else {
      await step(`delete Worker ${n.worker[anchorWorker]}`, () =>
        api.delete(`/workers/scripts/${n.worker[anchorWorker]}?force=true`),
      );
    }
  }
  if (before.bucket) {
    if (stepFailed || unverifiedImages) {
      warnings.push(
        `preserved bucket ${n.bucket}${hasValidBucketMarker ? ` and ${BUCKET_MARKER_KEY}` : ""} because earlier cleanup steps failed or were unverified; re-run hapsu teardown --name ${n.instance}`,
      );
      say(
        `preserve bucket ${n.bucket}${hasValidBucketMarker ? ` (${BUCKET_MARKER_KEY})` : ""} for retry`,
      );
    } else {
      await step(`delete bucket ${n.bucket} and its data`, () =>
        deleteBucket(o, rawIo, api, before, warnings, d.s3Endpoint, retry, catalogResult),
      );
    }
  }

  const verificationErrors: string[] = [];
  const after = await discover(api, n).catch((err: unknown) => {
    verificationErrors.push(
      `resource discovery: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  });
  const imagesAfter = await listImages(wrangler, n, rawIo.sleep);
  if (typeof imagesAfter === "string") verificationErrors.push(`registry images: ${imagesAfter}`);
  const left = [
    ...(after ? existing(after, n) : []),
    ...(Array.isArray(imagesAfter)
      ? imagesAfter.flatMap((i) =>
          i.tags.length
            ? i.tags.map((t) => `image       ${i.name}:${t}`)
            : [`image       ${i.name}`],
        )
      : []),
  ];
  const total = elapsed() / 1000;
  const clean = left.length === 0 && verificationErrors.length === 0;
  if (clean && !shouldSkipConfigWrite(rawIo.env)) {
    try {
      createStoredAuthManager(rawIo).updateConfig((cfg, now) =>
        removeInstanceFromConfig(cfg, o.accountId, n.instance, now),
      );
    } catch {
      // Never fail a completed teardown due to local config cleanup.
    }
  }
  const accessChecked = after?.accessReadable === true;
  if (o.json) {
    io.stdout(
      `${JSON.stringify({ ok: clean, instance: n.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), deleted: doomed.filter((l) => catalogResult.removed || !catalogLines.includes(l)), leftovers: left, access_checked: accessChecked, verificationErrors, warnings, steps: timings, total_seconds: total }, null, 2)}\n`,
    );
  } else if (clean) {
    const certNote =
      before.domains.length > 0
        ? "Note: Cloudflare does not automatically delete Advanced Certificates on your zone when Custom Domains are detached.\n"
        : "";
    io.stdout(
      `Teardown of ${n.instance} complete (${seconds(total * 1000)}). A fresh listing finds no bucket, stream, sink, ` +
        `pipeline, Worker,${accessChecked ? " Access application," : ""} Custom Domain, Workflow, container application, Durable Object namespace${Array.isArray(imagesAfter) ? " or registry image" : ""} belonging to ${n.instance}.\n` +
        certNote,
    );
  } else {
    io.stdout(
      `Teardown of ${n.instance} left:\n${left.map((l) => `  ${l}`).join("\n")}\nRe-run hapsu teardown --name ${n.instance}.\n`,
    );
  }
  for (const w of warnings) io.stderr(`warning: ${w}\n`);
  for (const error of verificationErrors) io.stderr(`verification failed: ${error}\n`);
  return clean ? EXIT_OK : EXIT_FAILED;
}

async function deleteBucket(
  o: TeardownOptions,
  io: Io,
  api: CloudflareApi,
  before: Snapshot,
  warnings: string[],
  s3Endpoint: string | undefined,
  retry: RetryDeps,
  catalogResult: {
    removed: boolean;
    unsure: boolean;
    recovered: { status: string; catalogUri: string; warehouse: string } | undefined;
  },
): Promise<void> {
  const n = o.names;
  const catalog = before.catalog ?? catalogResult.recovered;
  if (catalog?.catalogUri && catalog.status === "active") {
    const r = await dropTables(
      catalog.catalogUri,
      catalog.warehouse,
      o.tokens.data,
      io.fetch,
      retry,
    );
    warnings.push(...r.warnings);
  }
  if (before.catalog || catalogResult.unsure) {
    await api.post(`/r2-catalog/${n.bucket}/disable`).catch((err: unknown) => {
      warnings.push(`catalog disable: ${err instanceof Error ? err.message : String(err)}`);
    });
    catalogResult.removed = await deleteCatalogRecord(api, n.bucket, warnings);
  }
  const validMarker =
    before.bucketMarker?.kind === "valid" && before.bucketMarker.marker.instance === n.instance
      ? before.bucketMarker.marker
      : undefined;
  const restoreMarker = async () => {
    if (!validMarker) return;
    try {
      await writeBucketMarker({
        accountId: o.accountId,
        bucket: n.bucket,
        storageToken: o.tokens.data,
        fetch: io.fetch,
        retry,
        ...(s3Endpoint ? { endpoint: s3Endpoint } : {}),
        marker: validMarker,
      });
    } catch (restoreErr) {
      warnings.push(
        `restore bucket marker ${BUCKET_MARKER_KEY}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
      );
    }
  };
  for (let attempt = 1; ; attempt++) {
    const emptied = await emptyBucket({
      accountId: o.accountId,
      bucket: n.bucket,
      storageToken: o.tokens.data,
      fetch: io.fetch,
      retry,
      deleteLastKey: BUCKET_MARKER_KEY,
      ...(s3Endpoint ? { endpoint: s3Endpoint } : {}),
    });
    let status: number;
    let body: { errors?: { message?: string }[] } | null | undefined;
    try {
      const res = await api.raw("DELETE", `/r2/buckets/${n.bucket}`);
      status = res.status;
      body = res.body;
    } catch (err) {
      if (attempt >= 4) {
        await restoreMarker();
        throw err;
      }
      await io.sleep(5000);
      continue;
    }
    if (status < 300 || status === 404) return;
    if (attempt >= 4) {
      await restoreMarker();
      const errs = (body?.errors ?? []).map((e) => e.message).join("; ");
      throw new Error(`bucket delete HTTP ${status} ${errs} (${emptied.warnings.join("; ")})`);
    }
    // The catalog may still be purging dropped tables: wait and empty again.
    await io.sleep(5000);
  }
}

/**
 * Deletes the bucket's R2 Data Catalog record (issue #351) with `force=true`. Without force,
 * Cloudflare answers 409 WarehouseNotEmpty while any namespace or table is still registered
 * (seen live, 2026-12-18), which happens when the earlier drop failed (only a warning). The
 * bucket is deleted right after, so force removes nothing a user keeps. A 404 counts as gone;
 * a 409 (busy, protected, over the force limit) or any other error stays a warning and never
 * stops the teardown. Exactly one POST per run (no retry). Returns true only when removal is
 * established: a 2xx answer that is not `success: false`, or a strict read that answers 404.
 */
async function deleteCatalogRecord(
  api: CloudflareApi,
  bucket: string,
  warnings: string[],
): Promise<boolean> {
  const path = `/basin-catalog/${bucket}/delete?force=true`;
  try {
    const res = await api.raw("POST", path, undefined, { maxAttempts: 1 });
    if (res.status < 300 && res.body?.success !== false) return true;
    if (res.status !== 404) {
      const errs = (res.body?.errors ?? []).map((e) => e.message).join("; ");
      warnings.push(`catalog record delete: HTTP ${res.status}${errs ? ` ${errs}` : ""}`);
    }
  } catch (err) {
    warnings.push(`catalog record delete: ${err instanceof Error ? err.message : String(err)}`);
  }
  const left = await api.catalogRecord(bucket);
  if (left.kind === "absent") return true;
  warnings.push(
    left.kind === "present"
      ? `R2 Data Catalog record of ${bucket} is still there (status ${left.status})`
      : `could not confirm that the R2 Data Catalog record of ${bucket} is gone: ${left.detail}`,
  );
  return false;
}
