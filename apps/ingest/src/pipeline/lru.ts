/**
 * A bounded set that evicts the least recently used key. Relies on `Map` iterating in
 * insertion order: a hit re-inserts the key at the end, eviction removes the first key.
 */
export class LruSet {
  readonly #keys = new Map<string, true>();

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("LruSet capacity must be a positive integer");
    }
  }

  get size(): number {
    return this.#keys.size;
  }

  /** Whether `key` is present. A hit marks it most recently used. */
  has(key: string): boolean {
    if (!this.#keys.delete(key)) return false;
    this.#keys.set(key, true);
    return true;
  }

  add(key: string): void {
    this.#keys.delete(key);
    this.#keys.set(key, true);
    if (this.#keys.size > this.capacity) {
      const oldest = this.#keys.keys().next();
      if (!oldest.done) this.#keys.delete(oldest.value);
    }
  }

  clear(): void {
    this.#keys.clear();
  }
}
