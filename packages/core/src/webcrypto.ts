// Minimal typings for the Web APIs core uses. They exist in both Cloudflare Workers and Node 22,
// but the shared tsconfig only loads the ES2022 lib, so we declare just what we call instead of
// pulling in DOM or Node typings (which would let Node-only APIs slip into core unnoticed).

interface WebCrypto {
  readonly subtle: { digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer> };
  randomUUID(): string;
}

interface WebGlobals {
  readonly crypto: WebCrypto;
  readonly TextEncoder: new () => { encode(input: string): Uint8Array };
}

const web = globalThis as unknown as WebGlobals;
const encoder = new web.TextEncoder();

/** UTF-8 bytes of a string. Lone surrogates become U+FFFD, as TextEncoder specifies. */
export function utf8(input: string): Uint8Array {
  return encoder.encode(input);
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of `input`. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await web.crypto.subtle.digest("SHA-256", utf8(input)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** RFC 4122 version 4 UUID from the platform CSPRNG. */
export function randomUuid(): string {
  return web.crypto.randomUUID();
}
