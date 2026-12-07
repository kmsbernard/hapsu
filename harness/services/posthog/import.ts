/**
 * PostHog ImportSpec (Node runtime wrapper over `import-spec.ts`) (H6a, §6.2, §9.2–§9.4).
 *
 * Adds state-dir `readableDays(now)`, `preflightCheckB(now)`, `seed()`, and PostHog
 * File Download Batch Export `exportDay(day)` on top of the pure Web-Standard core.
 */
import zlib from "node:zlib";
import { readSeedLedger } from "../../cli/ledger.ts";
import { inspectStateDir } from "../../cli/state-dir.ts";
import {
  bytesToUtf8,
  type DayRange,
  OracleBlockedError,
  type OraclePreflight,
  type RawRequest,
  type SeedReceipt,
} from "../../core/index.ts";
import type { CheckableImportSpec } from "../../import/check-types.ts";
import { posthogManifest } from "../../protocols/index.ts";
import {
  buildSyntheticPostHogExportLines,
  createPurePostHogImportSpec,
  POSTHOG_DEFAULT_SEED_V2,
  POSTHOG_IMPORT_GENERATOR_V2,
} from "./import-spec.ts";

export { buildSyntheticPostHogExportLines, POSTHOG_DEFAULT_SEED_V2, POSTHOG_IMPORT_GENERATOR_V2 };

const CLOSED_WINDOW_HOURS = 72; // 48h after end of UTC day = day + 3 UTC days

function parseHttpsOrigin(raw: string, label: string): string {
  if (raw.trim() !== raw || raw.length === 0) {
    throw new OracleBlockedError("BLOCKED_ENV", `${label} must be a valid HTTPS origin`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OracleBlockedError("BLOCKED_ENV", `${label} must be a valid HTTPS origin`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new OracleBlockedError("BLOCKED_ENV", `${label} must be a valid HTTPS origin`);
  }
  return parsed.origin;
}

async function drainQuietly(res: Response): Promise<void> {
  try {
    await res.text();
  } catch {
    // Ignore body drain failure so classified HTTP status verdicts are preserved.
  }
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDay(d);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function createPostHogImportSpec(options?: {
  readonly pollIntervalMs?: number | undefined;
}): CheckableImportSpec {
  const pure = createPurePostHogImportSpec();
  const pollIntervalMs = options?.pollIntervalMs ?? 3_000;

  return {
    ...pure,

    readableDays(now: Date): DayRange {
      const { state } = inspectStateDir();
      if (!state.exists) return { from: "", to: "" };
      const ledger = readSeedLedger(state.stateDir, "posthog");
      const cutoffDay = utcDay(new Date(now.getTime() - CLOSED_WINDOW_HOURS * 3600 * 1000));
      const closed = Object.keys(ledger.days)
        .filter((d) => d <= cutoffDay)
        .sort();
      const latest = closed[closed.length - 1];
      if (!latest) return { from: "", to: "" };
      return { from: latest, to: latest };
    },

    async preflightCheckB(now: Date = new Date()): Promise<OraclePreflight> {
      const { state, credentials } = inspectStateDir();
      if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `State directory or projects.json missing/invalid (${state.projectsPath})`,
        };
      }
      if (state.credentialsModeError) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail: state.credentialsModeError,
        };
      }
      const seeded = state.projects.projects.find(
        (p) => p.service === "posthog" && p.role === "seeded",
      );
      if (!seeded) {
        return {
          ok: false,
          verdict: "BLOCKED_ENV",
          detail: `No posthog project with role "seeded" in ${state.projectsPath}`,
        };
      }
      if (!credentials.HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY) {
        return {
          ok: false,
          verdict: "BLOCKED_CREDENTIALS",
          detail: "Missing HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY",
        };
      }
      const range = this.readableDays(now);
      if (!range.from) {
        const ledger = readSeedLedger(state.stateDir, "posthog");
        const newest = Object.keys(ledger.days).sort().at(-1);
        const detail = newest
          ? `No closed readable seeded day yet (latest seeded day is ${newest}; readable starting ${addDays(newest, 3)} UTC)`
          : "No seeded day recorded in seed-posthog.json; run `pnpm harness seed posthog` first";
        return { ok: false, verdict: "BLOCKED_STALE_SEED", detail };
      }
      return {
        ok: true,
        verdict: "PASS",
        detail: `PostHog seeded project & closed day ${range.from} ready`,
      };
    },

    resolveSeededCliTarget(env: NodeJS.ProcessEnv = process.env) {
      const { state, credentials } = inspectStateDir(env);
      const seeded = state.projects?.projects.find(
        (p) => p.service === "posthog" && p.role === "seeded",
      );
      if (!seeded) {
        throw new OracleBlockedError("BLOCKED_ENV", 'No posthog project with role "seeded"');
      }
      const apiKey = credentials.HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY;
      if (!apiKey) {
        throw new OracleBlockedError(
          "BLOCKED_CREDENTIALS",
          "Missing HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY",
        );
      }
      const host = (seeded.export_host ?? seeded.host).replace(/\/$/, "");
      return {
        extraArgs: ["--posthog-project", seeded.project_id, "--posthog-host", host],
        extraEnv: { POSTHOG_API_KEY: apiKey },
        redactValues: [apiKey, seeded.project_id],
      };
    },

    async seed(slice: readonly RawRequest[], day: string): Promise<SeedReceipt> {
      const { state, credentials } = inspectStateDir();
      const seeded = state.projects?.projects.find(
        (p) => p.service === "posthog" && p.role === "seeded",
      );
      if (!seeded) {
        throw new OracleBlockedError("BLOCKED_ENV", 'No posthog project with role "seeded"');
      }
      const writeKey = credentials.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY;
      if (!writeKey || writeKey.startsWith("phx_")) {
        throw new OracleBlockedError(
          "BLOCKED_CREDENTIALS",
          "HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY missing or is a Personal API Key (expected phc_...)",
        );
      }
      const host = parseHttpsOrigin(seeded.host, "posthog/seeded host");
      const fakeKey = posthogManifest.wire.fakeKeys.python ?? "";
      let eventCount = 0;

      for (const req of slice) {
        const rawText = req.body ? bytesToUtf8(req.body) : "";
        const outgoing = fakeKey ? rawText.split(fakeKey).join(writeKey) : rawText;
        try {
          const parsed = JSON.parse(outgoing) as { batch?: unknown[] };
          if (Array.isArray(parsed.batch)) eventCount += parsed.batch.length;
        } catch {
          // ignore
        }
        let res: Response;
        try {
          res = await fetch(`${host}${req.path}${req.query ? `?${req.query}` : ""}`, {
            method: req.method,
            headers: req.headers,
            body: outgoing,
            redirect: "manual",
          });
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog seeded capture network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          await drainQuietly(res);
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog seeded capture rejected redirect (HTTP ${res.status})`,
          );
        }
        if (res.status === 401 || res.status === 403) {
          await drainQuietly(res);
          throw new OracleBlockedError(
            "BLOCKED_CREDENTIALS",
            `PostHog seeded capture returned HTTP ${res.status}`,
          );
        }
        if (res.status === 429) {
          await drainQuietly(res);
          throw new OracleBlockedError(
            "BLOCKED_RATE_LIMIT",
            "PostHog seeded capture returned HTTP 429",
          );
        }
        if (!res.ok) {
          await drainQuietly(res);
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog seeded capture failed with HTTP ${res.status}`,
          );
        }
        try {
          await res.text();
        } catch (err) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog seeded capture response body read error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return { day, generatorVersion: POSTHOG_IMPORT_GENERATOR_V2, eventCount };
    },

    async *exportDay(day: string): AsyncIterable<unknown> {
      const { state, credentials } = inspectStateDir();
      const seeded = state.projects?.projects.find(
        (p) => p.service === "posthog" && p.role === "seeded",
      );
      if (!seeded) {
        throw new OracleBlockedError("BLOCKED_ENV", 'No posthog project with role "seeded"');
      }
      const apiKey = credentials.HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY;
      if (!apiKey) {
        throw new OracleBlockedError(
          "BLOCKED_CREDENTIALS",
          "Missing HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY",
        );
      }
      const exportHost = (seeded.export_host ?? seeded.host).replace(/\/$/, "");
      const baseUrl = `${exportHost}/api/projects/${encodeURIComponent(seeded.project_id)}/file_download_batch_exports/`;

      let startRes: Response;
      try {
        startRes = await fetch(baseUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "events",
            file: { format: "JSONLines", compression: "gzip", max_size_mb: 128 },
            data_interval_start: `${day}T00:00:00Z`,
            data_interval_end: `${addDays(day, 1)}T00:00:00Z`,
          }),
        });
      } catch (err) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          `PostHog batch export start network error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (startRes.status === 401 || startRes.status === 403) {
        throw new OracleBlockedError(
          "BLOCKED_CREDENTIALS",
          `PostHog batch export rejected credentials with HTTP ${startRes.status}`,
        );
      }
      if (startRes.status === 429) {
        throw new OracleBlockedError(
          "BLOCKED_RATE_LIMIT",
          "PostHog batch export start returned HTTP 429",
        );
      }
      if (!startRes.ok) {
        throw new OracleBlockedError(
          "BLOCKED_ENV",
          `PostHog batch export start failed with HTTP ${startRes.status}`,
        );
      }

      const startJson = (await startRes.json()) as { id?: string };
      if (!startJson.id) {
        throw new OracleBlockedError("BLOCKED_ENV", "PostHog batch export returned no run id");
      }

      let files: string[] | null = null;
      for (let i = 0; i < 40; i++) {
        if (pollIntervalMs > 0) await sleep(pollIntervalMs);
        const pollRes = await fetch(`${baseUrl}${encodeURIComponent(startJson.id)}/`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (pollRes.status === 429) {
          throw new OracleBlockedError("BLOCKED_RATE_LIMIT", "PostHog batch export poll 429");
        }
        if (!pollRes.ok) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog batch export poll failed with HTTP ${pollRes.status}`,
          );
        }
        const status = (await pollRes.json()) as {
          status?: string;
          files?: string[];
          latest_error?: string | null;
        };
        if (status.status === "Completed") {
          files = Array.isArray(status.files) ? status.files : [];
          break;
        }
        if (status.status && !["Starting", "Running", "NotStarted"].includes(status.status)) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog batch export ended with status ${status.status}: ${status.latest_error ?? ""}`,
          );
        }
      }
      if (files === null) {
        throw new OracleBlockedError("BLOCKED_ENV", "PostHog batch export timed out polling");
      }

      for (const fileName of files) {
        const dlRes = await fetch(
          `${baseUrl}${encodeURIComponent(startJson.id)}/download/?file=${encodeURIComponent(fileName)}`,
          { headers: { Authorization: `Bearer ${apiKey}` } },
        );
        if (!dlRes.ok) {
          throw new OracleBlockedError(
            "BLOCKED_ENV",
            `PostHog export file download failed with HTTP ${dlRes.status}`,
          );
        }
        const buf = Buffer.from(await dlRes.arrayBuffer());
        const text =
          buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
            ? zlib.gunzipSync(buf).toString("utf8")
            : buf.toString("utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          yield JSON.parse(line);
        }
      }
    },
  };
}
