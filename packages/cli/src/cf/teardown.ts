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
 * 6. the bucket: drop the Iceberg tables, disable the catalog, delete every object and abort
 *    incomplete multipart uploads, then delete the bucket (retried while R2 says not empty).
 *
 * Then a fresh listing proves nothing with the instance name is left, Durable Object
 * namespaces included (the API has no call to delete one on its own: a namespace left after
 * its Worker is reported as a leftover). Only names that match the
 * instance scheme (naming.ts) are ever touched; everything is looked up by exact name.
 */

import { EXIT_FAILED, EXIT_OK, type Io, redacting, UsageError } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import { CloudflareApi } from "./api.ts";
import {
  type AuthSourceKind,
  createStoredAuthManager,
  shouldSkipConfigWrite,
} from "./auth-resolver.ts";
import { dropTables, emptyBucket } from "./bucket.ts";
import { removeInstanceFromConfig } from "./config-store.ts";
import { deps, type Tokens } from "./context.ts";
import { discover, existing, type Snapshot } from "./instance.ts";
import { assertTeardownAllowed, belongsTo, type InstanceNames, TABLES } from "./naming.ts";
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
      (i) => typeof i.name === "string" && belongsTo(i.name.split("/").pop() ?? "", names.instance),
    );
  } catch {
    return "could not parse the image listing";
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Runs the teardown. `confirmed` skips the prompt (the caller already confirmed, for example
 * a failed init whose operator typed the name).
 */
export async function runTeardown(
  o: TeardownOptions,
  rawIo: Io,
  confirmed: boolean,
  options: { yes?: boolean; dryRun?: boolean } = {},
): Promise<number> {
  // Before any account call, including a dry run. Init's failure path comes through here too.
  assertTeardownAllowed(o.names.instance);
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

  const before = await discover(api, n).catch((err: unknown) => {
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
  const doomed = [...existing(before, n), ...imageLines];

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
    if (o.json)
      io.stdout(
        `${JSON.stringify({ ok: verificationErrors.length === 0, instance: n.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), deleted: [], leftovers: [], verificationErrors }, null, 2)}\n`,
      );
    return verificationErrors.length === 0 ? EXIT_OK : EXIT_FAILED;
  }

  io.stderr(
    `This permanently deletes ${n.instance}, including every event in its tables:\n` +
      `${doomed.map((l) => `  ${l}`).join("\n")}\n`,
  );
  if (options.dryRun) {
    io.stdout("Dry run: nothing was deleted.\n");
    return EXIT_OK;
  }
  if (!confirmed && !options.yes) {
    if (!rawIo.interactive) {
      throw new UsageError(
        "refusing an irreversible teardown without confirmation: pass --yes (no terminal to ask on)",
      );
    }
    const answer = await rawIo.prompt(`Type the instance name (${n.instance}) to delete it: `);
    if (answer.trim() !== n.instance) {
      io.stderr("Not confirmed: nothing was deleted.\n");
      return EXIT_FAILED;
    }
  }

  const warnings: string[] = [];
  const timings: { step: string; seconds: number }[] = [];
  const step = async (label: string, fn: () => Promise<void>) => {
    const start = elapsed();
    try {
      await fn();
      say(`${label}: done (${seconds(elapsed() - start)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`${label}: ${msg}`);
      say(`${label}: FAILED ${msg}`);
    }
    timings.push({ step: label, seconds: (elapsed() - start) / 1000 });
  };

  await step("delete container applications", async () => {
    for (const app of before.containerApps) await api.delete(`/containers/applications/${app.id}`);
  });
  if (before.accessApps.length > 0) {
    await step("delete Cloudflare Access applications", async () => {
      for (const app of before.accessApps) await api.deleteAccessApp(app.id);
    });
  } else if (!before.accessReadable) {
    const why = before.accessReadError ? ` (${before.accessReadError})` : "";
    warnings.push(
      before.mcpAccessAud
        ? `Worker ${n.worker.mcp} had ACCESS_AUD set, but Cloudflare Access applications could not be listed${why} — delete any Access app for this instance manually in Zero Trust if needed`
        : `Cloudflare Access applications could not be checked${why} — if this instance used Access, delete its Access app in Zero Trust manually`,
    );
  }
  if (before.domains.length > 0) {
    await step("delete Custom Domains", async () => {
      for (const domain of before.domains) await api.deleteWorkerDomain(domain.id);
    });
  }
  for (const app of ["ingest", "mcp", "jobs"] as const) {
    if (before.workers[app]) {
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
  } else if (typeof images === "string") {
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
  if (before.bucket)
    await step(`delete bucket ${n.bucket} and its data`, () =>
      deleteBucket(o, rawIo, api, before, warnings, d.s3Endpoint, retry),
    );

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
      `${JSON.stringify({ ok: clean, instance: n.instance, ...(o.authSource ? { auth_source: o.authSource } : {}), deleted: doomed, leftovers: left, access_checked: accessChecked, verificationErrors, warnings, steps: timings, total_seconds: total }, null, 2)}\n`,
    );
  } else if (clean) {
    const certNote =
      before.domains.length > 0
        ? "Note: Cloudflare does not automatically delete Advanced Certificates on your zone when Custom Domains are detached.\n"
        : "";
    io.stdout(
      `Teardown of ${n.instance} complete (${seconds(total * 1000)}). A fresh listing finds no bucket, stream, sink, ` +
        `pipeline, Worker,${accessChecked ? " Access application," : ""} Custom Domain, Workflow, container application, Durable Object namespace${Array.isArray(imagesAfter) ? " or registry image" : ""} named ${n.instance}*.\n` +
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
): Promise<void> {
  const n = o.names;
  if (before.catalog?.catalogUri && before.catalog.status === "active") {
    const r = await dropTables(
      before.catalog.catalogUri,
      before.catalog.warehouse,
      o.tokens.data,
      io.fetch,
      retry,
    );
    warnings.push(...r.warnings);
  }
  if (before.catalog) {
    await api.post(`/r2-catalog/${n.bucket}/disable`).catch((err: unknown) => {
      warnings.push(`catalog disable: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  for (let attempt = 1; ; attempt++) {
    const emptied = await emptyBucket({
      accountId: o.accountId,
      bucket: n.bucket,
      storageToken: o.tokens.deploy,
      fetch: io.fetch,
      retry,
      ...(s3Endpoint ? { endpoint: s3Endpoint } : {}),
    });
    const { status, body } = await api.raw("DELETE", `/r2/buckets/${n.bucket}`);
    if (status < 300 || status === 404) return;
    if (attempt >= 4) {
      const errs = (body?.errors ?? []).map((e) => e.message).join("; ");
      throw new Error(`bucket delete HTTP ${status} ${errs} (${emptied.warnings.join("; ")})`);
    }
    // The catalog may still be purging dropped tables: wait and empty again.
    await io.sleep(5000);
  }
}
