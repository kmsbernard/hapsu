/**
 * Emptying an instance's bucket before it can be deleted, ported from provision.py:
 *
 * 1. drop the Iceberg tables through the catalog's REST API (with purge), so the catalog stops
 *    referencing the files;
 * 2. delete every object through R2's S3 API (DeleteObjects, 1,000 keys per call);
 * 3. abort incomplete multipart uploads, which no object listing shows: the catalog can leave
 *    one behind and R2 then refuses to delete the bucket as "not empty".
 *
 * S3 credentials are derived from the API token (access key = token ID, secret = SHA-256 of
 * the token), as in gdpr/store.ts.
 */

import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { r2CredentialsFromToken } from "../gdpr/store.ts";
import { fetchWithRetry, type RetryDeps } from "../net.ts";
import { NAMESPACE } from "./naming.ts";

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

function encodeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function tags(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map(
    (m) => m[1] as string,
  );
}

/** Drops every table in the Hapsu namespace, then the namespace. Errors become warnings. */
export async function dropTables(
  catalogUri: string,
  warehouse: string,
  token: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps = {},
): Promise<{ dropped: string[]; warnings: string[] }> {
  const dropped: string[] = [];
  const warnings: string[] = [];
  const auth = { authorization: `Bearer ${token}` };
  const call = (url: string, init?: RequestInit) =>
    fetchWithRetry((signal) => fetchImpl(url, { ...init, signal }), {
      idempotent: true,
      ...(init?.signal ? { signal: init.signal } : {}),
      secrets: [token],
      ...retry,
    }).then((r) => r.response);
  try {
    const cfg = await call(`${catalogUri}/v1/config?warehouse=${encodeURIComponent(warehouse)}`, {
      headers: auth,
    });
    if (cfg.status !== 200) throw new Error(`catalog config HTTP ${cfg.status}`);
    const prefix = ((await cfg.json()) as { overrides?: { prefix?: string } }).overrides?.prefix;
    const base = prefix ? `${catalogUri}/v1/${prefix}` : `${catalogUri}/v1`;
    const list = await call(`${base}/namespaces/${NAMESPACE}/tables`, { headers: auth });
    if (list.status === 404) {
      await list.body?.cancel();
      return { dropped, warnings };
    }
    if (list.status !== 200) throw new Error(`list tables HTTP ${list.status}`);
    const ids = ((await list.json()) as { identifiers?: { name?: string }[] }).identifiers ?? [];
    for (const id of ids) {
      if (!id.name) continue;
      const res = await call(
        `${base}/namespaces/${NAMESPACE}/tables/${encodeURIComponent(id.name)}?purgeRequested=true`,
        { method: "DELETE", headers: auth },
      );
      await res.body?.cancel();
      if (res.status < 300 || res.status === 404) dropped.push(`${NAMESPACE}.${id.name}`);
      else warnings.push(`drop ${NAMESPACE}.${id.name}: HTTP ${res.status}`);
    }
    const ns = await call(`${base}/namespaces/${NAMESPACE}`, {
      method: "DELETE",
      headers: auth,
    });
    await ns.body?.cancel();
  } catch (err) {
    warnings.push(`catalog: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { dropped, warnings };
}

export async function emptyBucket(options: {
  accountId: string;
  bucket: string;
  /** Token with R2 write on the bucket (S3 credentials are derived from it). */
  storageToken: string;
  fetch: typeof fetch;
  /** Overrides the S3 endpoint (tests). */
  endpoint?: string;
  retry?: RetryDeps;
}): Promise<{ deletedObjects: number; abortedUploads: number; warnings: string[] }> {
  const warnings: string[] = [];
  const retry = options.retry ?? {};
  const creds = await r2CredentialsFromToken(
    options.storageToken,
    options.accountId,
    options.fetch,
    retry,
  );
  const client = new AwsClient({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    service: "s3",
    region: "auto",
  });
  const endpoint = options.endpoint ?? `https://${options.accountId}.r2.cloudflarestorage.com`;
  const bucketUrl = `${endpoint}/${encodeURIComponent(options.bucket)}`;
  const send = async (url: string, init: RequestInit = {}) => {
    const { response } = await fetchWithRetry(
      async (signal) => {
        // Re-sign on every attempt so the SigV4 timestamp and Request body stay fresh.
        const signed = await client.sign(url, init);
        return options.fetch(signed, { signal });
      },
      {
        // All S3 calls here (ListObjectsV2, DeleteObjects by explicit keys, ListMultipartUploads,
        // AbortMultipartUpload) are idempotent.
        idempotent: true,
        secrets: [options.storageToken, options.accountId, creds.secretAccessKey],
        ...retry,
      },
    );
    return response;
  };

  let deletedObjects = 0;
  let token: string | undefined;
  for (let round = 0; round < 100_000; round++) {
    const q = new URLSearchParams({ "list-type": "2", "max-keys": "1000" });
    if (token) q.set("continuation-token", token);
    const res = await send(`${bucketUrl}?${q}`);
    const xml = await res.text();
    if (res.status !== 200) {
      warnings.push(`list objects: HTTP ${res.status}`);
      break;
    }
    const keys = tags(xml, "Key").map(decodeXml);
    if (keys.length > 0) {
      const body = `<Delete><Quiet>true</Quiet>${keys.map((k) => `<Object><Key>${encodeXml(k)}</Key></Object>`).join("")}</Delete>`;
      const md5 = createHash("md5").update(body).digest("base64");
      const del = await send(`${bucketUrl}?delete`, {
        method: "POST",
        body,
        headers: { "content-md5": md5, "content-type": "application/xml" },
      });
      const delXml = await del.text();
      if (del.status !== 200) {
        warnings.push(`delete objects: HTTP ${del.status}`);
        break;
      }
      const failed = tags(delXml, "Error").length;
      deletedObjects += keys.length - failed;
      if (failed > 0) warnings.push(`${failed} objects could not be deleted`);
    }
    token = tags(xml, "NextContinuationToken")[0];
    if (tags(xml, "IsTruncated")[0] !== "true" || !token) break;
  }

  let abortedUploads = 0;
  for (let round = 0; round < 1000; round++) {
    const res = await send(`${bucketUrl}?uploads`);
    const xml = await res.text();
    if (res.status !== 200) {
      warnings.push(`list multipart uploads: HTTP ${res.status}`);
      break;
    }
    const uploads = tags(xml, "Upload").map((u) => ({
      key: decodeXml(tags(u, "Key")[0] ?? ""),
      id: decodeXml(tags(u, "UploadId")[0] ?? ""),
    }));
    if (uploads.length === 0) break;
    let progressed = false;
    for (const u of uploads) {
      const q = new URLSearchParams({ uploadId: u.id });
      const keyPath = u.key.split("/").map(encodeURIComponent).join("/");
      const abort = await send(`${bucketUrl}/${keyPath}?${q}`, { method: "DELETE" });
      await abort.body?.cancel();
      if (abort.status < 300 || abort.status === 404) {
        abortedUploads++;
        progressed = true;
      } else warnings.push(`abort multipart upload: HTTP ${abort.status}`);
    }
    if (!progressed) break;
  }
  return { deletedObjects, abortedUploads, warnings };
}
