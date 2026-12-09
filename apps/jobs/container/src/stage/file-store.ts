/**
 * Local filesystem `ObjectStore` implementation for hermetic container-stager tests.
 * Mirrors `apps/jobs/container/src/hapsu_jobs/store.py` (`FileStore`) with strong MD5 ETags
 * and `If-Match` / `If-None-Match` precondition checks.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  type ObjectStore,
  PreconditionFailed,
  type PutOptions,
  type StoredObject,
  StoreError,
} from "../../../../../packages/cli/src/gdpr/store.ts";

function md5Etag(data: Uint8Array): string {
  return `"${createHash("md5").update(data).digest("hex")}"`;
}

export class FileObjectStore implements ObjectStore {
  readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  private resolveKey(key: string): string {
    const clean = key.replace(/^\/+/, "");
    const full = resolve(this.root, clean);
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new StoreError(`invalid key "${key}": escapes store root`);
    }
    return full;
  }

  describe(key: string): string {
    return `file://${this.resolveKey(key)}`;
  }

  async get(key: string): Promise<StoredObject | null> {
    const path = this.resolveKey(key);
    try {
      const buf = await readFile(path);
      const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      return { data, etag: md5Etag(data) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StoreError(`read ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async put(key: string, data: string | Uint8Array, options: PutOptions = {}): Promise<string> {
    const path = this.resolveKey(key);
    const bytes = typeof data === "string" ? Buffer.from(data, "utf-8") : Buffer.from(data);
    const existing = await this.get(key);
    if (options.ifNoneMatch && existing !== null) {
      throw new PreconditionFailed(`precondition failed (If-None-Match): ${this.describe(key)}`);
    }
    if (options.ifMatch !== undefined && (existing === null || existing.etag !== options.ifMatch)) {
      throw new PreconditionFailed(`precondition failed (If-Match): ${this.describe(key)}`);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    return md5Etag(bytes);
  }

  async delete(key: string): Promise<void> {
    const path = this.resolveKey(key);
    await rm(path, { force: true });
  }

  async list(subPrefix = ""): Promise<string[]> {
    const base = subPrefix ? this.resolveKey(subPrefix) : this.root;
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      for (const name of entries.sort()) {
        const full = join(dir, name);
        const s = await stat(full);
        if (s.isDirectory()) {
          await walk(full);
        } else if (s.isFile()) {
          out.push(relative(this.root, full).split(sep).join("/"));
        }
      }
    };
    await walk(base);
    return out.sort();
  }
}
