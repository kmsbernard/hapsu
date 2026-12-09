import { describe, expect, it } from "vitest";
import { readBody } from "../../src/shell/body.ts";
import { ConfigError, DEFAULT_SHELL_LIMITS, shellLimits } from "../../src/shell/config.ts";
import { geoFromCf } from "../../src/shell/geo.ts";
import { SecretKeyResolver } from "../../src/shell/keys.ts";
import { gzip } from "./helpers.ts";

const encoder = new TextEncoder();

/** A stream that hands out `chunks` one per pull and records how many were pulled. */
function pulled(chunks: Uint8Array[]) {
  const state = { pulls: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[state.pulls];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        state.pulls++;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

function split(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.byteLength; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

describe("readBody", () => {
  const limits = { maxBodyBytes: 1000, maxWireBytes: 1000 };

  it("reads an identity body", async () => {
    const result = await readBody(new Blob(["hello"]).stream(), "identity", limits);
    expect(result).toEqual({
      ok: true,
      body: encoder.encode("hello"),
      wireBytes: 5,
      encoding: "identity",
    });
  });

  it("reads no body as empty", async () => {
    expect(await readBody(null, "identity", limits)).toEqual({
      ok: true,
      body: new Uint8Array(0),
      wireBytes: 0,
      encoding: "identity",
    });
  });

  /** A stream that delivers `bytes` in chunks of `size`. */
  function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
        controller.close();
      },
    });
  }

  it.each([
    [1, "the magic number split across two chunks"],
    [2, "the magic number alone in the first chunk"],
    [4096, "one chunk"],
  ])("detect: gzip bytes are inflated (chunks of %i: %s)", async (size) => {
    const compressed = await gzip("x".repeat(900));
    const result = await readBody(chunked(compressed, size), "detect", limits);
    expect(result).toMatchObject({ ok: true, encoding: "gzip", wireBytes: compressed.byteLength });
    expect(result.ok && new TextDecoder().decode(result.body)).toBe("x".repeat(900));
  });

  it.each([
    ["JSON", '{"a":1}'],
    ["one byte", "{"],
    ["nothing", ""],
    // 0x1f alone is not the magic number.
    ["a control character first", "\u001f{}"],
  ])("detect: %s is read as it is", async (_name, text) => {
    const result = await readBody(chunked(encoder.encode(text), 1), "detect", limits);
    expect(result).toEqual({
      ok: true,
      body: encoder.encode(text),
      wireBytes: encoder.encode(text).byteLength,
      encoding: "identity",
    });
  });

  it("detect: the limits hold whichever way the body is read", async () => {
    const bomb = await gzip("y".repeat(1001));
    expect(await readBody(chunked(bomb, 1), "detect", limits)).toMatchObject({
      ok: false,
      reason: "body_too_large",
      encoding: "gzip",
    });
    const plain = encoder.encode("z".repeat(1001));
    expect(await readBody(chunked(plain, 64), "detect", limits)).toMatchObject({
      ok: false,
      reason: "wire_too_large",
      encoding: "identity",
    });
  });

  it("detect: bytes that start like gzip but are not: bad_gzip", async () => {
    const fake = new Uint8Array([0x1f, 0x8b, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await readBody(chunked(fake, 3), "detect", limits)).toMatchObject({
      ok: false,
      reason: "bad_gzip",
    });
  });

  it("decompresses gzip", async () => {
    const compressed = await gzip("x".repeat(900));
    const result = await readBody(new Blob([compressed]).stream(), "gzip", limits);
    expect(result.ok && new TextDecoder().decode(result.body)).toBe("x".repeat(900));
    expect(result.wireBytes).toBe(compressed.byteLength);
  });

  it("accepts exactly the limit and rejects one byte more", async () => {
    const at = await readBody(new Blob([await gzip("y".repeat(1000))]).stream(), "gzip", limits);
    expect(at.ok).toBe(true);
    const over = await readBody(new Blob([await gzip("y".repeat(1001))]).stream(), "gzip", limits);
    expect(over).toMatchObject({ ok: false, reason: "body_too_large" });
  });

  it("stops pulling a gzip bomb once the decompressed limit is passed", async () => {
    // 64 MB of zeros, compressed, fed 256 bytes per pull.
    const zeros = new Uint8Array(1 << 20);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 64; i++) controller.enqueue(zeros);
        controller.close();
      },
    });
    const bomb = new Uint8Array(
      await new Response(source.pipeThrough(new CompressionStream("gzip"))).arrayBuffer(),
    );
    const chunks = split(bomb, 256);
    const { stream, state } = pulled(chunks);
    const result = await readBody(stream, "gzip", {
      maxBodyBytes: 5_000_000,
      maxWireBytes: 5_000_000,
    });
    expect(result).toMatchObject({ ok: false, reason: "body_too_large" });
    // ~5 KB of input inflates to 5 MB; far less than the 64 KB bomb is pulled.
    expect(state.pulls).toBeLessThan(chunks.length / 4);
    expect(result.wireBytes).toBeLessThan(bomb.byteLength / 4);
  });

  it("stops pulling once the wire limit is passed", async () => {
    const chunks = split(new Uint8Array(10_000), 100);
    const { stream, state } = pulled(chunks);
    const result = await readBody(stream, "identity", {
      maxBodyBytes: 1_000_000,
      maxWireBytes: 1000,
    });
    expect(result).toMatchObject({ ok: false, reason: "wire_too_large" });
    expect(state.pulls).toBeLessThan(20);
  });

  it("reports bytes that are not gzip", async () => {
    const result = await readBody(new Blob(["not gzip at all"]).stream(), "gzip", limits);
    expect(result).toMatchObject({ ok: false, reason: "bad_gzip" });
  });

  it("reports a truncated gzip stream", async () => {
    const compressed = await gzip("z".repeat(500));
    const truncated = compressed.slice(0, compressed.byteLength - 8);
    const result = await readBody(new Blob([truncated]).stream(), "gzip", limits);
    expect(result).toMatchObject({ ok: false, reason: "bad_gzip", encoding: "gzip" });
  });

  it("reports an interrupted gzip upload as read_failed, not bad_gzip", async () => {
    const compressed = await gzip("a".repeat(500));
    const prefix = compressed.slice(0, Math.floor(compressed.byteLength / 2));
    let pulls = 0;
    const midStreamError = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls === 0) {
          pulls++;
          controller.enqueue(prefix);
          return;
        }
        controller.error(new Error("connection reset by peer"));
      },
    });
    const result = await readBody(midStreamError, "gzip", limits);
    expect(result).toMatchObject({
      ok: false,
      reason: "read_failed",
      encoding: "gzip",
      wireBytes: prefix.byteLength,
    });

    const immediateError = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("client aborted before first byte"));
      },
    });
    expect(await readBody(immediateError, "gzip", limits)).toMatchObject({
      ok: false,
      reason: "read_failed",
      encoding: "gzip",
      wireBytes: 0,
    });
  });

  it("detect: reports an interrupted gzip upload after magic bytes as read_failed", async () => {
    const compressed = await gzip("b".repeat(500));
    const prefix = compressed.slice(0, Math.floor(compressed.byteLength / 2));
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls === 0) {
          pulls++;
          controller.enqueue(prefix);
          return;
        }
        controller.error(new Error("upload interrupted"));
      },
    });
    expect(await readBody(stream, "detect", limits)).toMatchObject({
      ok: false,
      reason: "read_failed",
      encoding: "gzip",
      wireBytes: prefix.byteLength,
    });

    const beforeMagic = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("upload interrupted during peek"));
      },
    });
    expect(await readBody(beforeMagic, "detect", limits)).toMatchObject({
      ok: false,
      reason: "read_failed",
      encoding: "identity",
      wireBytes: 0,
    });
  });

  it("reports an interrupted identity upload as read_failed", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls === 0) {
          pulls++;
          controller.enqueue(encoder.encode('{"partial":'));
          return;
        }
        controller.error(new Error("socket closed"));
      },
    });
    expect(await readBody(stream, "identity", limits)).toMatchObject({
      ok: false,
      reason: "read_failed",
      encoding: "identity",
      wireBytes: 11,
    });
  });
});

describe("SecretKeyResolver", () => {
  const secret = JSON.stringify({ key_a: "proj_1", key_b: "proj_1", key_c: "proj_2" });

  it("resolves each key to its project, several keys per project", async () => {
    const resolver = await SecretKeyResolver.fromSecret(secret);
    expect((await resolver.resolve("key_a"))?.projectId).toBe("proj_1");
    expect((await resolver.resolve("key_b"))?.projectId).toBe("proj_1");
    expect((await resolver.resolve("key_c"))?.projectId).toBe("proj_2");
  });

  it("answers null for unknown keys, prefixes and case changes", async () => {
    const resolver = await SecretKeyResolver.fromSecret(secret);
    for (const key of ["key_d", "key_", "KEY_A", "key_a ", ""]) {
      expect(await resolver.resolve(key)).toBeNull();
    }
  });

  it("gives each key a distinct limiter key that does not contain it", async () => {
    const resolver = await SecretKeyResolver.fromSecret(secret);
    const a = await resolver.resolve("key_a");
    const b = await resolver.resolve("key_b");
    expect(a?.limiterKey).toMatch(/^[0-9a-f]{32}$/);
    expect(a?.limiterKey).not.toBe(b?.limiterKey);
    expect(a?.limiterKey).not.toContain("key_a");
  });

  it.each([
    ["unset", undefined],
    ["empty", " "],
    ["not JSON", "{key_a: proj_1}"],
    ["an array", '["key_a"]'],
    ["no keys", "{}"],
    ["a non-string project", '{"key_a": 1}'],
    ["an empty project", '{"key_a": ""}'],
    ["an empty key", '{"": "proj_1"}'],
  ])("rejects a secret that is %s without echoing it", async (_, raw) => {
    const error = await SecretKeyResolver.fromSecret(raw).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).not.toContain("key_a");
    expect((error as Error).message).not.toContain("proj_1");
  });
});

describe("shellLimits", () => {
  it("defaults when vars are absent", () => {
    expect(shellLimits({} as never)).toEqual(DEFAULT_SHELL_LIMITS);
    expect(DEFAULT_SHELL_LIMITS).toEqual({
      maxBodyBytes: 5_000_000,
      maxWireBytes: 5_000_000,
      maxBatchEvents: 1_000,
      maxOutputBytes: 10 * 1024 * 1024,
    });
  });

  it("reads string and number vars", () => {
    expect(
      shellLimits({
        MAX_BODY_BYTES: "1000",
        MAX_WIRE_BYTES: 2000,
        MAX_BATCH_EVENTS: "10",
        MAX_OUTPUT_BYTES: "5000",
      } as never),
    ).toEqual({ maxBodyBytes: 1000, maxWireBytes: 2000, maxBatchEvents: 10, maxOutputBytes: 5000 });
  });

  it.each([
    [{ MAX_BATCH_EVENTS: "0" }],
    [{ MAX_OUTPUT_BYTES: "0" }],
    [{ MAX_BATCH_EVENTS: "1.5" }],
    [{ MAX_WIRE_BYTES: "-1" }],
    [{ MAX_BODY_BYTES: "5000001" }],
  ])("rejects %o", (vars) => {
    expect(() => shellLimits(vars as never)).toThrow(ConfigError);
  });
});

describe("geoFromCf", () => {
  it("takes country, region and city", () => {
    expect(
      geoFromCf({ country: "KR", region: "Seoul", city: "Seoul", latitude: "37.5" } as never),
    ).toEqual({ country: "KR", region: "Seoul", city: "Seoul" });
  });

  it("is null without request.cf or without any of the three", () => {
    expect(geoFromCf(undefined)).toBeNull();
    expect(geoFromCf({ colo: "ICN" } as never)).toBeNull();
  });

  it("keeps partial geo", () => {
    expect(geoFromCf({ country: "T1" } as never)).toEqual({
      country: "T1",
      region: null,
      city: null,
    });
  });
});
