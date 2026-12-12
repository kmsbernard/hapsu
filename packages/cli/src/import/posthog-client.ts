/**
 * PostHog File Download Batch Exports & HogQL verification client (brief 6.9).
 *
 * Uses PostHog's documented file download batch export API:
 *   POST /api/projects/{project_id}/file_download_batch_exports/
 *   GET  /api/projects/{project_id}/file_download_batch_exports/{run_id}/
 *   GET  /api/projects/{project_id}/file_download_batch_exports/{run_id}/download/{part}/
 *
 * Personal API keys are read from the environment only, never persisted in resume state,
 * never logged, and stripped on any cross-origin redirect (e.g. presigned S3/GCS URLs).
 */

import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { UsageError } from "../io.ts";
import {
  describeNetworkError,
  fetchWithRetry,
  NetworkRetryError,
  type RetryDeps,
  redactSecrets,
} from "../net.ts";
import { addUtcDays, type ExportWindow, minUtcDay } from "./window.ts";

export const DEFAULT_POSTHOG_HOST = "https://us.posthog.com";
export const POSTHOG_API_KEY_ENV = ["POSTHOG_API_KEY"] as const;
export const DEFAULT_EXPORT_PART_MAX_MB = 128;
export const HOGQL_SLICE_DAYS = 60;
export const HOGQL_ROW_LIMIT = 50_000;
const HOGQL_ASYNC_POLL_INTERVAL_MS = 2_000;
const HOGQL_ASYNC_MAX_WAIT_MS = 5 * 60_000;

export const PENDING_EXPORT_STATUSES: ReadonlySet<string> = new Set([
  "Starting",
  "Running",
  "NotStarted",
]);
export const TERMINAL_FAILURE_EXPORT_STATUSES: ReadonlySet<string> = new Set([
  "Cancelled",
  "Failed",
  "FailedRetryable",
  "FailedBilling",
  "Terminated",
  "TimedOut",
  "Expired",
]);
const PENDING_STATUSES = PENDING_EXPORT_STATUSES;
const TERMINAL_FAILURE_STATUSES = TERMINAL_FAILURE_EXPORT_STATUSES;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_DOWNLOAD_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

export class PostHogExportError extends Error {
  override name = "PostHogExportError";
  readonly status: number | undefined;
  readonly exportStatus: string | undefined;
  readonly restartRequired: boolean;

  constructor(
    message: string,
    opts: { status?: number; exportStatus?: string; restartRequired?: boolean } = {},
  ) {
    super(message);
    this.status = opts.status;
    this.exportStatus = opts.exportStatus;
    this.restartRequired = opts.restartRequired === true;
  }
}

export class PostHogHostUnreachableError extends UsageError {
  override name = "PostHogHostUnreachableError";
}

export interface PostHogExportRun {
  readonly id: string;
  readonly status: string;
  readonly files: readonly string[];
  readonly recordsCompleted: number | null;
  readonly errorDetail: string | null;
}

export interface WindowExportState {
  readonly host: string;
  readonly projectId: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly intervalStart: string;
  readonly intervalEnd: string;
  readonly exportRunId: string;
  readonly status: string;
  readonly files: readonly string[];
  readonly recordsCompleted: number | null;
  readonly downloadedFiles: readonly string[];
}

export interface ExportWindowResult {
  readonly window: ExportWindow;
  readonly exportRunId: string;
  readonly recordsCompleted: number | null;
  readonly localFiles: readonly string[];
  readonly resumed: boolean;
}

export interface PostHogHogqlCountsResult {
  readonly counts: Map<string, number>;
  readonly truncatedSlices: string[];
}

export interface PostHogClientOptions {
  readonly host: string;
  readonly projectId: string;
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly maxPollMs?: number;
  /** Idle timeout per HTTP connect/chunk read during part downloads (default: 120 s). */
  readonly downloadIdleTimeoutMs?: number;
  /** Max retry attempts per part download (default: 3). */
  readonly downloadMaxAttempts?: number;
  /** Per-slice timeout for HogQL verify queries (default: 120 s). */
  readonly queryTimeoutMs?: number;
  /** Max part file size requested from PostHog in MiB (default: 128). */
  readonly maxPartSizeMb?: number;
  readonly now?: () => number;
  readonly retry?: RetryDeps;
}

export function normalizePostHogHost(raw: string | undefined): string {
  const input = (raw ?? DEFAULT_POSTHOG_HOST).trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new UsageError("invalid --posthog-host: expected an https:// URL");
  }
  const isLocal =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new UsageError(
      `invalid --posthog-host "${parsed.origin}": must use https:// (http:// is allowed only for localhost)`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new UsageError("invalid --posthog-host: credentials must not appear in the URL");
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast (224/4) & reserved/broadcast (240/4)
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0] ?? raw;
  // Convert embedded dotted-quad IPv4 tail (e.g. ::ffff:127.0.0.1) to two hex groups.
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4Part = normalized.slice(lastColon + 1);
    const octets = v4Part.split(".").map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const hi = ((octets[0] as number) << 8) | (octets[1] as number);
    const lo = ((octets[2] as number) << 8) | (octets[3] as number);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const total = left.length + right.length;
  if (halves.length === 1 && total !== 8) return null;
  if (halves.length === 2 && total >= 8) return null;

  const missing = halves.length === 2 ? 8 - total : 0;
  const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups.length === 8 ? groups : null;
}

/** True for loopback, RFC 1918, link-local, `.local` / `.internal`, or private IPv4/IPv6 hosts. */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }

  const ipVersion = isIP(h);
  if (ipVersion === 4) {
    const octets = h.split(".").map(Number);
    if (octets.length !== 4) return true;
    return isPrivateIpv4Octets(octets[0] as number, octets[1] as number);
  }
  if (ipVersion === 6) {
    const g = parseIpv6Groups(h);
    if (!g) return true;
    const g0 = g[0] as number;
    const g1 = g[1] as number;
    const g2 = g[2] as number;
    const g3 = g[3] as number;
    const g4 = g[4] as number;
    const g5 = g[5] as number;
    const g6 = g[6] as number;
    const g7 = g[7] as number;
    const prefixZero5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    // :: (unspecified) and ::1 (loopback)
    if (prefixZero5 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    if ((g0 & 0xffc0) === 0xfe80) return true;
    if ((g0 & 0xff00) === 0xff00) return true;
    // ::ffff:0:0/96 (IPv4-mapped), ::0:0/96 (IPv4-compatible), 64:ff9b::/96 (NAT64)
    const isEmbeddedV4 =
      (prefixZero5 && (g5 === 0xffff || g5 === 0)) ||
      (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0);
    if (isEmbeddedV4) {
      return isPrivateIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff);
    }
    return false;
  }
  return false;
}

/**
 * Validates that a normalized PostHog host URL is publicly reachable over HTTPS from a
 * Cloudflare Container (rejects `http://`, loopback, RFC 1918, and `.local` hosts).
 */
export function assertPublicPostHogHost(raw: string | undefined): string {
  const normalized = normalizePostHogHost(raw);
  const parsed = new URL(normalized);
  if (parsed.protocol !== "https:" || isPrivateOrLocalHost(parsed.hostname)) {
    throw new PostHogHostUnreachableError(
      `invalid --posthog-host "${normalized}": Cloudflare Containers can only reach public https:// PostHog hosts (localhost/private addresses are not supported)`,
    );
  }
  return normalized;
}

export function validatePostHogProjectId(raw: string): string {
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(trimmed)) {
    throw new UsageError(
      `invalid --posthog-project "${raw}": expected a PostHog project ID (e.g. 12345)`,
    );
  }
  return trimmed;
}

export class PostHogClient {
  readonly host: string;
  readonly hostOrigin: string;
  readonly projectId: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly maxPollMs: number;
  private readonly downloadIdleTimeoutMs: number;
  private readonly downloadMaxAttempts: number;
  private readonly queryTimeoutMs: number;
  private readonly maxPartSizeMb: number;
  private readonly nowFn: () => number;
  private readonly retry: RetryDeps;

  constructor(options: PostHogClientOptions) {
    this.host = normalizePostHogHost(options.host);
    this.hostOrigin = new URL(this.host).origin;
    this.projectId = validatePostHogProjectId(options.projectId);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleepFn =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.maxPollMs = options.maxPollMs ?? 60 * 60 * 1000;
    this.downloadIdleTimeoutMs = options.downloadIdleTimeoutMs ?? 120_000;
    this.downloadMaxAttempts = options.downloadMaxAttempts ?? 3;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 120_000;
    this.maxPartSizeMb = options.maxPartSizeMb ?? DEFAULT_EXPORT_PART_MAX_MB;
    this.nowFn = options.now ?? (() => Date.now());
    this.retry = options.retry ?? { sleep: this.sleepFn };
  }

  private get secrets(): readonly string[] {
    return [this.apiKey];
  }

  private apiUrl(path: string): string {
    return `${this.host}/api/projects/${encodeURIComponent(this.projectId)}${path}`;
  }

  private async jsonRequest<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    options: { readonly idempotent?: boolean; readonly maxElapsedMs?: number } = {},
  ): Promise<T> {
    const url = this.apiUrl(path);
    const idempotent = options.idempotent ?? method === "GET";
    let res: Response;
    try {
      const outcome = await fetchWithRetry(
        (signal) =>
          this.fetchImpl(url, {
            method,
            signal,
            headers: {
              authorization: `Bearer ${this.apiKey}`,
              accept: "application/json",
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        {
          idempotent,
          secrets: this.secrets,
          ...(options.maxElapsedMs !== undefined ? { maxElapsedMs: options.maxElapsedMs } : {}),
          ...this.retry,
        },
      );
      res = outcome.response;
    } catch (err) {
      const msg =
        err instanceof NetworkRetryError
          ? err.message
          : redactSecrets(err instanceof Error ? err.message : String(err), this.secrets);
      throw new PostHogExportError(`PostHog ${method} ${path} failed: ${msg}`);
    }

    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      // A connection lost mid-body says nothing about the request, so keep `status` unset: that is
      // what marks the error as a network failure (REL-5).
      throw new PostHogExportError(
        `PostHog ${method} ${path} failed while reading the response: ${describeNetworkError(err, this.secrets)}`,
      );
    }
    if (!res.ok) {
      const safeDetail = redactSecrets(extractErrorDetail(text), this.secrets);
      throw new PostHogExportError(
        `PostHog ${method} ${path}: HTTP ${res.status}${safeDetail ? ` (${safeDetail})` : ""}`,
        { status: res.status },
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new PostHogExportError(`PostHog ${method} ${path}: invalid JSON response`, {
        status: res.status,
      });
    }
  }

  /** Starts a file download batch export for one <=7-day UTC window (JSONLines + gzip). */
  async startExport(window: ExportWindow): Promise<PostHogExportRun> {
    const raw = await this.jsonRequest<Record<string, unknown>>(
      "POST",
      "/file_download_batch_exports/",
      {
        model: "events",
        file: {
          format: "JSONLines",
          compression: "gzip",
          max_size_mb: this.maxPartSizeMb,
        },
        data_interval_start: window.intervalStart,
        data_interval_end: window.intervalEnd,
      },
      // Starting a disposable on-demand export is safe to retry and PostHog Cloud can take >30s
      // under load before returning 202.
      { idempotent: true, maxElapsedMs: this.queryTimeoutMs },
    );
    return parseExportRun(raw);
  }

  /** Polls the status of a file download batch export run. */
  async getExport(runId: string): Promise<PostHogExportRun> {
    const raw = await this.jsonRequest<Record<string, unknown>>(
      "GET",
      `/file_download_batch_exports/${encodeURIComponent(runId)}/`,
      undefined,
      { idempotent: true, maxElapsedMs: this.queryTimeoutMs },
    );
    return parseExportRun(raw, runId);
  }

  /** Waits until an export run reaches `Completed`, throwing on terminal failure or timeout. */
  async waitForExport(
    runId: string,
    onPoll?: (run: PostHogExportRun) => void,
  ): Promise<PostHogExportRun> {
    const deadline = this.nowFn() + this.maxPollMs;
    while (true) {
      const run = await this.getExport(runId);
      onPoll?.(run);
      if (run.status === "Completed") return run;
      if (TERMINAL_FAILURE_STATUSES.has(run.status) || !PENDING_STATUSES.has(run.status)) {
        const detail = run.errorDetail ? `: ${redactSecrets(run.errorDetail, this.secrets)}` : "";
        throw new PostHogExportError(
          `PostHog export ${runId} ended with status "${run.status}"${detail}`,
          { exportStatus: run.status },
        );
      }
      if (this.nowFn() >= deadline) {
        throw new PostHogExportError(
          `PostHog export ${runId} timed out after ${Math.round(this.maxPollMs / 1000)}s (last status: ${run.status})`,
          { exportStatus: run.status },
        );
      }
      await this.sleepFn(this.pollIntervalMs);
    }
  }

  /**
   * Downloads one export part to `destPath` atomically (`.part` -> rename).
   *
   * - Follows redirects manually and sends `Authorization` ONLY to the PostHog origin so
   *   `POSTHOG_API_KEY` never reaches presigned S3/GCS URLs.
   * - Uses a per-read idle timeout (`downloadIdleTimeoutMs`) instead of a short total cap,
   *   so slow multi-hundred-MiB downloads succeed as long as bytes keep arriving.
   * - Retries transient HTTP / network / mid-body stream failures up to `downloadMaxAttempts`.
   */
  async downloadPart(runId: string, part: string, destPath: string): Promise<void> {
    let lastError: PostHogExportError | undefined;
    for (let attempt = 1; attempt <= this.downloadMaxAttempts; attempt++) {
      try {
        await this.downloadPartOnce(runId, part, destPath);
        return;
      } catch (err) {
        const exportErr =
          err instanceof PostHogExportError
            ? err
            : new PostHogExportError(
                `PostHog download ${runId}/${part} failed: ${redactSecrets(err instanceof Error ? err.message : String(err), this.secrets)}`,
              );
        lastError = exportErr;
        const retryable =
          exportErr.status === undefined || RETRYABLE_DOWNLOAD_STATUSES.has(exportErr.status);
        if (!retryable || attempt >= this.downloadMaxAttempts) {
          throw exportErr;
        }
        await this.sleepFn(Math.min(1_000 * 2 ** (attempt - 1), 10_000));
      }
    }
    throw lastError ?? new PostHogExportError(`PostHog download ${runId}/${part} failed`);
  }

  private async downloadPartOnce(runId: string, part: string, destPath: string): Promise<void> {
    let currentUrl = this.apiUrl(
      `/file_download_batch_exports/${encodeURIComponent(runId)}/download/${encodeURIComponent(part)}/`,
    );
    let res: Response | undefined;
    let finalSameOrigin = true;

    for (let hop = 0; hop < 6; hop++) {
      const sameOrigin = new URL(currentUrl).origin === this.hostOrigin;
      finalSameOrigin = sameOrigin;
      const headers: Record<string, string> = {};
      if (sameOrigin) headers.authorization = `Bearer ${this.apiKey}`;

      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error("download connect idle timeout")),
        this.downloadIdleTimeoutMs,
      );
      let hopRes: Response;
      try {
        hopRes = await this.fetchImpl(currentUrl, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        throw new PostHogExportError(
          `PostHog download ${runId}/${part} failed: ${redactSecrets(err instanceof Error ? err.message : String(err), this.secrets)}`,
        );
      }
      clearTimeout(timer);

      if (REDIRECT_STATUSES.has(hopRes.status)) {
        const location = hopRes.headers.get("location");
        await hopRes.body?.cancel();
        if (!location) {
          throw new PostHogExportError(
            `PostHog download ${runId}/${part}: HTTP ${hopRes.status} without Location header`,
            { status: hopRes.status },
          );
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      res = hopRes;
      break;
    }

    if (!res) {
      throw new PostHogExportError(`PostHog download ${runId}/${part}: too many redirects`);
    }
    if (!res.ok) {
      let detail = "";
      if (finalSameOrigin) {
        const text = await res.text().catch(() => "");
        detail = redactSecrets(extractErrorDetail(text), this.secrets);
      } else {
        await res.body?.cancel();
      }
      throw new PostHogExportError(
        `PostHog download ${runId}/${part}: HTTP ${res.status}${detail ? ` (${detail})` : ""}`,
        { status: res.status },
      );
    }

    const tmpPath = `${destPath}.part`;
    try {
      if (res.body) {
        await writeStreamWithIdleTimeout(res.body, tmpPath, this.downloadIdleTimeoutMs);
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        await writeFile(tmpPath, buf);
      }
      await rename(tmpPath, destPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw new PostHogExportError(
        `failed saving export part ${part}: ${redactSecrets(err instanceof Error ? err.message : String(err), this.secrets)}`,
      );
    }
  }

  /**
   * Exports and downloads all parts for one `ExportWindow` into `workDir`, resuming from
   * `state.json` if an earlier run for the SAME `(host, projectId, interval)` already
   * started or partially downloaded this window.
   *
   * Terminal failures (`Failed`, `TimedOut`, etc.) and expired part downloads (HTTP 404/410)
   * are written back to `state.json` so resume never gets stuck on a dead export.
   */
  async exportWindowToDir(
    window: ExportWindow,
    workDir: string,
    onProgress?: (message: string) => void,
  ): Promise<ExportWindowResult> {
    const winDir = join(workDir, `${window.fromDay}_${window.toDay}`);
    const statePath = join(winDir, "state.json");
    await mkdir(winDir, { recursive: true });

    for (let cycle = 0; cycle < 2; cycle++) {
      let state = await readWindowState(statePath);
      const resumableStatus =
        state !== null && (state.status === "Completed" || PENDING_STATUSES.has(state.status));
      const stateMatches =
        state !== null &&
        state.host === this.host &&
        state.projectId === this.projectId &&
        state.intervalStart === window.intervalStart &&
        state.intervalEnd === window.intervalEnd &&
        Boolean(state.exportRunId) &&
        resumableStatus;

      let resumed = false;
      let run: PostHogExportRun;

      if (stateMatches && state) {
        resumed = true;
        onProgress?.(`resuming export ${state.exportRunId} (${window.fromDay}..${window.toDay})`);
        if (state.status === "Completed") {
          run = {
            id: state.exportRunId,
            status: state.status,
            files: state.files,
            recordsCompleted: state.recordsCompleted,
            errorDetail: null,
          };
        } else {
          try {
            run = await this.waitForExport(state.exportRunId, (r) => {
              onProgress?.(`export ${r.id}: ${r.status}`);
            });
          } catch (err) {
            if (err instanceof PostHogExportError && err.exportStatus) {
              await writeWindowState(statePath, { ...state, status: err.exportStatus });
            }
            throw err;
          }
        }
      } else {
        onProgress?.(`starting PostHog export (${window.fromDay}..${window.toDay})`);
        const started = await this.startExport(window);
        state = {
          host: this.host,
          projectId: this.projectId,
          fromDay: window.fromDay,
          toDay: window.toDay,
          intervalStart: window.intervalStart,
          intervalEnd: window.intervalEnd,
          exportRunId: started.id,
          status: started.status,
          files: started.files,
          recordsCompleted: started.recordsCompleted,
          downloadedFiles: [],
        };
        await writeWindowState(statePath, state);
        if (started.status === "Completed") {
          run = started;
        } else {
          try {
            run = await this.waitForExport(started.id, (r) => {
              onProgress?.(`export ${r.id}: ${r.status}`);
            });
          } catch (err) {
            if (err instanceof PostHogExportError && err.exportStatus) {
              await writeWindowState(statePath, { ...state, status: err.exportStatus });
            }
            throw err;
          }
        }
      }

      const sortedParts = [...run.files].sort();
      const downloaded = new Set<string>(stateMatches && state ? state.downloadedFiles : []);
      const localFiles: string[] = [];
      let expiredResumed = false;

      for (let i = 0; i < sortedParts.length; i++) {
        const part = sortedParts[i] as string;
        const safeName = `${String(i).padStart(4, "0")}-${part.replace(/[^A-Za-z0-9_.-]/g, "_")}.jsonl.gz`;
        const destPath = join(winDir, safeName);
        if (downloaded.has(part) && (await fileExists(destPath))) {
          localFiles.push(destPath);
          continue;
        }
        onProgress?.(
          `downloading part ${i + 1}/${sortedParts.length} (${window.fromDay}..${window.toDay})`,
        );
        try {
          await this.downloadPart(run.id, part, destPath);
        } catch (err) {
          // If a resumed export's files have expired on PostHog (HTTP 400 "expired", 404, or 410),
          // mark Expired and start a fresh export automatically (N5).
          const isExpired =
            err instanceof PostHogExportError &&
            (err.status === 404 ||
              err.status === 410 ||
              (err.status === 400 && /expired/i.test(err.message)));
          if (resumed && cycle === 0 && isExpired) {
            await writeWindowState(statePath, {
              host: this.host,
              projectId: this.projectId,
              fromDay: window.fromDay,
              toDay: window.toDay,
              intervalStart: window.intervalStart,
              intervalEnd: window.intervalEnd,
              exportRunId: run.id,
              status: "Expired",
              files: sortedParts,
              recordsCompleted: run.recordsCompleted,
              downloadedFiles: [],
            });
            expiredResumed = true;
            break;
          }
          throw err;
        }
        downloaded.add(part);
        localFiles.push(destPath);
        await writeWindowState(statePath, {
          host: this.host,
          projectId: this.projectId,
          fromDay: window.fromDay,
          toDay: window.toDay,
          intervalStart: window.intervalStart,
          intervalEnd: window.intervalEnd,
          exportRunId: run.id,
          status: run.status,
          files: sortedParts,
          recordsCompleted: run.recordsCompleted,
          downloadedFiles: [...downloaded],
        });
      }

      if (expiredResumed) continue;

      await writeWindowState(statePath, {
        host: this.host,
        projectId: this.projectId,
        fromDay: window.fromDay,
        toDay: window.toDay,
        intervalStart: window.intervalStart,
        intervalEnd: window.intervalEnd,
        exportRunId: run.id,
        status: run.status,
        files: sortedParts,
        recordsCompleted: run.recordsCompleted,
        downloadedFiles: [...downloaded],
      });

      return {
        window,
        exportRunId: run.id,
        recordsCompleted: run.recordsCompleted,
        localFiles,
        resumed,
      };
    }

    throw new PostHogExportError(
      `PostHog export for ${window.fromDay}..${window.toDay} could not be downloaded`,
    );
  }

  /**
   * Streams a completed PostHog export part-by-part: downloads 1 part into `workDir`, passes its
   * local path to `onPart` (which returns the number of rows read), and deletes the raw part
   * immediately in `finally` so ephemeral container disk never holds more than one raw part.
   */
  async streamExportParts(
    exportRunId: string,
    workDir: string,
    onPart: (
      localPath: string,
      meta: { readonly part: string; readonly index: number; readonly total: number },
    ) => Promise<number>,
  ): Promise<{
    readonly run: PostHogExportRun;
    readonly rowsRead: number;
    readonly partsProcessed: number;
  }> {
    const run = await this.getExport(exportRunId);
    if (run.status !== "Completed") {
      const restartRequired =
        run.status === "FailedRetryable" ||
        run.status === "Expired" ||
        run.status === "TimedOut" ||
        PENDING_EXPORT_STATUSES.has(run.status);
      throw new PostHogExportError(
        `PostHog export ${exportRunId} is not Completed (status: "${run.status}")`,
        { exportStatus: run.status, restartRequired },
      );
    }
    await mkdir(workDir, { recursive: true });
    const sortedParts = [...run.files].sort();
    let rowsRead = 0;
    for (let i = 0; i < sortedParts.length; i++) {
      const part = sortedParts[i] as string;
      const safeName = `${String(i).padStart(4, "0")}-${part.replace(/[^A-Za-z0-9_.-]/g, "_")}.jsonl.gz`;
      const destPath = join(workDir, safeName);
      try {
        try {
          await this.downloadPart(run.id, part, destPath);
        } catch (err) {
          const isExpired =
            err instanceof PostHogExportError &&
            (err.status === 404 ||
              err.status === 410 ||
              (err.status === 400 && /expired/i.test(err.message)));
          if (isExpired) {
            throw new PostHogExportError(err.message, {
              ...(err.status !== undefined ? { status: err.status } : {}),
              restartRequired: true,
            });
          }
          throw err;
        }
        rowsRead += await onPart(destPath, { part, index: i, total: sortedParts.length });
      } finally {
        await rm(destPath, { force: true }).catch(() => {});
      }
    }
    if (run.recordsCompleted !== null && rowsRead < run.recordsCompleted) {
      throw new PostHogExportError(
        `PostHog export ${run.id} reported ${run.recordsCompleted} rows but only ${rowsRead} were read from downloaded parts`,
        { restartRequired: true },
      );
    }
    return { run, rowsRead, partsProcessed: sortedParts.length };
  }

  /**
   * Executes a HogQL query using PostHog's async query mode (`refresh: "force_async"`) to avoid
   * synchronous HTTP 504 gateway timeouts on `created_at`-filtered scans, while seamlessly
   * accepting direct synchronous `{ results, hasMore }` responses as well.
   */
  async runHogQlQuery(
    hogql: string,
  ): Promise<{ readonly results: unknown[][]; readonly hasMore: boolean }> {
    interface HogQlPayload {
      results?: unknown[][];
      hasMore?: boolean;
      query_status?: {
        id?: string;
        complete?: boolean;
        error?: boolean;
        error_message?: string | null;
        results?: {
          results?: unknown[][];
          hasMore?: boolean;
        } | null;
      };
    }

    const initial = await this.jsonRequest<HogQlPayload>(
      "POST",
      "/query/",
      { query: { kind: "HogQLQuery", query: hogql }, refresh: "force_async" },
      { idempotent: true, maxElapsedMs: this.queryTimeoutMs },
    );

    if (Array.isArray(initial.results)) {
      return { results: initial.results, hasMore: initial.hasMore === true };
    }
    const qs0 = initial.query_status;
    if (qs0?.error) {
      throw new PostHogExportError(
        `PostHog HogQL query failed: ${redactSecrets(String(qs0.error_message ?? "unknown error"), this.secrets)}`,
      );
    }
    if (qs0?.complete && Array.isArray(qs0.results?.results)) {
      return { results: qs0.results.results, hasMore: qs0.results.hasMore === true };
    }
    const queryId = qs0?.id;
    if (!queryId) {
      return { results: [], hasMore: false };
    }

    const deadline = this.nowFn() + Math.max(this.queryTimeoutMs, HOGQL_ASYNC_MAX_WAIT_MS);
    while (this.nowFn() < deadline) {
      await this.sleepFn(Math.min(this.pollIntervalMs, HOGQL_ASYNC_POLL_INTERVAL_MS));
      const polled = await this.jsonRequest<HogQlPayload>(
        "GET",
        `/query/${encodeURIComponent(queryId)}/`,
        undefined,
        { idempotent: true, maxElapsedMs: this.queryTimeoutMs },
      );
      if (Array.isArray(polled.results)) {
        return { results: polled.results, hasMore: polled.hasMore === true };
      }
      const qs = polled.query_status;
      if (qs?.error) {
        throw new PostHogExportError(
          `PostHog HogQL query ${queryId} failed: ${redactSecrets(String(qs.error_message ?? "unknown error"), this.secrets)}`,
        );
      }
      if (qs?.complete) {
        const inner = qs.results;
        return {
          results: Array.isArray(inner?.results) ? inner.results : [],
          hasMore: inner?.hasMore === true,
        };
      }
    }
    throw new PostHogExportError(`PostHog HogQL async query ${queryId} timed out`);
  }

  /**
   * Queries per-day, per-event-name distinct UUID counts from PostHog's HogQL Query API
   * for `--verify`.
   *
   * - Uses `refresh: "force_async"` + polling in <=60-day slices so 365-day projects neither
   *   hit HTTP 504 gateway timeouts on `created_at` scans nor PostHog's 50,000-row cap.
   * - Converts timestamps explicitly to UTC (`toDate(toTimeZone(..., 'UTC'))`) so non-UTC
   *   PostHog projects bucket days identically to Hapsu.
   * - Flags any slice hitting `HOGQL_ROW_LIMIT` in `truncatedSlices` so `--verify` never
   *   passes silently on truncated results.
   */
  async queryEventCountsByDay(
    fromDay: string,
    toDayInclusive: string,
  ): Promise<PostHogHogqlCountsResult> {
    const counts = new Map<string, number>();
    const truncatedSlices: string[] = [];

    let cursor = fromDay;
    while (cursor <= toDayInclusive) {
      const candidateEnd = addUtcDays(cursor, HOGQL_SLICE_DAYS - 1);
      const sliceEnd = minUtcDay(candidateEnd, toDayInclusive);
      const exclusiveNext = addUtcDays(sliceEnd, 1);

      const hogql = [
        "SELECT",
        "  toString(toDate(toTimeZone(coalesce(created_at, timestamp), 'UTC'))) AS day,",
        "  event,",
        "  countDistinct(uuid) AS cnt",
        "FROM events",
        `WHERE coalesce(created_at, timestamp) >= toDateTime('${cursor} 00:00:00', 'UTC')`,
        `  AND coalesce(created_at, timestamp) < toDateTime('${exclusiveNext} 00:00:00', 'UTC')`,
        "GROUP BY day, event",
        "ORDER BY day, event",
        `LIMIT ${HOGQL_ROW_LIMIT}`,
      ].join("\n");

      const response = await this.runHogQlQuery(hogql);

      const rows = response.results;
      if (response.hasMore || rows.length >= HOGQL_ROW_LIMIT) {
        truncatedSlices.push(`posthog:${cursor}..${sliceEnd}`);
      }

      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const day = String(row[0] ?? "").slice(0, 10);
        const eventName = String(row[1] ?? "");
        const count = Number(row[2] ?? 0);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(count)) continue;
        const key = `${day}\0${eventName}`;
        counts.set(key, (counts.get(key) ?? 0) + count);
      }

      cursor = exclusiveNext;
    }

    return { counts, truncatedSlices };
  }
}

async function writeStreamWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  destPath: string,
  idleTimeoutMs: number,
): Promise<void> {
  const reader = body.getReader();
  const out = createWriteStream(destPath);
  const outDone = new Promise<void>((resolve, reject) => {
    out.once("finish", resolve);
    out.once("error", reject);
  });
  try {
    while (true) {
      const readResult = await readWithTimeout(reader, idleTimeoutMs);
      if (readResult.done) break;
      const chunk = readResult.value;
      if (chunk && chunk.byteLength > 0) {
        if (!out.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              out.off("error", onError);
              resolve();
            };
            const onError = (err: Error) => {
              out.off("drain", onDrain);
              reject(err);
            };
            out.once("drain", onDrain);
            out.once("error", onError);
          });
        }
      }
    }
    out.end();
    await outDone;
  } catch (err) {
    out.destroy();
    await reader.cancel().catch(() => {});
    throw err;
  }
}

function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`download stalled for ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    reader.read().then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function parseExportRun(raw: Record<string, unknown>, fallbackId?: string): PostHogExportRun {
  const id =
    typeof raw.id === "string" && raw.id
      ? raw.id
      : raw.id != null && String(raw.id)
        ? String(raw.id)
        : (fallbackId ?? "");
  if (!id) throw new PostHogExportError("PostHog export response missing run id");
  const status = typeof raw.status === "string" ? raw.status : "Unknown";
  const files = Array.isArray(raw.files)
    ? raw.files.filter((f): f is string => typeof f === "string" && f.length > 0)
    : [];
  const recordsCompleted =
    typeof raw.records_completed === "number" && Number.isFinite(raw.records_completed)
      ? raw.records_completed
      : null;
  const errorDetail =
    typeof raw.error === "string" && raw.error
      ? raw.error
      : typeof raw.latest_error === "string" && raw.latest_error
        ? raw.latest_error
        : null;
  return { id, status, files, recordsCompleted, errorDetail };
}

function extractErrorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ["detail", "error", "message"]) {
      if (typeof parsed[key] === "string" && parsed[key]) return parsed[key] as string;
    }
  } catch {
    // Plain text error body
  }
  return trimmed.slice(0, 200);
}

async function readWindowState(path: string): Promise<WindowExportState | null> {
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as WindowExportState;
    if (
      typeof parsed?.exportRunId === "string" &&
      typeof parsed?.host === "string" &&
      typeof parsed?.projectId === "string"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeWindowState(path: string, state: WindowExportState): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
  await rename(tmp, path);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}
