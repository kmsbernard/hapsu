/**
 * H0 Vendor Probe (design §9.5, §9.6, §15 row H0, §16).
 *
 * Measures every vendor question in design §16 against the human-configured projects in
 * `~/.local/state/hapsu-harness/`:
 *   - Writes ONLY to `scratch` projects (never to `sample`, and keeps `seeded` clean for the
 *     actual versioned seed job!).
 *   - Any bounded export from `sample` is written only under `<stateDir>/samples/` and deleted
 *     in `finally`; ONLY allowlisted shape/metadata (zero PII, zero custom keys, zero values,
 *     zero credentials, zero raw project IDs) is printed or returned.
 *   - Tracks every Mixpanel export query in `<stateDir>/ledger/` and stops immediately on 429
 *     or budget exhaustion (`BLOCKED_RATE_LIMIT`).
 *
 * Run:
 *   node --experimental-strip-types harness/import/h0-probe.ts [--out-json /tmp/h0.json]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { consumeProjectBudget } from "../cli/ledger.ts";
import { inspectStateDir } from "../cli/state-dir.ts";
import type { HarnessProjectEntry as ProjectEntry } from "../core/index.ts";

const MIXPANEL_HOURLY_LIMIT = 55; // Leave headroom under Mixpanel's 60/hr limit

function assertScratchRole(role: string): void {
  if (role !== "scratch") {
    throw new Error(`SAFETY REFUSAL: H0 probe may write ONLY to role "scratch" (got "${role}")`);
  }
}

/** Tracks any active ephemeral sample file so signal/exit handlers always delete it (B1). */
const ACTIVE_SAMPLE_FILES = new Set<string>();

function cleanupActiveSampleFiles(): void {
  for (const filePath of ACTIVE_SAMPLE_FILES) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // best effort on exit/signal
    }
    ACTIVE_SAMPLE_FILES.delete(filePath);
  }
}

function registerSampleCleanupHandlers(): void {
  process.once("exit", cleanupActiveSampleFiles);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      cleanupActiveSampleFiles();
      process.exit(130);
    });
  }
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, delta: number): Date {
  return new Date(date.getTime() + delta * 86_400_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function basicAuth(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
}

function findProject(
  projects: readonly ProjectEntry[],
  service: string,
  role: "scratch" | "seeded" | "sample",
): ProjectEntry | undefined {
  return projects.find((p) => p.service === service && p.role === role);
}

function sanitizeErrorSnippet(text: string, secrets: readonly string[]): string {
  // Redact EVERY secret/project ID BEFORE truncating so a secret crossing char 400 cannot leak a prefix (N6).
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("<REDACTED>");
  }
  return out.slice(0, 400);
}

// ---------------------------------------------------------------------------
// PostHog probes (scratch write + HogQL + File Download Batch Export + concurrency,
//                 seeded read-only scope check, sample read-only check)
// ---------------------------------------------------------------------------

async function posthogJson(
  url: string,
  apiKey: string,
  method: "GET" | "POST",
  body: unknown,
  secrets: readonly string[],
): Promise<{ status: number; ok: boolean; json: unknown; snippet: string }> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, snippet: sanitizeErrorSnippet(text, secrets) };
}

async function downloadPostHogPart(
  url: string,
  apiKey: string,
): Promise<{ status: number; bytes: Buffer }> {
  // Follow redirects manually so Authorization is NEVER sent to a cross-origin presigned S3/GCS URL.
  const firstOrigin = new URL(url).origin;
  let currentUrl = url;
  for (let hop = 0; hop < 5; hop++) {
    const sameOrigin = new URL(currentUrl).origin === firstOrigin;
    const res = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: sameOrigin ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) return { status: res.status, bytes: Buffer.alloc(0) };
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    const arr = await res.arrayBuffer();
    return { status: res.status, bytes: Buffer.from(arr) };
  }
  throw new Error("Too many redirects downloading PostHog batch export part");
}

async function probePostHog(
  projects: readonly ProjectEntry[],
  creds: Readonly<Record<string, string>>,
  secrets: readonly string[],
  runId: string,
) {
  const scratch = findProject(projects, "posthog", "scratch");
  const seeded = findProject(projects, "posthog", "seeded");
  const sample = findProject(projects, "posthog", "sample");
  const out: Record<string, unknown> = {
    projects_configured: {
      scratch: Boolean(scratch),
      seeded: Boolean(seeded),
      sample: Boolean(sample),
    },
  };

  // 1. PostHog scratch: write synthetic probe events -> HogQL -> File Download Batch Export -> Concurrency
  if (scratch) {
    assertScratchRole(scratch.role);
    const writeKey = creds.HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY;
    const apiKey = creds.HAPSU_HARNESS_POSTHOG_SCRATCH_API_KEY;
    const ingestHost = scratch.host.replace(/\/$/, "");
    const exportHost = (scratch.export_host ?? scratch.host).replace(/\/$/, "");
    const now = new Date();
    const today = utcDay(now);
    const u = `h0-user-${runId}`;
    const a = `h0-anon-${runId}`;
    const uuids = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];

    const batchPayload = {
      api_key: writeKey,
      sent_at: now.toISOString(),
      batch: [
        {
          event: "h0_probe_track",
          distinct_id: u,
          uuid: uuids[0],
          timestamp: now.toISOString(),
          properties: {
            $lib: "hapsu-h0-probe",
            $lib_version: "0.1.0",
            hapsu_harness: { kind: "probe", run_id: runId },
            amount: 42,
          },
        },
        {
          event: "$identify",
          distinct_id: u,
          uuid: uuids[1],
          timestamp: now.toISOString(),
          properties: {
            $anon_distinct_id: a,
            $set: { plan: "probe" },
            $lib: "hapsu-h0-probe",
            hapsu_harness: { kind: "probe", run_id: runId },
          },
        },
        {
          event: "$pageview",
          distinct_id: u,
          uuid: uuids[2],
          timestamp: now.toISOString(),
          properties: {
            $current_url: "https://synthetic.example.test/h0?utm_source=probe",
            $lib: "hapsu-h0-probe",
            hapsu_harness: { kind: "probe", run_id: runId },
          },
        },
        {
          event: "$groupidentify",
          distinct_id: `$company_${runId}`,
          uuid: uuids[3],
          timestamp: now.toISOString(),
          properties: {
            $group_type: "company",
            $group_key: `acme-${runId}`,
            $group_set: { name: "Acme Probe" },
            $lib: "hapsu-h0-probe",
            hapsu_harness: { kind: "probe", run_id: runId },
          },
        },
      ],
    };

    const sendRes = await fetch(`${ingestHost}/batch/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(batchPayload),
    });
    const sendText = await sendRes.text();
    const scratchRes: Record<string, unknown> = {
      ingest_status: sendRes.status,
      ingest_ok: sendRes.ok,
      ingest_body: sanitizeErrorSnippet(sendText, secrets),
      events_sent: batchPayload.batch.length,
    };

    if (apiKey) {
      // Wait briefly for PostHog ingestion pipeline, then poll HogQL for our 4 UUIDs.
      let hogqlFound = 0;
      let hogqlLagSec: number | null = null;
      let hogqlError: string | null = null;
      const sendAtMs = Date.now();
      const uuidListSql = uuids.map((id) => `'${id}'`).join(", ");

      for (const waitMs of [5_000, 10_000, 15_000, 20_000]) {
        await sleep(waitMs);
        const q = await posthogJson(
          `${exportHost}/api/projects/${encodeURIComponent(scratch.project_id)}/query/`,
          apiKey,
          "POST",
          {
            query: {
              kind: "HogQLQuery",
              query: `SELECT uuid, event, distinct_id, timestamp, created_at FROM events WHERE uuid IN (${uuidListSql})`,
            },
          },
          secrets,
        );
        if (!q.ok) {
          hogqlError = `HTTP ${q.status}: ${q.snippet}`;
          break;
        }
        const results = (q.json as { results?: unknown[] } | null)?.results;
        if (Array.isArray(results) && results.length > 0) {
          hogqlFound = results.length;
          if (hogqlLagSec === null) hogqlLagSec = Math.round((Date.now() - sendAtMs) / 1000);
          if (hogqlFound >= uuids.length) break;
        }
      }
      scratchRes.hogql_query = {
        found: hogqlFound,
        expected: uuids.length,
        lag_seconds: hogqlLagSec,
        error: hogqlError,
      };

      // Test File Download Batch Export on free plan + concurrent 2nd export!
      // PostHog rejects future `data_interval_end`, so end at current UTC timestamp (<= now).
      const exportUrl = `${exportHost}/api/projects/${encodeURIComponent(scratch.project_id)}/file_download_batch_exports/`;
      const intervalEnd = new Date(Date.now() - 5_000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const exportBody = {
        model: "events",
        file: { format: "JSONLines", compression: "gzip", max_size_mb: 128 },
        data_interval_start: `${today}T00:00:00Z`,
        data_interval_end: intervalEnd,
      };

      const [exp1, exp2] = await Promise.all([
        posthogJson(exportUrl, apiKey, "POST", exportBody, secrets),
        posthogJson(exportUrl, apiKey, "POST", exportBody, secrets),
      ]);

      const exportProbe: Record<string, unknown> = {
        first_start_status: exp1.status,
        first_start_ok: exp1.ok,
        second_concurrent_start_status: exp2.status,
        second_concurrent_start_ok: exp2.ok,
        ...(exp1.ok ? {} : { first_error: exp1.snippet }),
        ...(exp2.ok ? {} : { second_error: exp2.snippet }),
      };

      const pollExport = async (startJson: unknown) => {
        const id = (startJson as { id?: string } | null)?.id;
        if (!id) return null;
        const t0 = Date.now();
        for (let i = 0; i < 30; i++) {
          await sleep(3_000);
          const st = await posthogJson(
            `${exportUrl}${encodeURIComponent(id)}/`,
            apiKey,
            "GET",
            undefined,
            secrets,
          );
          if (!st.ok) return { id, http_status: st.status, error: st.snippet };
          const rec = st.json as {
            status?: string;
            files?: string[];
            records_completed?: number | null;
            latest_error?: string | null;
          };
          if (rec.status === "Completed") {
            return {
              id,
              status: rec.status,
              elapsed_s: Math.round((Date.now() - t0) / 1000),
              records_completed: rec.records_completed ?? null,
              files_count: Array.isArray(rec.files) ? rec.files.length : 0,
              files: Array.isArray(rec.files) ? rec.files : [],
            };
          }
          if (rec.status && !["Starting", "Running", "NotStarted"].includes(rec.status)) {
            return {
              id,
              status: rec.status,
              elapsed_s: Math.round((Date.now() - t0) / 1000),
              error: rec.latest_error ?? null,
            };
          }
        }
        return { id, status: "POLL_TIMEOUT" };
      };

      const [poll1, poll2] = await Promise.all([
        exp1.ok ? pollExport(exp1.json) : Promise.resolve(null),
        exp2.ok ? pollExport(exp2.json) : Promise.resolve(null),
      ]);
      exportProbe.first_run = poll1 ? { ...poll1, files: undefined } : null;
      exportProbe.second_concurrent_run = poll2 ? { ...poll2, files: undefined } : null;

      // Download part 0 of run 1 (synthetic scratch data only!) and inspect exact stored JSONL keys & enrichment!
      if (poll1 && "files" in poll1 && Array.isArray(poll1.files) && poll1.files.length > 0) {
        const partName = poll1.files[0] as string;
        const dl = await downloadPostHogPart(
          `${exportUrl}${encodeURIComponent(poll1.id)}/download/${encodeURIComponent(partName)}/`,
          apiKey,
        );
        if (dl.status === 200 && dl.bytes.length > 0) {
          const text =
            dl.bytes[0] === 0x1f && dl.bytes[1] === 0x8b
              ? zlib.gunzipSync(dl.bytes).toString("utf8")
              : dl.bytes.toString("utf8");
          const lines = text.split("\n").filter((l) => l.trim().length > 0);
          const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
          const uuidSet = new Set<string>(uuids);
          const ours = parsed.filter((r) => uuidSet.has(String(r.uuid ?? "")));
          const topKeys = new Set<string>();
          const addedDollarPropKeys = new Set<string>();
          for (const rec of ours) {
            for (const k of Object.keys(rec)) topKeys.add(k);
            const propsRaw =
              typeof rec.properties === "string"
                ? (JSON.parse(rec.properties) as Record<string, unknown>)
                : (rec.properties as Record<string, unknown> | undefined);
            if (propsRaw && typeof propsRaw === "object") {
              for (const pk of Object.keys(propsRaw)) {
                if (pk.startsWith("$") || pk === "token") addedDollarPropKeys.add(pk);
              }
            }
          }
          exportProbe.downloaded_part = {
            status: dl.status,
            total_lines: lines.length,
            matched_probe_events: ours.length,
            top_level_keys: [...topKeys].sort(),
            enriched_dollar_property_keys: [...addedDollarPropKeys].sort(),
            sample_timestamps: ours.map((r) => ({
              event: r.event,
              has_timestamp: r.timestamp !== undefined && r.timestamp !== null,
              has_created_at: r.created_at !== undefined && r.created_at !== null,
              has_person_id: r.person_id !== undefined && r.person_id !== null,
              has_elements_chain: r.elements_chain !== undefined,
            })),
          };
        } else {
          exportProbe.downloaded_part = { status: dl.status, bytes: dl.bytes.length };
        }
      }

      scratchRes.file_download_batch_export = exportProbe;
    }
    out.scratch = scratchRes;
  }

  // 2. PostHog seeded: READ-ONLY API scope probe only (keep seeded clean for the real v1 seed job!).
  if (seeded) {
    const apiKey = creds.HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY;
    const exportHost = (seeded.export_host ?? seeded.host).replace(/\/$/, "");
    if (apiKey) {
      const listExp = await posthogJson(
        `${exportHost}/api/projects/${encodeURIComponent(seeded.project_id)}/file_download_batch_exports/?limit=1`,
        apiKey,
        "GET",
        undefined,
        secrets,
      );
      const q1 = await posthogJson(
        `${exportHost}/api/projects/${encodeURIComponent(seeded.project_id)}/query/`,
        apiKey,
        "POST",
        { query: { kind: "HogQLQuery", query: "SELECT count() FROM events" } },
        secrets,
      );
      out.seeded = {
        write_key_present: Boolean(creds.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY),
        list_exports_status: listExp.status,
        list_exports_ok: listExp.ok,
        hogql_status: q1.status,
        hogql_ok: q1.ok,
        existing_event_count: Array.isArray((q1.json as { results?: unknown[][] } | null)?.results)
          ? (q1.json as { results: unknown[][] }).results[0]?.[0]
          : null,
        note: "No probe events written to seeded; reserved exclusively for the v1 seed job.",
      };
    }
  }

  // 3. PostHog sample: STRICT READ-ONLY check + refuse if a sample write key is present (N7).
  if (sample) {
    const apiKey = creds.HAPSU_HARNESS_POSTHOG_SAMPLE_API_KEY;
    const exportHost = (sample.export_host ?? sample.host).replace(/\/$/, "");
    const hasWriteKey = Boolean(creds.HAPSU_HARNESS_POSTHOG_SAMPLE_WRITE_KEY);
    if (hasWriteKey) {
      throw new Error(
        "SAFETY REFUSAL: HAPSU_HARNESS_POSTHOG_SAMPLE_WRITE_KEY must never be set in credentials.env or env",
      );
    }
    if (apiKey) {
      const listExp = await posthogJson(
        `${exportHost}/api/projects/${encodeURIComponent(sample.project_id)}/file_download_batch_exports/?limit=1`,
        apiKey,
        "GET",
        undefined,
        secrets,
      );
      const q1 = await posthogJson(
        `${exportHost}/api/projects/${encodeURIComponent(sample.project_id)}/query/`,
        apiKey,
        "POST",
        { query: { kind: "HogQLQuery", query: "SELECT 1" } },
        secrets,
      );
      out.sample = {
        write_key_absent: !hasWriteKey,
        list_exports_status: listExp.status,
        list_exports_ok: listExp.ok,
        hogql_select1_status: q1.status,
        hogql_select1_ok: q1.ok,
      };
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Mixpanel probes (scratch write + export availability + lag,
//                  seeded read-only export check,
//                  sample read-only export availability + history age + ID-merge shape)
// ---------------------------------------------------------------------------

async function mixpanelExport(options: {
  readonly stateDir: string;
  readonly project: ProjectEntry;
  readonly user: string;
  readonly secret: string;
  readonly fromDate: string;
  readonly toDate: string;
  readonly limit?: number | undefined;
  readonly secrets: readonly string[];
}): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly rateLimited: boolean;
  readonly budgetBlocked: boolean;
  readonly body: string;
}> {
  const budget = consumeProjectBudget({
    stateDir: options.stateDir,
    service: "mixpanel",
    role: options.project.role,
    limitPerHour: MIXPANEL_HOURLY_LIMIT,
    op: `export:${options.fromDate}..${options.toDate}`,
  });
  if (!budget.ok) {
    return { status: 0, ok: false, rateLimited: false, budgetBlocked: true, body: "" };
  }
  const exportHost = (options.project.export_host ?? "https://data.mixpanel.com").replace(
    /\/$/,
    "",
  );
  const params = new URLSearchParams({
    project_id: options.project.project_id,
    from_date: options.fromDate,
    to_date: options.toDate,
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
  });
  const res = await fetch(`${exportHost}/api/2.0/export?${params.toString()}`, {
    method: "GET",
    headers: {
      Authorization: basicAuth(options.user, options.secret),
      Accept: "text/plain",
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    ok: res.ok,
    rateLimited: res.status === 429,
    budgetBlocked: false,
    body: res.ok ? text : sanitizeErrorSnippet(text, options.secrets),
  };
}

async function probeMixpanel(
  stateDir: string,
  projects: readonly ProjectEntry[],
  creds: Readonly<Record<string, string>>,
  secrets: readonly string[],
  runId: string,
) {
  const scratch = findProject(projects, "mixpanel", "scratch");
  const seeded = findProject(projects, "mixpanel", "seeded");
  const sample = findProject(projects, "mixpanel", "sample");
  const out: Record<string, unknown> = {
    projects_configured: {
      scratch: Boolean(scratch),
      seeded: Boolean(seeded),
      sample: Boolean(sample),
    },
  };

  const now = new Date();
  const today = utcDay(now);
  const yesterday = utcDay(addDays(now, -1));

  // 1. Mixpanel scratch: send synthetic probe -> poll Raw Event Export to measure availability & lag
  if (scratch) {
    assertScratchRole(scratch.role);
    const token = creds.HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN;
    const user = creds.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER;
    const secret = creds.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET;
    const ingestHost = scratch.host.replace(/\/$/, "");
    const insertId = `h0-${runId}-1`;
    const eventTimeSec = Math.floor(now.getTime() / 1000);
    const events = [
      {
        event: "h0_probe_track",
        properties: {
          token,
          distinct_id: `h0-mp-user-${runId}`,
          time: eventTimeSec,
          $insert_id: insertId,
          mp_lib: "hapsu-h0-probe",
          hapsu_harness_run_id: runId,
        },
      },
    ];
    const sendRes = await fetch(`${ingestHost}/track?verbose=1`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/plain" },
      body: JSON.stringify(events),
    });
    const sendText = await sendRes.text();
    const scratchRes: Record<string, unknown> = {
      ingest_status: sendRes.status,
      ingest_ok: sendRes.ok,
      ingest_body: sanitizeErrorSnippet(sendText, secrets),
    };

    if (user && secret) {
      const sendAtMs = Date.now();
      let found = false;
      let lagSec: number | null = null;
      let exportStatus: number | null = null;
      let exportError: string | null = null;
      let sampleKeys: string[] = [];
      let polls = 0;

      // Widen start by -1 day to tolerate project timezone differences; to_date must be <= today.
      for (const waitMs of [5_000, 15_000, 30_000, 45_000, 60_000]) {
        await sleep(waitMs);
        polls++;
        const exp = await mixpanelExport({
          stateDir,
          project: scratch,
          user,
          secret,
          fromDate: yesterday,
          toDate: today,
          secrets,
        });
        exportStatus = exp.status;
        if (exp.budgetBlocked || exp.rateLimited) {
          exportError = exp.budgetBlocked
            ? "BLOCKED_RATE_LIMIT (local ledger)"
            : "BLOCKED_RATE_LIMIT (HTTP 429)";
          break;
        }
        if (!exp.ok) {
          exportError = `HTTP ${exp.status}: ${exp.body}`;
          if (exp.status >= 500) continue; // tolerate transient 5xx on one poll
          break;
        }
        const lines = exp.body.split("\n").filter((l) => l.trim().length > 0);
        for (const line of lines) {
          try {
            const ev = JSON.parse(line) as { event?: string; properties?: Record<string, unknown> };
            if (
              ev.properties?.$insert_id === insertId ||
              ev.properties?.hapsu_harness_run_id === runId
            ) {
              found = true;
              lagSec = Math.round((Date.now() - sendAtMs) / 1000);
              sampleKeys = Object.keys(ev.properties ?? {}).sort();
              break;
            }
          } catch {
            // ignore non-JSON line
          }
        }
        if (found) break;
      }

      scratchRes.raw_event_export = {
        allowed_on_free_plan: exportStatus === 200,
        http_status: exportStatus,
        polls,
        event_found: found,
        lag_seconds: lagSec,
        exported_property_keys: sampleKeys,
        error: exportError,
      };
    }
    out.scratch = scratchRes;
  }

  // 2. Mixpanel seeded: READ-ONLY export auth check (keep seeded clean!)
  if (seeded) {
    const user = creds.HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER;
    const secret = creds.HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET;
    if (user && secret) {
      const exp = await mixpanelExport({
        stateDir,
        project: seeded,
        user,
        secret,
        fromDate: today,
        toDate: today,
        limit: 5,
        secrets,
      });
      out.seeded = {
        token_present: Boolean(creds.HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN),
        export_status: exp.status,
        export_ok: exp.ok,
        ...(exp.ok ? {} : { error: exp.body }),
        note: "No probe events written to seeded; verified read-only export auth only.",
      };
    }
  }

  // 3. Mixpanel sample: STRICT READ-ONLY bounded export into <stateDir>/samples/ (deleted per window + in finally + on signal, B1).
  if (sample) {
    const hasToken = Boolean(creds.HAPSU_HARNESS_MIXPANEL_SAMPLE_TOKEN);
    if (hasToken) {
      throw new Error(
        "SAFETY REFUSAL: HAPSU_HARNESS_MIXPANEL_SAMPLE_TOKEN must never be set in credentials.env or env",
      );
    }
    const user = creds.HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_USER;
    const secret = creds.HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_SECRET;
    const samplesDir = path.join(stateDir, "samples");
    fs.mkdirSync(samplesDir, { recursive: true, mode: 0o700 });
    const tempSamplePath = path.join(samplesDir, `h0-mixpanel-sample-${runId}.jsonl`);

    const sampleRes: Record<string, unknown> = {
      ingest_token_absent: !hasToken,
    };

    if (user && secret) {
      try {
        // Probe bounded windows going backwards in time (limit=10 each) to find:
        // (a) whether Raw Event Export works on the sample plan,
        // (b) oldest/newest accessible history window,
        // (c) ID-merge indicators ($device_id, $user_id, $insert_id) & allowlisted mp_lib values ONLY.
        const probeWindows: readonly [string, string][] = [
          [utcDay(addDays(now, -30)), today],
          ["2026-01-01", "2026-12-05"],
          ["2025-01-01", "2025-12-31"],
          ["2024-01-01", "2024-12-31"],
          ["2023-01-01", "2023-12-31"],
          ["2022-01-01", "2022-12-31"],
          ["2021-01-01", "2021-12-31"],
          ["2020-01-01", "2020-12-31"],
          ["2019-01-01", "2019-12-31"],
        ];

        const windowResults: {
          window: string;
          status: number;
          has_events: boolean;
          sample_count: number;
        }[] = [];
        let exportAllowed = false;
        let firstError: string | null = null;
        let sawDeviceId = false;
        let sawUserId = false;
        let sawInsertId = false;
        let sawDistinctId = false;
        const allowlistedLibs = new Set<string>();
        const allowlistedDollarKeys = new Set<string>();
        let oldestTimestampSec: number | null = null;
        let newestTimestampSec: number | null = null;

        for (const [fromDate, toDate] of probeWindows) {
          const exp = await mixpanelExport({
            stateDir,
            project: sample,
            user,
            secret,
            fromDate,
            toDate,
            limit: 20,
            secrets,
          });
          if (exp.budgetBlocked || exp.rateLimited) {
            firstError = exp.budgetBlocked
              ? "BLOCKED_RATE_LIMIT (ledger)"
              : "BLOCKED_RATE_LIMIT (429)";
            break;
          }
          if (!exp.ok) {
            windowResults.push({
              window: `${fromDate}..${toDate}`,
              status: exp.status,
              has_events: false,
              sample_count: 0,
            });
            if (firstError === null) firstError = `HTTP ${exp.status}: ${exp.body}`;
            if (exp.status === 401 || exp.status === 402 || exp.status === 403) break;
            continue;
          }
          exportAllowed = true;
          // Write raw response ONLY into <stateDir>/samples/ while parsing this single window, then delete immediately (B1).
          let lines: string[] = [];
          ACTIVE_SAMPLE_FILES.add(tempSamplePath);
          try {
            fs.writeFileSync(tempSamplePath, exp.body, { encoding: "utf8", mode: 0o600 });
            lines = fs
              .readFileSync(tempSamplePath, "utf8")
              .split("\n")
              .filter((l) => l.trim().length > 0);
          } finally {
            if (fs.existsSync(tempSamplePath)) fs.unlinkSync(tempSamplePath);
            ACTIVE_SAMPLE_FILES.delete(tempSamplePath);
          }
          windowResults.push({
            window: `${fromDate}..${toDate}`,
            status: exp.status,
            has_events: lines.length > 0,
            sample_count: lines.length,
          });

          for (const line of lines) {
            try {
              const ev = JSON.parse(line) as { properties?: Record<string, unknown> };
              const props = ev.properties;
              if (!props || typeof props !== "object") continue;
              if (typeof props.distinct_id === "string") sawDistinctId = true;
              if (typeof props.$device_id === "string") sawDeviceId = true;
              if (typeof props.$user_id === "string") sawUserId = true;
              if (typeof props.$insert_id === "string") sawInsertId = true;
              if (typeof props.mp_lib === "string" && /^[a-z0-9._-]{1,40}$/i.test(props.mp_lib)) {
                allowlistedLibs.add(props.mp_lib);
              }
              for (const k of Object.keys(props)) {
                if (k.startsWith("$") && /^\$[a-z0-9_]{1,40}$/i.test(k)) {
                  allowlistedDollarKeys.add(k);
                }
              }
              if (typeof props.time === "number" && Number.isFinite(props.time)) {
                const sec =
                  props.time > 1e12 ? Math.floor(props.time / 1000) : Math.floor(props.time);
                if (oldestTimestampSec === null || sec < oldestTimestampSec)
                  oldestTimestampSec = sec;
                if (newestTimestampSec === null || sec > newestTimestampSec)
                  newestTimestampSec = sec;
              }
            } catch {
              // skip malformed line
            }
          }
        }

        sampleRes.export_allowed = exportAllowed;
        sampleRes.error = firstError;
        sampleRes.windows_checked = windowResults;
        sampleRes.oldest_sampled_utc_date =
          oldestTimestampSec !== null
            ? new Date(oldestTimestampSec * 1000).toISOString().slice(0, 10)
            : null;
        sampleRes.newest_sampled_utc_date =
          newestTimestampSec !== null
            ? new Date(newestTimestampSec * 1000).toISOString().slice(0, 10)
            : null;
        sampleRes.id_merge_indicators = {
          saw_distinct_id: sawDistinctId,
          saw_device_id: sawDeviceId,
          saw_user_id: sawUserId,
          saw_insert_id: sawInsertId,
          likely_mode:
            sawDeviceId && sawUserId
              ? "simplified_or_original_with_device_user_ids"
              : sawDeviceId
                ? "device_id_present_no_user_id_in_sample"
                : "classic_or_distinct_id_only_in_sample",
        };
        sampleRes.allowlisted_sdk_libs = [...allowlistedLibs].sort();
        sampleRes.allowlisted_dollar_key_count = allowlistedDollarKeys.size;
      } finally {
        if (fs.existsSync(tempSamplePath)) {
          fs.unlinkSync(tempSamplePath);
        }
        sampleRes.raw_sample_file_deleted = !fs.existsSync(tempSamplePath);
      }
    }
    out.sample = sampleRes;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Segment probes (scratch HTTP ingest + settings read; seeded settings read-only)
// ---------------------------------------------------------------------------

async function probeSegment(
  projects: readonly ProjectEntry[],
  creds: Readonly<Record<string, string>>,
  secrets: readonly string[],
  runId: string,
) {
  const scratch = findProject(projects, "segment", "scratch");
  const seeded = findProject(projects, "segment", "seeded");
  const out: Record<string, unknown> = {
    projects_configured: {
      scratch: Boolean(scratch),
      seeded: Boolean(seeded),
    },
  };

  if (scratch) {
    assertScratchRole(scratch.role);
    const writeKey = creds.HAPSU_HARNESS_SEGMENT_SCRATCH_WRITE_KEY;
    const ingestHost = scratch.host.replace(/\/$/, "");
    if (writeKey) {
      const trackRes = await fetch(`${ingestHost}/v1/track`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: basicAuth(writeKey, ""),
        },
        body: JSON.stringify({
          userId: `h0-seg-user-${runId}`,
          event: "H0 Probe Track",
          messageId: `h0-seg-${runId}`,
          timestamp: new Date().toISOString(),
          properties: { hapsu_harness_kind: "probe", run_id: runId },
        }),
      });
      const trackText = await trackRes.text();
      const settingsRes = await fetch(
        `https://cdn-settings.segment.com/v1/projects/${encodeURIComponent(writeKey)}/settings`,
      );
      out.scratch = {
        ingest_status: trackRes.status,
        ingest_ok: trackRes.ok,
        ingest_body: sanitizeErrorSnippet(trackText, secrets),
        cdn_settings_status: settingsRes.status,
        cdn_settings_ok: settingsRes.ok,
      };
    }
  }

  if (seeded) {
    const writeKey = creds.HAPSU_HARNESS_SEGMENT_SEEDED_WRITE_KEY;
    if (writeKey) {
      // Read-only settings check so seeded receives ZERO probe events!
      const settingsRes = await fetch(
        `https://cdn-settings.segment.com/v1/projects/${encodeURIComponent(writeKey)}/settings`,
      );
      out.seeded = {
        write_key_present: true,
        cdn_settings_status: settingsRes.status,
        cdn_settings_ok: settingsRes.ok,
        note: "Verified source write key read-only via CDN settings; 0 probe events written to seeded.",
      };
    }
  }

  return out;
}

// ---------------------------------------------------------------------------

async function main() {
  const { state, credentials } = inspectStateDir();
  if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
    console.error("BLOCKED_ENV: Harness state directory or projects.json is invalid/missing.");
    process.exit(2);
  }
  if (state.credentialsModeError) {
    console.error(`BLOCKED_CREDENTIALS: ${state.credentialsModeError}`);
    process.exit(2);
  }

  registerSampleCleanupHandlers();
  const secrets = [
    ...Object.values(credentials).filter((v) => v.length > 0),
    ...state.projects.projects.map((p) => p.project_id).filter((v) => v.length > 0),
  ];
  const runId = `h0-${Date.now().toString(36)}`;
  console.log(`=== H0 Vendor Probe (run_id=${runId}) ===`);

  const skipSample = process.argv.includes("--skip-sample");
  const filteredProjects = skipSample
    ? state.projects.projects.filter((p) => p.role !== "sample")
    : state.projects.projects;

  // Use Promise.allSettled + finally cleanup so a sibling probe error never leaves a sample file behind (B1).
  let settled: PromiseSettledResult<unknown>[];
  try {
    settled = await Promise.allSettled([
      probePostHog(filteredProjects, credentials, secrets, runId),
      probeMixpanel(state.stateDir, filteredProjects, credentials, secrets, runId),
      probeSegment(filteredProjects, credentials, secrets, runId),
    ]);
  } finally {
    cleanupActiveSampleFiles();
  }

  const unwrap = (r: PromiseSettledResult<unknown>) =>
    r.status === "fulfilled" ? r.value : { error: sanitizeErrorSnippet(String(r.reason), secrets) };
  const [posthog, mixpanel, segment] = settled.map(unwrap);

  const result = {
    run_id: runId,
    ran_at: new Date().toISOString(),
    posthog,
    mixpanel,
    segment,
  };

  const outFlagIdx = process.argv.indexOf("--out-json");
  if (outFlagIdx !== -1 && process.argv[outFlagIdx + 1]) {
    fs.writeFileSync(
      process.argv[outFlagIdx + 1] as string,
      `${JSON.stringify(result, null, 2)}\n`,
      "utf8",
    );
  }
  console.log(JSON.stringify(result, null, 2));
}

await main();
