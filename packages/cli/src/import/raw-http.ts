/**
 * A `fetch` that hands over the response body exactly as received.
 *
 * Node's `fetch` decompresses gzip with a lenient final flush: a body cut in half, or missing its
 * CRC trailer, ends as a normal, shorter stream. An import cannot tell that from a complete
 * export, so it needs the raw bytes and its own strict gunzip.
 */

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/** The server answered with a redirect and the request said `redirect: "error"`. */
export class RedirectRefusedError extends Error {
  override name = "RedirectRefusedError";
}

/**
 * Supports what the Mixpanel requests use: GET, or POST with a string body, plus headers, `signal`
 * and `redirect: "error"`.
 */
export const rawFetch: typeof fetch = async (input, init = {}) => {
  const method = init.method ?? "GET";
  const body = init.body ?? undefined;
  const supported =
    method === "GET" ? body === undefined : method === "POST" && typeof body === "string";
  if (init.redirect !== "error" || !supported) {
    throw new TypeError(
      'rawFetch supports only GET, or POST with a string body, and redirect: "error"',
    );
  }
  const url = new URL(input instanceof Request ? input.url : input);
  const request = url.protocol === "http:" ? httpRequest : httpsRequest;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        headers: Object.fromEntries(new Headers(init.headers)),
        ...(init.signal ? { signal: init.signal } : {}),
      },
      resolve,
    );
    req.on("error", reject);
    req.end(body);
  });
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    response.destroy();
    throw new RedirectRefusedError(`refused to follow an HTTP ${status} redirect`);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const hasBody = status !== 204 && status !== 205;
  if (!hasBody) response.resume();
  return new Response(hasBody ? (Readable.toWeb(response) as ReadableStream) : null, {
    status,
    headers,
  });
};
