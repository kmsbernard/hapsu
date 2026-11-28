export interface Sized {
  /** UTF-8 bytes of the item's JSON serialization. */
  bytes: number;
}

/**
 * UTF-8 bytes of a JSON array holding items of the given sizes: brackets plus one comma
 * between neighbours.
 */
export function jsonArrayBytes(sizes: readonly number[]): number {
  if (sizes.length === 0) return 2;
  return 2 + sizes.reduce((sum, n) => sum + n, 0) + (sizes.length - 1);
}

/**
 * Splits items, in order, into consecutive chunks whose JSON array stays within `maxBytes`.
 * Every item must fit on its own (`bytes + 2 <= maxBytes`); `checkRow` guarantees that.
 */
export function chunkBySize<T extends Sized>(items: readonly T[], maxBytes: number): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 2;
  for (const item of items) {
    if (item.bytes + 2 > maxBytes) {
      throw new RangeError(`item of ${item.bytes} bytes cannot fit a ${maxBytes}-byte chunk`);
    }
    if (current.length > 0 && currentBytes + 1 + item.bytes > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
    currentBytes += item.bytes + (current.length > 0 ? 1 : 0);
    current.push(item);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
