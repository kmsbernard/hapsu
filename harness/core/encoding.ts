// Pure Web-Standard encoding helpers (no Node APIs so they work in both workerd and Node).

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function utf8ToBytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  // Chunked conversion avoids call-stack limits on large payloads.
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (b64.length === 0) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isGzipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const DEFAULT_MAX_GUNZIP_BYTES = 5 * 1024 * 1024;

// RFC 1951 DEFLATE tables.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
] as const;
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
] as const;
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
] as const;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC32_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface HuffmanTree {
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
  readonly maxBits: number;
}

type HuffmanTreeKind = "code_length" | "literal" | "distance";

function buildHuffmanTree(lengths: readonly number[], kind: HuffmanTreeKind): HuffmanTree {
  const maxBits = kind === "code_length" ? 7 : 15;
  const counts = new Uint16Array(maxBits + 1);
  for (const len of lengths) {
    if (len < 0 || len > maxBits) throw new Error("Invalid Huffman code length");
    if (len > 0) counts[len] = (counts[len] as number) + 1;
  }

  let left = 1;
  for (let bits = 1; bits <= maxBits; bits++) {
    left = (left << 1) - (counts[bits] as number);
    if (left < 0) {
      throw new Error(`Oversubscribed DEFLATE ${kind} Huffman tree`);
    }
  }

  const offsets = new Uint16Array(maxBits + 1);
  let total = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    offsets[bits] = total;
    total += counts[bits] as number;
  }

  if (left > 0) {
    const isSingleBit1 = total === 1 && counts[1] === 1;
    const allowedIncomplete =
      (kind === "distance" && (total === 0 || isSingleBit1)) ||
      (kind === "literal" && isSingleBit1);
    if (!allowedIncomplete) {
      throw new Error(`Incomplete DEFLATE ${kind} Huffman tree`);
    }
  }

  const symbols = new Uint16Array(total);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym] as number;
    if (len > 0) {
      const idx = offsets[len] as number;
      symbols[idx] = sym;
      offsets[len] = idx + 1;
    }
  }
  return { counts, symbols, maxBits };
}

const FIXED_LIT_LEN_TREE = buildHuffmanTree(
  Array.from({ length: 288 }, (_, i) => (i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8)),
  "literal",
);
const FIXED_DIST_TREE = buildHuffmanTree(
  Array.from({ length: 32 }, () => 5),
  "distance",
);

class BitReader {
  readonly bytes: Uint8Array;
  pos: number;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(bytes: Uint8Array, pos: number) {
    this.bytes = bytes;
    this.pos = pos;
  }

  readBits(n: number): number {
    while (this.bitCount < n) {
      if (this.pos >= this.bytes.length) throw new Error("Unexpected end of DEFLATE stream");
      this.bitBuf |= (this.bytes[this.pos++] as number) << this.bitCount;
      this.bitCount += 8;
    }
    const val = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return val;
  }

  decodeSymbol(tree: HuffmanTree): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tree.maxBits; len++) {
      code |= this.readBits(1);
      const count = tree.counts[len] as number;
      if (code - count < first) {
        return tree.symbols[index + (code - first)] as number;
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman symbol in DEFLATE stream");
  }

  alignByte(): void {
    const drop = this.bitCount & 7;
    if (drop > 0) {
      this.bitBuf >>>= drop;
      this.bitCount -= drop;
    }
  }

  readAlignedByte(): number {
    if (this.bitCount >= 8) {
      const b = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
      return b;
    }
    if (this.pos >= this.bytes.length) throw new Error("Unexpected end of gzip stream");
    return this.bytes[this.pos++] as number;
  }

  readUint16LE(): number {
    const lo = this.readAlignedByte();
    const hi = this.readAlignedByte();
    return lo | (hi << 8);
  }

  readUint32LE(): number {
    const b0 = this.readAlignedByte();
    const b1 = this.readAlignedByte();
    const b2 = this.readAlignedByte();
    const b3 = this.readAlignedByte();
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  byteOffset(): number {
    return this.pos - (this.bitCount >>> 3);
  }
}

function inflateMember(
  bytes: Uint8Array,
  startPos: number,
  remainingBudget: number,
): { readonly data: Uint8Array; readonly nextPos: number } {
  const reader = new BitReader(bytes, startPos);
  const out: number[] = [];

  const pushByte = (b: number): void => {
    if (out.length >= remainingBudget) {
      throw new Error(`gunzipBytesSync exceeded max output size (${remainingBudget} bytes)`);
    }
    out.push(b);
  };

  let bfinal = 0;
  while (bfinal === 0) {
    bfinal = reader.readBits(1);
    const btype = reader.readBits(2);
    if (btype === 0) {
      reader.alignByte();
      const len = reader.readUint16LE();
      const nlen = reader.readUint16LE();
      if (((len ^ nlen) & 0xffff) !== 0xffff) {
        throw new Error("Invalid DEFLATE stored block length");
      }
      for (let i = 0; i < len; i++) {
        pushByte(reader.readAlignedByte());
      }
    } else if (btype === 1 || btype === 2) {
      let litLenTree = FIXED_LIT_LEN_TREE;
      let distTree = FIXED_DIST_TREE;
      if (btype === 2) {
        const hlit = reader.readBits(5) + 257;
        const hdist = reader.readBits(5) + 1;
        const hclen = reader.readBits(4) + 4;
        if (hlit > 286 || hdist > 30) {
          throw new Error("Invalid DEFLATE dynamic header counts");
        }
        const clLengths = new Array<number>(19).fill(0);
        for (let i = 0; i < hclen; i++) {
          clLengths[CL_ORDER[i] as number] = reader.readBits(3);
        }
        const clTree = buildHuffmanTree(clLengths, "code_length");
        const totalLengths = hlit + hdist;
        const lengths: number[] = [];
        while (lengths.length < totalLengths) {
          const sym = reader.decodeSymbol(clTree);
          if (sym <= 15) {
            lengths.push(sym);
          } else if (sym === 16) {
            if (lengths.length === 0) throw new Error("Invalid DEFLATE repeat code");
            const prev = lengths[lengths.length - 1] as number;
            const repeat = reader.readBits(2) + 3;
            for (let r = 0; r < repeat; r++) lengths.push(prev);
          } else if (sym === 17) {
            const repeat = reader.readBits(3) + 3;
            for (let r = 0; r < repeat; r++) lengths.push(0);
          } else if (sym === 18) {
            const repeat = reader.readBits(7) + 11;
            for (let r = 0; r < repeat; r++) lengths.push(0);
          } else {
            throw new Error("Invalid DEFLATE code-length symbol");
          }
        }
        if (lengths.length !== totalLengths) {
          throw new Error("DEFLATE code-length table overflow");
        }
        const litLengths = lengths.slice(0, hlit);
        if ((litLengths[256] as number) === 0) {
          throw new Error("Missing end-of-block symbol in DEFLATE literal/length tree");
        }
        litLenTree = buildHuffmanTree(litLengths, "literal");
        distTree = buildHuffmanTree(lengths.slice(hlit), "distance");
      }

      for (;;) {
        const sym = reader.decodeSymbol(litLenTree);
        if (sym < 256) {
          pushByte(sym);
        } else if (sym === 256) {
          break;
        } else if (sym <= 285) {
          const lenIdx = sym - 257;
          const length =
            (LEN_BASE[lenIdx] as number) + reader.readBits(LEN_EXTRA[lenIdx] as number);
          const distSym = reader.decodeSymbol(distTree);
          if (distSym > 29) throw new Error("Invalid DEFLATE distance symbol");
          const dist =
            (DIST_BASE[distSym] as number) + reader.readBits(DIST_EXTRA[distSym] as number);
          if (dist > out.length) throw new Error("DEFLATE back-reference out of range");
          for (let i = 0; i < length; i++) {
            pushByte(out[out.length - dist] as number);
          }
        } else {
          throw new Error("Invalid DEFLATE literal/length symbol");
        }
      }
    } else {
      throw new Error("Invalid DEFLATE block type 3");
    }
  }

  reader.alignByte();
  const expectedCrc = reader.readUint32LE();
  const expectedSize = reader.readUint32LE();
  const data = Uint8Array.from(out);
  if (crc32(data) !== expectedCrc || data.length >>> 0 !== expectedSize) {
    throw new Error("Gzip CRC32 or ISIZE mismatch");
  }
  return { data, nextPos: reader.byteOffset() };
}

/**
 * Pure Web-Standard synchronous RFC 1952 gzip decompression (zero Node-only imports so it runs
 * identically in Node and Cloudflare Workers). Supports single and concatenated gzip members.
 */
export function gunzipBytesSync(
  bytes: Uint8Array,
  maxOutputBytes: number = DEFAULT_MAX_GUNZIP_BYTES,
): Uint8Array {
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes < 0) {
    throw new Error("gunzipBytesSync requires a non-negative finite maxOutputBytes");
  }
  if (bytes.length < 18) throw new Error("Truncated gzip stream");
  const members: Uint8Array[] = [];
  let totalBytes = 0;
  let pos = 0;

  while (pos < bytes.length) {
    const memberStart = pos;
    if (pos + 10 > bytes.length || bytes[pos] !== 0x1f || bytes[pos + 1] !== 0x8b) {
      throw new Error("Invalid gzip magic bytes");
    }
    if (bytes[pos + 2] !== 8) {
      throw new Error("Unsupported gzip compression method");
    }
    const flg = bytes[pos + 3] as number;
    if ((flg & 0xe0) !== 0) {
      throw new Error("Invalid reserved gzip header flags");
    }
    pos += 10;
    if (flg & 0x04) {
      if (pos + 2 > bytes.length) throw new Error("Truncated gzip FEXTRA header");
      const xlen = (bytes[pos] as number) | ((bytes[pos + 1] as number) << 8);
      pos += 2 + xlen;
      if (pos > bytes.length) throw new Error("Truncated gzip FEXTRA data");
    }
    if (flg & 0x08) {
      while (pos < bytes.length && bytes[pos] !== 0) pos++;
      if (pos >= bytes.length) throw new Error("Unterminated gzip FNAME");
      pos++;
    }
    if (flg & 0x10) {
      while (pos < bytes.length && bytes[pos] !== 0) pos++;
      if (pos >= bytes.length) throw new Error("Unterminated gzip FCOMMENT");
      pos++;
    }
    if (flg & 0x02) {
      if (pos + 2 > bytes.length) throw new Error("Truncated gzip FHCRC");
      const expectedHeaderCrc = (bytes[pos] as number) | ((bytes[pos + 1] as number) << 8);
      const actualHeaderCrc = crc32(bytes.subarray(memberStart, pos)) & 0xffff;
      if (actualHeaderCrc !== expectedHeaderCrc) {
        throw new Error("Gzip header CRC16 mismatch");
      }
      pos += 2;
    }

    const member = inflateMember(bytes, pos, maxOutputBytes - totalBytes);
    members.push(member.data);
    totalBytes += member.data.length;
    pos = member.nextPos;
  }

  if (members.length === 1) return members[0] as Uint8Array;
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const m of members) {
    combined.set(m, offset);
    offset += m.length;
  }
  return combined;
}
