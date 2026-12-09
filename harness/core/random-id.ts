// Pure Web-Standard deterministic UUID v4 & controlled `r1:` ID generator for replay passes.
// Zero protocol, vendor, or SDK names (§3 rule 4) and zero Node-only imports so it runs
// identically in Node and Cloudflare Workers (`vitest-pool-workers`).
import { utf8ToBytes } from "./encoding.ts";

/** RFC 4122 UUID string literal shape matching `Crypto.randomUUID()`. */
export type UuidV4 = `${string}-${string}-${string}-${string}-${string}`;

/** Canonical Hapsu random event ID prefix (§6.3). */
export const CONTROLLED_RANDOM_ID_PREFIX = "r1:";

// FIPS 180-4 SHA-256 round constants.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Synchronous pure-TS FIPS 180-4 SHA-256 returning the 32-byte digest. */
function sha256Sync(input: Uint8Array): Uint8Array {
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[input.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        rotr(w[i - 15] as number, 7) ^
        rotr(w[i - 15] as number, 18) ^
        ((w[i - 15] as number) >>> 3);
      const s1 =
        rotr(w[i - 2] as number, 17) ^ rotr(w[i - 2] as number, 19) ^ ((w[i - 2] as number) >>> 10);
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + (SHA256_K[i] as number) + (w[i] as number)) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function digestToUuidV4(digest: Uint8Array): UuidV4 {
  const bytes = digest.slice(0, 16);
  // RFC 4122 version 4 and variant 1 bits.
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;

  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Returns a synchronous, deterministic RFC 4122 v4 UUID generator seeded by `seed`
 * (typically `fixture.id`). Re-creating the generator with the same seed at the start of
 * each replay pass (`passA`, `passB`, `strictPass`, and golden-row verification) produces
 * identical UUIDs across passes while keeping every call within a batch and every fixture
 * across a scenario distinct.
 */
export function createDeterministicUuidGenerator(seed: string): () => UuidV4 {
  if (seed.length === 0) {
    throw new Error("createDeterministicUuidGenerator requires a non-empty seed");
  }
  let counter = 0;
  return (): UuidV4 => {
    const digest = sha256Sync(utf8ToBytes(`${seed}\u0000${counter++}`));
    return digestToUuidV4(digest);
  };
}

/**
 * Convenience wrapper returning deterministic `r1:<uuid-v4>` event IDs for a given `seed`.
 */
export function createControlledRandomIdGenerator(seed: string): () => string {
  const nextUuid = createDeterministicUuidGenerator(seed);
  return (): string => `${CONTROLLED_RANDOM_ID_PREFIX}${nextUuid()}`;
}

export interface RandomUuidTarget {
  randomUUID(): UuidV4;
}

interface InstallEntry {
  readonly fn: () => UuidV4;
}

interface TargetInstallState {
  readonly originalDesc: PropertyDescriptor | undefined;
  readonly deleteOnRestore: boolean;
  readonly stack: InstallEntry[];
}

const activeInstallations = new WeakMap<object, TargetInstallState>();

function applyRandomUuid(targetObj: object, state: TargetInstallState, fn: () => UuidV4): void {
  if (state.deleteOnRestore) {
    Object.defineProperty(targetObj, "randomUUID", {
      value: fn,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  } else if (state.originalDesc?.configurable) {
    Object.defineProperty(targetObj, "randomUUID", {
      value: fn,
      configurable: true,
      writable: true,
      enumerable: state.originalDesc.enumerable ?? true,
    });
  } else {
    (targetObj as { randomUUID: () => UuidV4 }).randomUUID = fn;
  }
}

function restoreOriginalRandomUuid(targetObj: object, state: TargetInstallState): void {
  if (state.deleteOnRestore) {
    delete (targetObj as { randomUUID?: unknown }).randomUUID;
  } else if (state.originalDesc) {
    if (state.originalDesc.configurable) {
      Object.defineProperty(targetObj, "randomUUID", state.originalDesc);
    } else {
      (targetObj as { randomUUID: unknown }).randomUUID = state.originalDesc.value;
    }
  }
}

/**
 * Installs a deterministic `randomUUID` implementation on `targetCrypto` (defaults to
 * `globalThis.crypto`) for the duration of a replay pass and returns an idempotent restore
 * callback. Active installations are tracked per target so both LIFO nesting and out-of-order
 * overlapping cleanup restore cleanly without leaking a stale override.
 */
export function installDeterministicRandomUuid(
  seed: string,
  targetCrypto: RandomUuidTarget = (globalThis as unknown as { readonly crypto: RandomUuidTarget })
    .crypto,
): () => void {
  const nextUuid = createDeterministicUuidGenerator(seed);
  const entry: InstallEntry = { fn: nextUuid };

  let targetObj: object;
  let state = activeInstallations.get(targetCrypto);

  if (state) {
    targetObj = targetCrypto;
  } else {
    const ownDesc = Object.getOwnPropertyDescriptor(targetCrypto, "randomUUID");
    if (ownDesc) {
      if (!ownDesc.configurable && !ownDesc.writable) {
        throw new Error("Cannot install deterministic randomUUID: property is non-configurable");
      }
      targetObj = targetCrypto;
      state = { originalDesc: ownDesc, deleteOnRestore: false, stack: [] };
      activeInstallations.set(targetObj, state);
    } else if (Object.isExtensible(targetCrypto)) {
      targetObj = targetCrypto;
      state = { originalDesc: undefined, deleteOnRestore: true, stack: [] };
      activeInstallations.set(targetObj, state);
    } else {
      const proto = Object.getPrototypeOf(targetCrypto) as object | null;
      if (!proto) {
        throw new Error("Cannot install deterministic randomUUID: target and prototype are sealed");
      }
      const existingProtoState = activeInstallations.get(proto);
      if (existingProtoState) {
        targetObj = proto;
        state = existingProtoState;
      } else {
        const protoDesc = Object.getOwnPropertyDescriptor(proto, "randomUUID");
        if (!protoDesc || (!protoDesc.configurable && !protoDesc.writable)) {
          throw new Error(
            "Cannot install deterministic randomUUID: target and prototype are sealed",
          );
        }
        targetObj = proto;
        state = { originalDesc: protoDesc, deleteOnRestore: false, stack: [] };
        activeInstallations.set(targetObj, state);
      }
    }
  }

  state.stack.push(entry);
  applyRandomUuid(targetObj, state, entry.fn);

  let restored = false;
  return (): void => {
    if (restored) return;
    restored = true;

    const idx = state.stack.indexOf(entry);
    if (idx === -1) return;
    const wasTop = idx === state.stack.length - 1;
    state.stack.splice(idx, 1);

    if (state.stack.length === 0) {
      activeInstallations.delete(targetObj);
      restoreOriginalRandomUuid(targetObj, state);
    } else if (wasTop) {
      const newTop = state.stack[state.stack.length - 1] as InstallEntry;
      applyRandomUuid(targetObj, state, newTop.fn);
    }
  };
}
