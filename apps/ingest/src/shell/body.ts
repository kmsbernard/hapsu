import type { BodyEncoding } from "../adapters/types.ts";

export interface BodyLimits {
  /** Bytes after decompression. */
  maxBodyBytes: number;
  /** Bytes as received. */
  maxWireBytes: number;
}

export type BodyReadFailure =
  /** More than `maxBodyBytes` after decompression (a gzip bomb ends here). */
  | "body_too_large"
  /** More than `maxWireBytes` on the wire. */
  | "wire_too_large"
  /** Not valid gzip. */
  | "bad_gzip"
  /** The stream failed for another reason (client went away). */
  | "read_failed";

/** The encoding a body was actually read with: `detect` resolved to one of these. */
export type ReadEncoding = Exclude<BodyEncoding, "detect">;

export type BodyReadResult =
  | {
      readonly ok: true;
      readonly body: Uint8Array;
      readonly wireBytes: number;
      readonly encoding: ReadEncoding;
    }
  | {
      readonly ok: false;
      readonly reason: BodyReadFailure;
      readonly wireBytes: number;
      readonly encoding: ReadEncoding;
    };

/** First two bytes of every gzip member (RFC 1952). No JSON text starts with them. */
const GZIP_MAGIC = [0x1f, 0x8b] as const;

class WireLimitExceeded extends Error {
  override name = "WireLimitExceeded";
}

class BodyLimitExceeded extends Error {
  override name = "BodyLimitExceeded";
}

class SourceReadError extends Error {
  override name = "SourceReadError";
}

/** Collects chunks up to a byte limit. */
class Collector {
  private readonly chunks: Uint8Array[] = [];
  total = 0;
  constructor(private readonly limit: number) {}

  add(chunk: Uint8Array): void {
    this.total += chunk.byteLength;
    if (this.total > this.limit) throw new BodyLimitExceeded();
    this.chunks.push(chunk);
  }

  bytes(): Uint8Array {
    const body = new Uint8Array(this.total);
    let offset = 0;
    for (const chunk of this.chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  }
}

/**
 * Reads a request body, decompressing gzip as a stream, and stops as soon as either limit is
 * passed.
 *
 * The body is pulled one chunk at a time by hand rather than piped: a pipe reads ahead as far
 * as the decompressor accepts input, which for a gzip bomb means inflating far past the limit
 * into memory. Here a wire chunk is pulled only after the decompressor's output for the
 * previous one has been read and counted, so at most one wire chunk's worth of output is
 * inflated beyond `maxBodyBytes`, and at most one chunk is read beyond `maxWireBytes`. On a
 * limit both streams are cancelled and the rest of the body is never read.
 */
export async function readBody(
  stream: ReadableStream<Uint8Array> | null,
  encoding: BodyEncoding,
  limits: BodyLimits,
): Promise<BodyReadResult> {
  let actual: ReadEncoding = encoding === "gzip" ? "gzip" : "identity";
  if (stream === null) return { ok: true, body: new Uint8Array(0), wireBytes: 0, encoding: actual };

  const source = stream.getReader();
  let wireBytes = 0;
  // Chunks read ahead to detect the encoding, handed back out before the stream is read again.
  const peeked: Uint8Array[] = [];
  let sourceError: SourceReadError | null = null;
  const readWire = async (): Promise<Uint8Array | null> => {
    if (sourceError !== null) throw sourceError;
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await source.read();
    } catch (cause) {
      sourceError = new SourceReadError("source stream read failed", { cause });
      throw sourceError;
    }
    if (next.done) return null;
    wireBytes += next.value.byteLength;
    if (wireBytes > limits.maxWireBytes) throw new WireLimitExceeded();
    return next.value;
  };
  const nextWireChunk = async (): Promise<Uint8Array | null> => peeked.shift() ?? readWire();

  const collected = new Collector(limits.maxBodyBytes);
  try {
    if (encoding === "detect") {
      // The magic number may be split across chunks, so read until two bytes are in hand.
      const head: number[] = [];
      while (head.length < GZIP_MAGIC.length) {
        const chunk = await readWire();
        if (chunk === null) break;
        peeked.push(chunk);
        head.push(...chunk.subarray(0, GZIP_MAGIC.length - head.length));
      }
      if (GZIP_MAGIC.every((byte, i) => head[i] === byte)) actual = "gzip";
    }
    if (actual === "gzip") await inflate(nextWireChunk, collected);
    else
      for (let c = await nextWireChunk(); c !== null; c = await nextWireChunk()) collected.add(c);
  } catch (error) {
    await source.cancel().catch(() => {});
    if (error instanceof WireLimitExceeded)
      return { ok: false, reason: "wire_too_large", wireBytes, encoding: actual };
    if (error instanceof BodyLimitExceeded)
      return { ok: false, reason: "body_too_large", wireBytes, encoding: actual };
    if (error instanceof SourceReadError)
      return { ok: false, reason: "read_failed", wireBytes, encoding: actual };
    const reason = actual === "gzip" ? "bad_gzip" : "read_failed";
    return { ok: false, reason, wireBytes, encoding: actual };
  }
  return { ok: true, body: collected.bytes(), wireBytes, encoding: actual };
}

/**
 * Feeds wire chunks to a DecompressionStream in lockstep with reading its output: one write
 * at a time, and a new one only while a read of the output is waiting. Input is therefore
 * never far ahead of the output that has been counted.
 */
async function inflate(
  nextWireChunk: () => Promise<Uint8Array | null>,
  collected: Collector,
): Promise<void> {
  const inflater = new DecompressionStream("gzip") as ReadableWritablePair<
    Uint8Array,
    BufferSource
  >;
  const writer = inflater.writable.getWriter();
  const reader = inflater.readable.getReader();
  let inputDone = false;
  let feeding: Promise<void> | null = null;

  // Writes the next wire chunk, or closes the input at the end of the body.
  const feed = async (): Promise<void> => {
    const chunk = await nextWireChunk();
    if (chunk === null) {
      inputDone = true;
      await writer.close();
    } else {
      await writer.write(chunk);
    }
  };

  try {
    for (;;) {
      const read = reader.read();
      let result: ReadableStreamReadResult<Uint8Array> | null = null;
      while (result === null) {
        if (feeding === null && !inputDone) {
          const current = feed().finally(() => {
            if (feeding === current) feeding = null;
          });
          // Observed below; this only keeps an abandoned write's failure from going unhandled.
          current.catch(() => {});
          feeding = current;
        }
        result = await (feeding === null ? read : Promise.race([read, feeding.then(() => null)]));
      }
      if (result.done) return;
      collected.add(result.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    throw error;
  }
}
