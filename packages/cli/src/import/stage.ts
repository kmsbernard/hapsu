/**
 * Streams stored vendor export records (NDJSON streams, or `.jsonl` / `.jsonl.gz` files),
 * normalizes every event through the source's stored-event adapter (PostHog unless a
 * `StageSource` is injected), enforces the closed retention window, spools normalized rows per `(table, day)` on disk, sorts each day globally
 * (using external merge-sort for large days), cuts deterministic order-independent
 * gzipped NDJSON chunks, uploads them to the import store, and emits `manifest.json`
 * matching `apps/jobs/container/src/hapsu_jobs/import_load.py`.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createGunzip, gzipSync } from "node:zlib";
import {
  type ImportedEventsRow,
  type ImportedIdentityEdgesRow,
  normalizeStoredPostHogEvent,
  type StoredPostHogEvent,
} from "@hapsu/ingest/src/adapters/posthog/stored.ts";
import type { PrivacySettings } from "@hapsu/ingest/src/adapters/types.ts";
import type { ObjectStore } from "../gdpr/store.ts";
import { UsageError } from "../io.ts";
import type { ImportSource } from "./scope.ts";
import type { AllowedDayWindow } from "./window.ts";

export const MANIFEST_FORMAT = "hapsu-import-manifest";
export const MANIFEST_VERSION = 1;
export const DEFAULT_MAX_CHUNK_ROWS = 50_000;
export const DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_IN_MEMORY_SORT_BYTES = 64 * 1024 * 1024; // 64 MiB
const SPOOL_DAY_FLUSH_BYTES = 256 * 1024; // 256 KiB per open day write buffer
const SPOOL_TOTAL_FLUSH_BYTES = 16 * 1024 * 1024; // 16 MiB total open write buffers

export type ImportTableName = "events" | "identity_edges";

export interface ManifestChunkRef {
  readonly chunk_id: string;
  readonly key: string;
  readonly rows: number;
}

export interface ManifestDayEntry {
  readonly events?: readonly ManifestChunkRef[];
  readonly identity_edges?: readonly ManifestChunkRef[];
}

export interface ImportManifest {
  readonly format: typeof MANIFEST_FORMAT;
  readonly version: typeof MANIFEST_VERSION;
  readonly run_id: string;
  readonly source: ImportSource;
  readonly project_id: string;
  readonly days: Readonly<Record<string, ManifestDayEntry>>;
}

/** What a source's stored-event adapter returns for one record. */
export type StageOutcome =
  | {
      readonly kind: "row";
      readonly row: ImportedEventsRow;
      readonly edge: ImportedIdentityEdgesRow | null;
      readonly droppedEdgeReason?: string;
      /** Conditions worth counting on an accepted row, for example `insert_id_missing`. */
      readonly notes?: readonly string[];
    }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "discarded"; readonly reason: string };

/** Everything the stager needs to know about where the records come from. */
export interface StageSource {
  /** Written to the manifest. */
  readonly source: ImportSource;
  normalize(
    event: Record<string, unknown>,
    options: { readonly projectId: string; readonly privacy?: PrivacySettings },
  ): Promise<StageOutcome>;
  /**
   * Where a discarded or rejected record counts for `--verify`: its receive day, its event name in
   * Hapsu, and the source's unique ID ("" when it has none). Null when it cannot be placed.
   */
  lossKey(
    event: Record<string, unknown>,
  ): { readonly day: string; readonly eventName: string; readonly dedupeKey: string } | null;
  /**
   * Cheap receive day, so a record outside the window is dropped before full normalization.
   * Null means "not known", which falls through to `normalize`.
   */
  receiveDay?(event: Record<string, unknown>): string | null;
  /** Sees every record, in or out of the window, before anything else happens to it. */
  observe?(event: Record<string, unknown>): void;
  /** Throws when the whole batch must not be staged. Runs before the first upload. */
  assertBatch?(): void;
  /** Rows of one `key` on one day are versions of one thing: only the highest `rank` is kept. */
  collapse?(row: ImportedEventsRow): { readonly key: string; readonly rank: string };
}

export interface AddStreamOptions {
  /** Builds the error for a line that is not a record. `problem` can quote the line's content. */
  readonly invalidLine: (lineNo: number, problem: string) => Error;
  /** False for a JSON object that is not an event, which then counts as an invalid line. */
  readonly isRecord?: (value: Record<string, unknown>) => boolean;
}

export interface StagingCounts {
  totalInputRows: number;
  acceptedEvents: number;
  acceptedEdges: number;
  discarded: Record<string, number>;
  rejected: Record<string, number>;
  outOfWindow: Record<string, number>;
  droppedEdges: Record<string, number>;
  /** Accepted rows per `StageOutcome` note. */
  notes: Record<string, number>;
  /** Repeats of an import-only `observed` edge for the same (from, to) and UTC day. */
  deduplicatedEdges: number;
  /** Rows replaced by a higher-ranked one of the same `StageSource.collapse` key. */
  collapsedRows: number;
  /** Number of duplicate `chunk_id`s skipped during staging (identical chunk content). */
  deduplicatedChunks: number;
}

export interface StagingResult {
  readonly runId: string;
  readonly manifestKey: string;
  readonly manifest: ImportManifest;
  readonly counts: StagingCounts;
  readonly days: readonly string[];
  readonly totalChunks: number;
  readonly uploadedBytes: number;
  /** Per `(day + "\0" + eventName)` count of raw input rows whose day fell inside the active range. */
  readonly sourceCountsByDayEvent: Map<string, number>;
  /** Per `(day + "\0" + eventName)` count of accepted `events` rows (may include duplicate event_ids). */
  readonly acceptedCountsByDayEvent: Map<string, number>;
  /** Per `(day + "\0" + eventName)` count of distinct discarded/rejected rows (for `--verify`). */
  readonly explainedLossByDayEvent: Map<string, number>;
  /** Exact distinct accepted `event_id` count per `(day + "\0" + eventName)` computed in O(1) RAM. */
  readonly expectedDistinctByDayEvent: Map<string, number>;
}

export interface StageOptions {
  readonly runId: string;
  readonly projectId: string;
  /** Default: stored PostHog events. */
  readonly source?: StageSource;
  readonly allowedWindow: AllowedDayWindow;
  /** Optional narrower `[fromDay, toDay]` range (inclusive) to select rows by `__ingest_ts` UTC day. */
  readonly filterRange?: { readonly fromDay: string; readonly toDay: string };
  readonly privacy?: PrivacySettings;
  readonly store: ObjectStore | null;
  readonly dryRun?: boolean;
  readonly maxChunkRows?: number;
  readonly maxChunkUncompressedBytes?: number;
  /** Switch from in-memory day sort to external merge-sort above this spool size (default: 64 MiB). */
  readonly maxInMemorySortBytes?: number;
  /** Optional parent directory for per-day spool files (default: os.tmpdir()). */
  readonly spoolParentDir?: string;
  /** Track distinct accepted event_ids per (day, event_name) for `--verify` reconciliation. */
  readonly trackVerifyCounts?: boolean;
  readonly onChunkUploaded?: (info: {
    table: ImportTableName;
    day: string;
    chunkId: string;
    rows: number;
    compressedBytes: number;
  }) => void;
}

/** Cannot occur in a JSON string, so the text before the first one is the whole key. */
const COLLAPSE_SEPARATOR = "\x1f";

interface SortEntry {
  readonly sortKey: string;
  readonly eventName: string;
  readonly json: string;
  readonly bytes: number;
}

/** Expands a list of file or directory paths into sorted `.jsonl` / `.jsonl.gz` files. */
export async function resolveInputFiles(inputs: readonly string[]): Promise<string[]> {
  if (inputs.length === 0) {
    throw new UsageError("--from-files requires at least one file or directory path");
  }
  const files: string[] = [];
  for (const rawPath of inputs) {
    const abs = resolve(rawPath);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(abs);
    } catch {
      throw new UsageError(`--from-files path does not exist: ${rawPath}`);
    }
    if (info.isFile()) {
      files.push(abs);
    } else if (info.isDirectory()) {
      const entries = (await readdir(abs)).sort();
      for (const name of entries) {
        if (
          name.endsWith(".jsonl") ||
          name.endsWith(".jsonl.gz") ||
          name.endsWith(".ndjson") ||
          name.endsWith(".ndjson.gz")
        ) {
          const full = join(abs, name);
          const entryStat = await stat(full);
          if (entryStat.isFile()) files.push(full);
        }
      }
    } else {
      throw new UsageError(`--from-files path is neither a file nor directory: ${rawPath}`);
    }
  }
  if (files.length === 0) {
    throw new UsageError("no .jsonl / .jsonl.gz files found under the given --from-files paths");
  }
  return [...new Set(files)].sort();
}

/** Detects gzip magic bytes (`0x1f 0x8b`) on disk, matching Python `import_load.py`. */
async function isGzipFile(path: string): Promise<boolean> {
  const fh = await open(path, "r");
  try {
    const header = Buffer.alloc(2);
    const { bytesRead } = await fh.read(header, 0, 2, 0);
    return bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

/**
 * Stateful streaming stager with compressed disk spooling and global per-day sorting.
 *
 * Guarantees:
 * - Memory scales with a single day's sort budget (`maxInMemorySortBytes` / external
 *   merge-sort run budget) rather than the full 365-day import range.
 * - Order-independent chunk boundaries and deterministic `chunk_id`s even on multi-chunk days.
 * - O(1)-RAM exact distinct `event_id` counting per `(day, event_name)` for `--verify`.
 * - Tracks uploaded R2 keys so `cleanupUploaded()` deletes orphaned chunks if staging fails.
 */
export class ImportStager {
  private readonly maxChunkRows: number;
  private readonly maxChunkBytes: number;
  private readonly maxInMemorySortBytes: number;

  private spoolDir: string | null = null;
  private readonly spoolFiles: Record<ImportTableName, Map<string, string>> = {
    events: new Map(),
    identity_edges: new Map(),
  };
  private readonly spoolUncompressedBytes: Record<ImportTableName, Map<string, number>> = {
    events: new Map(),
    identity_edges: new Map(),
  };
  private readonly writeBuffers: Record<
    ImportTableName,
    Map<string, { chunks: string[]; bytes: number }>
  > = {
    events: new Map(),
    identity_edges: new Map(),
  };
  private totalWriteBufferBytes = 0;

  private readonly manifestDays = new Map<
    string,
    { events: ManifestChunkRef[]; identity_edges: ManifestChunkRef[] }
  >();
  private readonly seenChunkIds: Record<ImportTableName, Set<string>> = {
    events: new Set(),
    identity_edges: new Set(),
  };
  private readonly uploadedKeys: string[] = [];

  readonly counts: StagingCounts = {
    totalInputRows: 0,
    acceptedEvents: 0,
    acceptedEdges: 0,
    discarded: {},
    rejected: {},
    outOfWindow: {},
    droppedEdges: {},
    notes: {},
    deduplicatedEdges: 0,
    collapsedRows: 0,
    deduplicatedChunks: 0,
  };
  uploadedBytes = 0;
  readonly sourceCountsByDayEvent = new Map<string, number>();
  readonly acceptedCountsByDayEvent = new Map<string, number>();
  readonly explainedLossByDayEvent = new Map<string, number>();
  readonly expectedDistinctByDayEvent = new Map<string, number>();
  private readonly source: StageSource;
  /** Compact 64-bit hashes of discarded/rejected UUIDs to avoid double-counting duplicates. */
  private readonly seenLossHashes = new Set<string>();

  constructor(private readonly options: StageOptions) {
    this.source = options.source ?? POSTHOG_STAGE_SOURCE;
    this.maxChunkRows = options.maxChunkRows ?? DEFAULT_MAX_CHUNK_ROWS;
    this.maxChunkBytes = options.maxChunkUncompressedBytes ?? DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES;
    this.maxInMemorySortBytes = options.maxInMemorySortBytes ?? DEFAULT_MAX_IN_MEMORY_SORT_BYTES;
  }

  /** Streams one `.jsonl` or `.jsonl.gz` file line-by-line; returns the number of rows read. */
  async addFile(filePath: string): Promise<number> {
    const gzip = await isGzipFile(filePath);
    const fileStream = createReadStream(filePath);
    const stream = gzip ? fileStream.pipe(createGunzip()) : fileStream;
    try {
      return await this.addStream(stream, {
        invalidLine: (lineNo, problem) => new Error(`${filePath}:${lineNo}: ${problem}`),
      });
    } finally {
      fileStream.destroy();
    }
  }

  /**
   * Streams decompressed NDJSON straight into the spool; returns the number of rows read. Nothing
   * is uploaded before `finalize()`, so a stream that breaks part-way leaves nothing behind.
   */
  async addStream(
    stream: AsyncIterable<Buffer | Uint8Array | string>,
    options: AddStreamOptions,
  ): Promise<number> {
    let lineNo = 0;
    let rowsRead = 0;
    for await (const rawLine of readLinesByNewline(stream)) {
      lineNo++;
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw options.invalidLine(
          lineNo,
          `invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw options.invalidLine(lineNo, "expected a JSON object");
      }
      const record = parsed as Record<string, unknown>;
      if (options.isRecord && !options.isRecord(record)) {
        throw options.invalidLine(lineNo, "expected an event record");
      }
      rowsRead++;
      await this.addEvent(record);
    }
    return rowsRead;
  }

  /** Normalizes one stored event and spools valid in-window rows to disk. */
  async addEvent(event: Record<string, unknown>): Promise<void> {
    this.counts.totalInputRows++;
    this.source.observe?.(event);

    const receiveDay = this.source.receiveDay?.(event) ?? null;
    const earlyFailure = receiveDay === null ? null : this.checkDayWindow(receiveDay);
    if (earlyFailure !== null) {
      bump(this.counts.outOfWindow, earlyFailure);
      return;
    }

    const outcome = await this.source.normalize(event, {
      projectId: this.options.projectId,
      ...(this.options.privacy ? { privacy: this.options.privacy } : {}),
    });

    if (outcome.kind === "discarded") {
      bump(this.counts.discarded, outcome.reason);
      this.recordRawLoss(event);
      return;
    }
    if (outcome.kind === "rejected") {
      bump(this.counts.rejected, outcome.reason);
      this.recordRawLoss(event);
      return;
    }

    const row = outcome.row;
    const day = row.__ingest_ts.slice(0, 10);
    const windowFailure = this.checkDayWindow(day);
    if (windowFailure !== null) {
      bump(this.counts.outOfWindow, windowFailure);
      return;
    }

    const deKey = `${day}\0${row.event_name}`;
    bumpMap(this.sourceCountsByDayEvent, deKey);
    bumpMap(this.acceptedCountsByDayEvent, deKey);

    this.counts.acceptedEvents++;
    const version = this.source.collapse?.(row);
    const sortKey = version
      ? [JSON.stringify(version.key), version.rank, row.event_id].join(COLLAPSE_SEPARATOR)
      : row.event_id;
    await this.spoolRow("events", day, sortKey, row.event_name, serializeEventRow(row));

    for (const note of outcome.notes ?? []) bump(this.counts.notes, note);
    if (outcome.droppedEdgeReason) {
      bump(this.counts.droppedEdges, outcome.droppedEdgeReason);
    }
    if (outcome.edge) {
      const edge = outcome.edge;
      const edgeDay = edge.__ingest_ts.slice(0, 10);
      this.counts.acceptedEdges++;
      await this.spoolRow(
        "identity_edges",
        edgeDay,
        `${edge.from_id}\x1f${edge.to_id}\x1f${edge.received_at}\x1f${edge.edge_type}`,
        // Edges have no event name, so the slot carries the pair that `emitSortedDay` deduplicates.
        edge.edge_type === "observed" ? JSON.stringify([edge.from_id, edge.to_id]) : "",
        JSON.stringify(edge),
      );
    }
  }

  /** Flushes in-memory spool write buffers to disk (bounds RAM between windows). */
  async flushSpoolBuffers(): Promise<void> {
    for (const table of ["events", "identity_edges"] as const) {
      for (const day of [...this.writeBuffers[table].keys()]) {
        await this.flushOneWriteBuffer(table, day);
      }
    }
  }

  /**
   * Globally sorts each spooled `(table, day)`, cuts order-independent chunks, uploads
   * chunks + `<runId>/manifest.json` (unless `dryRun`), and removes all local spool files.
   */
  async finalize(): Promise<StagingResult> {
    try {
      this.source.assertBatch?.();
      await this.flushSpoolBuffers();

      for (const table of ["events", "identity_edges"] as const) {
        const days = [...this.spoolFiles[table].keys()].sort();
        for (const day of days) {
          const spoolPath = this.spoolFiles[table].get(day);
          if (!spoolPath) continue;
          await this.emitSortedDay(table, day, spoolPath);
          await rm(spoolPath, { force: true }).catch(() => {});
          this.spoolFiles[table].delete(day);
        }
      }

      const sortedDays = [...this.manifestDays.keys()].sort();
      const daysObj: Record<string, ManifestDayEntry> = {};
      let totalChunks = 0;
      for (const day of sortedDays) {
        const entry = this.manifestDays.get(day);
        if (!entry) continue;
        const out: { events?: ManifestChunkRef[]; identity_edges?: ManifestChunkRef[] } = {};
        if (entry.events.length > 0) {
          out.events = entry.events;
          totalChunks += entry.events.length;
        }
        if (entry.identity_edges.length > 0) {
          out.identity_edges = entry.identity_edges;
          totalChunks += entry.identity_edges.length;
        }
        if (out.events || out.identity_edges) {
          daysObj[day] = out;
        }
      }

      const manifest: ImportManifest = {
        format: MANIFEST_FORMAT,
        version: MANIFEST_VERSION,
        run_id: this.options.runId,
        source: this.source.source,
        project_id: this.options.projectId,
        days: daysObj,
      };

      const mKey = `${this.options.runId}/manifest.json`;
      if (!this.options.dryRun && totalChunks > 0) {
        if (!this.options.store) {
          throw new Error("ImportStager requires an ObjectStore when dryRun is false");
        }
        const body = `${JSON.stringify(manifest, null, 2)}\n`;
        await this.options.store.put(mKey, body, { contentType: "application/json" });
        this.uploadedKeys.push(mKey);
        this.uploadedBytes += Buffer.byteLength(body, "utf-8");
      }

      return {
        runId: this.options.runId,
        manifestKey: mKey,
        manifest,
        counts: this.counts,
        days: Object.keys(daysObj),
        totalChunks,
        uploadedBytes: this.uploadedBytes,
        sourceCountsByDayEvent: this.sourceCountsByDayEvent,
        acceptedCountsByDayEvent: this.acceptedCountsByDayEvent,
        explainedLossByDayEvent: this.explainedLossByDayEvent,
        expectedDistinctByDayEvent: this.expectedDistinctByDayEvent,
      };
    } finally {
      await this.disposeSpool();
    }
  }

  /** Best-effort deletes any chunks/manifest uploaded so far if the run fails before handoff. */
  async cleanupUploaded(): Promise<number> {
    if (!this.options.store?.delete || this.options.dryRun) return 0;
    let deleted = 0;
    for (const key of [...this.uploadedKeys].reverse()) {
      try {
        await this.options.store.delete(key);
        deleted++;
      } catch {
        // Best-effort orphan cleanup
      }
    }
    this.uploadedKeys.length = 0;
    return deleted;
  }

  /** Removes local spool directory if still present (safe to call multiple times). */
  async disposeSpool(): Promise<void> {
    if (this.spoolDir) {
      const dir = this.spoolDir;
      this.spoolDir = null;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async ensureSpoolDir(): Promise<string> {
    if (!this.spoolDir) {
      const parent = this.options.spoolParentDir ?? tmpdir();
      await mkdir(parent, { recursive: true });
      this.spoolDir = await mkdtemp(join(parent, "hapsu-spool-"));
    }
    return this.spoolDir;
  }

  private async spoolRow(
    table: ImportTableName,
    day: string,
    sortKey: string,
    eventName: string,
    json: string,
  ): Promise<void> {
    // Store single-line record: encode key + optional eventName safely using JSON string prefix
    // separated by TAB (JSON strings never contain unescaped TAB or newline).
    const record = `${JSON.stringify(sortKey)}\t${JSON.stringify(eventName)}\t${json}\n`;
    const bytes = Buffer.byteLength(record, "utf-8");

    let buf = this.writeBuffers[table].get(day);
    if (!buf) {
      buf = { chunks: [], bytes: 0 };
      this.writeBuffers[table].set(day, buf);
    }
    buf.chunks.push(record);
    buf.bytes += bytes;
    this.totalWriteBufferBytes += bytes;

    if (buf.bytes >= SPOOL_DAY_FLUSH_BYTES) {
      await this.flushOneWriteBuffer(table, day);
    }
    if (this.totalWriteBufferBytes >= SPOOL_TOTAL_FLUSH_BYTES) {
      await this.flushSpoolBuffers();
    }
  }

  private async flushOneWriteBuffer(table: ImportTableName, day: string): Promise<void> {
    const buf = this.writeBuffers[table].get(day);
    if (!buf || buf.chunks.length === 0) return;
    this.writeBuffers[table].delete(day);
    this.totalWriteBufferBytes = Math.max(0, this.totalWriteBufferBytes - buf.bytes);

    let filePath = this.spoolFiles[table].get(day);
    if (!filePath) {
      const dir = await this.ensureSpoolDir();
      filePath = join(dir, `${table}-${day}.tsv.gz`);
      this.spoolFiles[table].set(day, filePath);
    }
    // Gzip each flushed batch as an RFC 1952 member (concatenated gzip streams decompress
    // seamlessly with `createGunzip()`, cutting local spool disk usage ~5-7x; N4).
    const payload = Buffer.from(buf.chunks.join(""), "utf-8");
    const gz = gzipSync(payload, { level: 1 });
    await appendFile(filePath, gz);
    this.spoolUncompressedBytes[table].set(
      day,
      (this.spoolUncompressedBytes[table].get(day) ?? 0) + payload.byteLength,
    );
  }

  private async emitSortedDay(
    table: ImportTableName,
    day: string,
    spoolPath: string,
  ): Promise<void> {
    const uncompressedSize = this.spoolUncompressedBytes[table].get(day) ?? 0;
    const sorted =
      uncompressedSize <= this.maxInMemorySortBytes
        ? sortSpoolInMemory(spoolPath)
        : externalMergeSortSpool(
            spoolPath,
            await this.ensureSpoolDir(),
            Math.max(1024, Math.floor(this.maxInMemorySortBytes / 2)),
          );
    const stream =
      table === "events" && this.source.collapse ? this.keepHighestRank(sorted) : sorted;

    const chunkLines: string[] = [];
    let chunkBytes = 0;

    // For `events`, entries are globally sorted by `event_id` (`sortKey`), so exact distinct
    // counting per `(day, event_name)` takes O(1) memory (`lastEventId`).
    let lastEventId: string | null = null;
    const seenNamesForLastId = new Set<string>();
    // Edges are sorted by (from, to, received_at), so the first `observed` edge of a pair is the
    // earliest one and its repeats follow. Live edge types are never dropped.
    let lastObservedPair: string | null = null;

    const flushChunk = async () => {
      if (chunkLines.length === 0) return;
      const ndjson = `${chunkLines.join("\n")}\n`;
      const rowCount = chunkLines.length;
      chunkLines.length = 0;
      chunkBytes = 0;
      await this.uploadChunk(table, day, ndjson, rowCount);
    };

    for await (const entry of stream) {
      if (table === "events" && this.options.trackVerifyCounts) {
        if (entry.sortKey !== lastEventId) {
          lastEventId = entry.sortKey;
          seenNamesForLastId.clear();
        }
        if (!seenNamesForLastId.has(entry.eventName)) {
          seenNamesForLastId.add(entry.eventName);
          bumpMap(this.expectedDistinctByDayEvent, `${day}\0${entry.eventName}`);
        }
      }

      if (table === "identity_edges" && entry.eventName !== "") {
        if (entry.eventName === lastObservedPair) {
          this.counts.acceptedEdges--;
          this.counts.deduplicatedEdges++;
          continue;
        }
        lastObservedPair = entry.eventName;
      }

      chunkLines.push(entry.json);
      chunkBytes += entry.bytes;
      if (chunkLines.length >= this.maxChunkRows || chunkBytes >= this.maxChunkBytes) {
        await flushChunk();
      }
    }
    await flushChunk();
  }

  /** Entries of one key are adjacent and sorted by rank, so the last one of each key wins. */
  private async *keepHighestRank(sorted: AsyncGenerator<SortEntry>): AsyncGenerator<SortEntry> {
    const keyOf = ({ sortKey }: SortEntry) => sortKey.slice(0, sortKey.indexOf(COLLAPSE_SEPARATOR));
    let last: SortEntry | null = null;
    for await (const entry of sorted) {
      if (last !== null) {
        if (keyOf(last) === keyOf(entry)) {
          this.counts.collapsedRows++;
          this.counts.acceptedEvents--;
        } else {
          yield last;
        }
      }
      last = entry;
    }
    if (last !== null) yield last;
  }

  private async uploadChunk(
    table: ImportTableName,
    day: string,
    ndjson: string,
    rowCount: number,
  ): Promise<void> {
    const hash = createHash("sha256").update(ndjson, "utf-8").digest("hex").slice(0, 16);
    const tag = table === "events" ? "ev" : "ed";
    const chunkId = `${day.replace(/-/g, "")}-${tag}-${hash}`;

    if (this.seenChunkIds[table].has(chunkId)) {
      this.counts.deduplicatedChunks++;
      return;
    }
    this.seenChunkIds[table].add(chunkId);

    const key = `${this.options.runId}/chunks/${chunkId}.jsonl.gz`;
    let compressedBytes = 0;
    if (!this.options.dryRun) {
      if (!this.options.store) {
        throw new Error("ImportStager requires an ObjectStore when dryRun is false");
      }
      const gz = gzipSync(Buffer.from(ndjson, "utf-8"));
      compressedBytes = gz.byteLength;
      await this.options.store.put(key, gz, { contentType: "application/gzip" });
      this.uploadedKeys.push(key);
      this.uploadedBytes += compressedBytes;
    }

    let dayEntry = this.manifestDays.get(day);
    if (!dayEntry) {
      dayEntry = { events: [], identity_edges: [] };
      this.manifestDays.set(day, dayEntry);
    }
    dayEntry[table].push({ chunk_id: chunkId, key, rows: rowCount });

    this.options.onChunkUploaded?.({
      table,
      day,
      chunkId,
      rows: rowCount,
      compressedBytes,
    });
  }

  private checkDayWindow(day: string): string | null {
    if (day < this.options.allowedWindow.earliestDay) return "too_old";
    if (day > this.options.allowedWindow.latestClosedDay) return "open_partition";
    if (this.options.filterRange) {
      if (day < this.options.filterRange.fromDay || day > this.options.filterRange.toDay) {
        return "outside_range";
      }
    }
    return null;
  }

  private recordRawLoss(event: Record<string, unknown>): void {
    const loss = this.source.lossKey(event);
    if (!loss || this.checkDayWindow(loss.day) !== null) return;

    const key = `${loss.day}\0${loss.eventName}`;
    bumpMap(this.sourceCountsByDayEvent, key);

    // Deduplicate discarded/rejected rows by source ID when present so duplicate discarded rows
    // never over-explain a missing distinct ID in `--verify`.
    if (loss.dedupeKey) {
      const h = createHash("sha256")
        .update(`${key}\0${loss.dedupeKey}`, "utf-8")
        .digest("hex")
        .slice(0, 16);
      if (this.seenLossHashes.has(h)) return;
      this.seenLossHashes.add(h);
    }
    bumpMap(this.explainedLossByDayEvent, key);
  }
}

/**
 * Serializes an `ImportedEventsRow` with JSON columns (`properties`, `traits`, `context`)
 * encoded as JS JSON strings matching live ingest byte-for-byte (L9).
 */
function serializeEventRow(row: ImportedEventsRow): string {
  return JSON.stringify({
    ...row,
    properties:
      typeof row.properties === "string" ? row.properties : JSON.stringify(row.properties),
    traits:
      row.traits === null || row.traits === undefined
        ? null
        : typeof row.traits === "string"
          ? row.traits
          : JSON.stringify(row.traits),
    context: typeof row.context === "string" ? row.context : JSON.stringify(row.context),
  });
}

function parseSpoolLine(line: string): SortEntry {
  const t1 = line.indexOf("\t");
  const t2 = line.indexOf("\t", t1 + 1);
  if (t1 === -1 || t2 === -1) {
    throw new Error("corrupt spool line");
  }
  const sortKey = JSON.parse(line.slice(0, t1)) as string;
  const eventName = JSON.parse(line.slice(t1 + 1, t2)) as string;
  const json = line.slice(t2 + 1);
  return {
    sortKey,
    eventName,
    json,
    bytes: Buffer.byteLength(json, "utf-8") + 1,
  };
}

function compareSortEntries(a: SortEntry, b: SortEntry): number {
  if (a.sortKey !== b.sortKey) return a.sortKey < b.sortKey ? -1 : 1;
  if (a.json !== b.json) return a.json < b.json ? -1 : 1;
  return 0;
}

/**
 * Splits a UTF-8 byte stream STRICTLY on `\n` (stripping optional trailing `\r`).
 * Unlike Node's `readline`, it does NOT split on Unicode U+2028 (Line Separator) or
 * U+2029 (Paragraph Separator), both of which are valid unescaped characters inside
 * JSON strings (N1).
 */
async function* readLinesByNewline(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  let remainder = "";
  for await (const chunk of stream) {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    remainder += text;
    let start = 0;
    while (true) {
      const nl = remainder.indexOf("\n", start);
      if (nl === -1) break;
      const line = remainder.slice(start, nl);
      yield line.endsWith("\r") ? line.slice(0, -1) : line;
      start = nl + 1;
    }
    if (start > 0) remainder = remainder.slice(start);
  }
  remainder += decoder.decode();
  if (remainder.length > 0) {
    yield remainder.endsWith("\r") ? remainder.slice(0, -1) : remainder;
  }
}

async function* sortSpoolInMemory(spoolPath: string): AsyncGenerator<SortEntry> {
  const entries: SortEntry[] = [];
  const fsStream = createReadStream(spoolPath);
  const gunzip = fsStream.pipe(createGunzip());
  try {
    for await (const line of readLinesByNewline(gunzip)) {
      if (!line) continue;
      entries.push(parseSpoolLine(line));
    }
  } finally {
    gunzip.destroy();
    fsStream.destroy();
  }
  entries.sort(compareSortEntries);
  for (const e of entries) yield e;
}

/**
 * Bounded-memory external merge-sort for large single-day spool files (> `maxInMemorySortBytes`).
 * Splits into gzipped sorted run files of <= `runBudgetBytes` uncompressed, then k-way merges
 * streaming in O(K) RAM.
 */
async function* externalMergeSortSpool(
  spoolPath: string,
  spoolDir: string,
  runBudgetBytes: number,
): AsyncGenerator<SortEntry> {
  const runPaths: string[] = [];
  let batch: SortEntry[] = [];
  let batchBytes = 0;

  const flushRun = async () => {
    if (batch.length === 0) return;
    batch.sort(compareSortEntries);
    const runPath = join(spoolDir, `run-${runPaths.length}-${Date.now()}.tsv.gz`);
    const body = `${batch.map((e) => `${JSON.stringify(e.sortKey)}\t${JSON.stringify(e.eventName)}\t${e.json}`).join("\n")}\n`;
    await writeFile(runPath, gzipSync(Buffer.from(body, "utf-8"), { level: 1 }));
    runPaths.push(runPath);
    batch = [];
    batchBytes = 0;
  };

  const fsStream = createReadStream(spoolPath);
  const gunzip = fsStream.pipe(createGunzip());
  try {
    for await (const line of readLinesByNewline(gunzip)) {
      if (!line) continue;
      const entry = parseSpoolLine(line);
      batch.push(entry);
      batchBytes += entry.bytes;
      if (batchBytes >= runBudgetBytes) {
        await flushRun();
      }
    }
    await flushRun();
  } finally {
    gunzip.destroy();
    fsStream.destroy();
  }

  const readers = runPaths.map((path) => {
    const stream = createReadStream(path);
    const gz = stream.pipe(createGunzip());
    const gen = readLinesByNewline(gz);
    return { stream, gz, gen, head: null as SortEntry | null };
  });

  try {
    for (const r of readers) {
      r.head = await nextNonEmptyEntry(r.gen);
    }

    while (true) {
      let bestIdx = -1;
      for (let i = 0; i < readers.length; i++) {
        const cur = readers[i]?.head;
        if (!cur) continue;
        if (bestIdx === -1) {
          bestIdx = i;
        } else {
          const best = readers[bestIdx]?.head;
          if (best && compareSortEntries(cur, best) < 0) {
            bestIdx = i;
          }
        }
      }
      if (bestIdx === -1) break;
      const chosen = readers[bestIdx];
      if (!chosen?.head) break;
      yield chosen.head;
      chosen.head = await nextNonEmptyEntry(chosen.gen);
    }
  } finally {
    for (const r of readers) {
      await r.gen.return(undefined).catch(() => {});
      r.gz.destroy();
      r.stream.destroy();
    }
    for (const p of runPaths) {
      await rm(p, { force: true }).catch(() => {});
    }
  }
}

async function nextNonEmptyEntry(iter: AsyncIterator<string>): Promise<SortEntry | null> {
  while (true) {
    const next = await iter.next();
    if (next.done) return null;
    if (next.value) return parseSpoolLine(next.value);
  }
}

/** Parses `created_at` or `timestamp` (converting timezone offsets to UTC) into YYYY-MM-DD. */
function extractBestEffortUtcDay(event: StoredPostHogEvent): string | null {
  for (const candidate of [event.created_at, event.timestamp]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    // Normalize space separator / bare timestamp without timezone to UTC before parsing.
    const iso = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
    const hasZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(iso);
    const dt = new Date(hasZone ? iso : `${iso}Z`);
    if (!Number.isNaN(dt.getTime())) {
      return dt.toISOString().slice(0, 10);
    }
  }
  return null;
}

/** Stored PostHog export rows (spec `6.9.rows`). */
export const POSTHOG_STAGE_SOURCE: StageSource = {
  source: "posthog",
  normalize: (event, options) => normalizeStoredPostHogEvent(event, options),
  lossKey(event) {
    const day = extractBestEffortUtcDay(event);
    const eventName = typeof event.event === "string" ? event.event : "";
    if (!day || !eventName) return null;
    return { day, eventName, dedupeKey: typeof event.uuid === "string" ? event.uuid.trim() : "" };
  },
};

function bump(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

function bumpMap(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}
