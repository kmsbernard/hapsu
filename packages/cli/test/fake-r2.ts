/**
 * In-memory R2 behind a fetch function: the S3 object API for GET and PUT with R2's
 * conditional-write semantics, plus the token verify endpoint the CLI derives S3 keys from.
 *
 * - ETags are `"<md5>"`. A GET that does not ask for `Accept-Encoding: identity` gets the
 *   weak form `W/"<md5>"`, as R2 does for a gzip-accepting read.
 * - `If-Match` uses strong comparison: a weak ETag never matches; a missing object fails.
 * - `If-None-Match: *` fails when the object exists. Failures are 412 PreconditionFailed.
 * - `beforePut` runs before a PUT's preconditions are checked, so a test can slip another
 *   writer in between a read and the write that depends on it.
 */

import { createHash } from "node:crypto";

export const TOKEN = "test-token-value-0123456789";
export const TOKEN_ID = "tokid0123456789abcdef";
export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const BUCKET = "data-bucket";

export interface LoggedRequest {
  readonly method: string;
  readonly key: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
}

export class FakeR2 {
  readonly objects = new Map<string, Uint8Array>();
  readonly log: LoggedRequest[] = [];
  beforePut?: (key: string, putNumber: number) => Promise<void>;
  /** Force every GET to return a weak ETag, whatever it asked for. */
  alwaysWeakEtag = false;
  private puts = 0;

  /** The one bucket this fake serves; any other bucket is 404. */
  constructor(readonly bucket: string = BUCKET) {}

  static etagOf(data: Uint8Array): string {
    return `"${createHash("md5").update(data).digest("hex")}"`;
  }

  /** Sets an object directly (no preconditions). */
  set(key: string, data: string): void {
    this.objects.set(key, new TextEncoder().encode(data));
  }

  text(key: string): string | undefined {
    const d = this.objects.get(key);
    return d ? new TextDecoder().decode(d) : undefined;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const headers = Object.fromEntries(request.headers.entries());

    if (url.hostname === "api.cloudflare.com") {
      const ok =
        headers.authorization === `Bearer ${TOKEN}` && url.pathname.endsWith("/tokens/verify");
      return Response.json(
        ok ? { success: true, result: { id: TOKEN_ID, status: "active" } } : { success: false },
        {
          status: ok ? 200 : 401,
        },
      );
    }
    if (url.hostname !== `${ACCOUNT}.r2.cloudflarestorage.com`) {
      return new Response("unexpected host", { status: 599 });
    }
    const [, bucket, ...rest] = url.pathname.split("/");
    const key = rest.map(decodeURIComponent).join("/");
    const respond = (
      status: number,
      body: ConstructorParameters<typeof Response>[0] = null,
      extra: Record<string, string> = {},
    ) => {
      this.log.push({ method: request.method, key, headers, status });
      return new Response(body, { status, headers: extra });
    };
    if (bucket !== this.bucket) return respond(404);
    if (!headers.authorization?.startsWith(`AWS4-HMAC-SHA256 Credential=${TOKEN_ID}/`))
      return respond(403);

    if (request.method === "GET") {
      const data = this.objects.get(key);
      if (!data) return respond(404);
      const etag = FakeR2.etagOf(data);
      const weak = this.alwaysWeakEtag || headers["accept-encoding"] !== "identity";
      return respond(200, data.slice(), { etag: weak ? `W/${etag}` : etag });
    }
    if (request.method === "PUT") {
      const body = new Uint8Array(await request.arrayBuffer());
      this.puts += 1;
      await this.beforePut?.(key, this.puts);
      const current = this.objects.get(key);
      const ifMatch = headers["if-match"];
      const ifNoneMatch = headers["if-none-match"];
      if (ifNoneMatch === "*" && current)
        return respond(412, "<Error><Code>PreconditionFailed</Code></Error>");
      if (ifMatch !== undefined) {
        const candidates = ifMatch.split(",").map((s) => s.trim());
        const strong = current ? FakeR2.etagOf(current) : null;
        const matched =
          current !== undefined &&
          candidates.some((c) => c === "*" || (!c.startsWith("W/") && c === strong));
        if (!matched) return respond(412, "<Error><Code>PreconditionFailed</Code></Error>");
      }
      this.objects.set(key, body);
      return respond(200, null, { etag: FakeR2.etagOf(body) });
    }
    return respond(405);
  };
}
