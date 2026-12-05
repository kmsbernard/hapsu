/**
 * H11 — Mixpanel read-only `sample` allowlist shape inventory (§9.6).
 *
 * Strict safety guarantees:
 *   1. Read-only: NEVER writes to `sample`. Refuses to run if a sample ingest token
 *      (`HAPSU_HARNESS_MIXPANEL_SAMPLE_TOKEN`) is present in env or `credentials.env`.
 *   2. Raw export lines live ONLY in `<stateDir>/samples/` (outside the repo, mode 0600)
 *      and are deleted in `finally` plus `exit`/`SIGINT`/`SIGTERM` handlers immediately
 *      after the allowlisted inventory is built (unless `--keep-raw` is explicitly passed).
 *   3. Strict allowlist-only output (§9.6):
 *      - Only SDK-defined event names (`$<ident>`) are kept by name; all others -> `<custom>`.
 *      - Only allowlisted SDK/standard property keys (`$<ident>`, `mp_lib`, `utm_*`, click IDs,
 *        `time`, `distinct_id`, `mp_country_code`, `mp_processing_time_ms`) are kept by name.
 *      - Every other property key at ANY depth collapses into `<custom>` and is NEVER descended into.
 *      - Inside an allowlisted object property, only nested `$<ident>` keys are kept; all other
 *        nested keys collapse into `<custom>` without descent.
 *      - Values are NEVER recorded, except `mp_lib` and `$lib_version` when matching strict
 *        patterns; non-matching values become `<other>`.
 *      - Fill rates and shares are percentages ONLY (zero raw counts in the committed output).
 */
import fs from "node:fs";
import path from "node:path";
import { consumeProjectBudget, peekProjectBudget } from "../../cli/ledger.ts";
import { inspectStateDir } from "../../cli/state-dir.ts";

const MIXPANEL_HOURLY_LIMIT = 55;
const MAX_SAMPLE_LIMIT = 5_000;
const MAX_SAMPLE_WINDOW_DAYS = 366;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_DOLLAR_KEY_RE = /^\$[a-z][a-z0-9_]{1,40}$/;
// Closed allowlist of official Mixpanel SDK library identifiers (§9.6, B1).
// Custom/project-specific `mp_lib` values collapse to `<other>`.
const ALLOWLISTED_MP_LIBS = new Set([
  "web",
  "python",
  "react-native",
  "swift",
  "iphone",
  "android",
  "java",
  "node",
  "ruby",
  "php",
  "go",
  "flutter",
  "unity",
  "csharp",
  "elixir",
  "segment",
]);
// Strict numeric semver only (no pre-release or build-metadata text suffixes, B1).
const SAFE_LIB_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;

const ALLOWLISTED_NON_DOLLAR_KEYS = new Set([
  "mp_lib",
  "mp_country_code",
  "mp_processing_time_ms",
  "time",
  "distinct_id",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "utm_id",
  "gclid",
  "fbclid",
  "ttclid",
  "msclkid",
  "dclid",
  "wbraid",
  "gbraid",
  "twclid",
  "li_fat_id",
  "yclid",
  "mc_cid",
  "sccid",
]);

export interface SamplePropertyShape {
  readonly path: string;
  readonly types: readonly string[];
  readonly fillRatePct: number;
}

export interface SampleEventNameShare {
  readonly name: string;
  readonly sharePct: number;
}

export interface SampleSdkGroupInventory {
  readonly mp_lib: string;
  readonly lib_version: string;
  readonly sharePct: number;
  readonly eventNames: readonly SampleEventNameShare[];
  readonly properties: readonly SamplePropertyShape[];
}

export interface SampleShapeInventory {
  readonly schemaVersion: 1;
  readonly service: "mixpanel";
  readonly role: "sample";
  readonly collectedOn: string;
  readonly window: {
    readonly fromDate: string;
    readonly toDate: string;
    readonly limit: number;
  };
  readonly observedMonths: {
    readonly oldest: string | null;
    readonly newest: string | null;
  };
  readonly hasEvents: boolean;
  readonly sdkGroups: readonly SampleSdkGroupInventory[];
}

export interface RefreshSampleResult {
  readonly verdict: "PASS" | "BLOCKED_ENV" | "BLOCKED_CREDENTIALS" | "BLOCKED_RATE_LIMIT";
  readonly detail: string;
  readonly outPath?: string | undefined;
  readonly inventory?: SampleShapeInventory | undefined;
}

function basicAuth(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

function jsValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isAllowlistedTopKey(key: string): boolean {
  return SAFE_DOLLAR_KEY_RE.test(key) || ALLOWLISTED_NON_DOLLAR_KEYS.has(key);
}

function isAllowlistedNestedKey(key: string): boolean {
  return SAFE_DOLLAR_KEY_RE.test(key);
}

function sanitizeEventName(name: unknown): string {
  if (typeof name === "string" && SAFE_DOLLAR_KEY_RE.test(name)) {
    return name;
  }
  return "<custom>";
}

function sanitizeMpLib(val: unknown): string {
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (ALLOWLISTED_MP_LIBS.has(normalized)) return normalized;
    if (normalized === "") return "<absent>";
    return "<other>";
  }
  if (val === undefined || val === null) return "<absent>";
  return "<other>";
}

function sanitizeLibVersion(val: unknown): string {
  if (typeof val === "string" && SAFE_LIB_VERSION_RE.test(val)) return val;
  if (val === undefined || val === null || val === "") return "<absent>";
  return "<other>";
}

function extractMonth(timeVal: unknown): string | null {
  let ms: number | null = null;
  if (typeof timeVal === "number" && Number.isFinite(timeVal)) {
    ms = Math.abs(timeVal) < 1e11 ? timeVal * 1000 : timeVal;
  } else if (typeof timeVal === "string") {
    const parsed = Date.parse(timeVal);
    if (!Number.isNaN(parsed)) ms = parsed;
  }
  if (ms === null) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 7);
}

/**
 * Pure allowlist shape-inventory builder (§9.6).
 * Processes JSONL lines from a Mixpanel raw export and produces ONLY allowlisted keys,
 * value types, and percentages — never custom keys, never values, never raw counts.
 */
export function buildAllowlistedMixpanelSampleInventory(
  lines: Iterable<string>,
  meta: {
    readonly collectedOn: string;
    readonly fromDate: string;
    readonly toDate: string;
    readonly limit: number;
  },
): SampleShapeInventory {
  interface GroupAcc {
    mp_lib: string;
    lib_version: string;
    events: number;
    eventNames: Map<string, number>;
    props: Map<string, { presentInEvents: number; types: Set<string> }>;
  }

  let totalEvents = 0;
  let oldestMonth: string | null = null;
  let newestMonth: string | null = null;
  const groups = new Map<string, GroupAcc>();

  const recordProp = (
    seenThisEvent: Set<string>,
    group: GroupAcc,
    keyPath: string,
    valType: string,
  ) => {
    let entry = group.props.get(keyPath);
    if (!entry) {
      entry = { presentInEvents: 0, types: new Set() };
      group.props.set(keyPath, entry);
    }
    entry.types.add(valType);
    if (!seenThisEvent.has(keyPath)) {
      seenThisEvent.add(keyPath);
      entry.presentInEvents++;
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const rec = parsed as { event?: unknown; properties?: unknown };
    const propsObj =
      typeof rec.properties === "object" &&
      rec.properties !== null &&
      !Array.isArray(rec.properties)
        ? (rec.properties as Record<string, unknown>)
        : {};

    totalEvents++;
    const month = extractMonth(propsObj.time);
    if (month) {
      if (!oldestMonth || month < oldestMonth) oldestMonth = month;
      if (!newestMonth || month > newestMonth) newestMonth = month;
    }

    const mpLib = sanitizeMpLib(propsObj.mp_lib);
    const libVer = sanitizeLibVersion(propsObj.$lib_version);
    const groupKey = `${mpLib}\0${libVer}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        mp_lib: mpLib,
        lib_version: libVer,
        events: 0,
        eventNames: new Map(),
        props: new Map(),
      };
      groups.set(groupKey, group);
    }
    group.events++;

    const evName = sanitizeEventName(rec.event);
    group.eventNames.set(evName, (group.eventNames.get(evName) ?? 0) + 1);

    const seenThisEvent = new Set<string>();
    for (const [key, val] of Object.entries(propsObj)) {
      if (!isAllowlistedTopKey(key)) {
        // Collapse ALL non-allowlisted keys into `<custom>` and NEVER descend (§9.6).
        recordProp(seenThisEvent, group, "<custom>", jsValueType(val));
        continue;
      }
      const vType = jsValueType(val);
      recordProp(seenThisEvent, group, key, vType);

      // Inside an allowlisted object (e.g. `$mp_metadata`), allow ONLY nested `$<ident>` keys;
      // collapse any other nested key into `${key}.<custom>` and NEVER descend into it.
      if (vType === "object" && val !== null) {
        for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
          if (!isAllowlistedNestedKey(subKey)) {
            recordProp(seenThisEvent, group, `${key}.<custom>`, jsValueType(subVal));
          } else {
            recordProp(seenThisEvent, group, `${key}.${subKey}`, jsValueType(subVal));
          }
        }
      }
    }
  }

  const sdkGroups: SampleSdkGroupInventory[] = [...groups.values()]
    .sort((a, b) => b.events - a.events || a.mp_lib.localeCompare(b.mp_lib))
    .map((g) => ({
      mp_lib: g.mp_lib,
      lib_version: g.lib_version,
      sharePct: roundPct(g.events, totalEvents),
      eventNames: [...g.eventNames.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name, cnt]) => ({ name, sharePct: roundPct(cnt, g.events) })),
      properties: [...g.props.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([keyPath, stat]) => ({
          path: keyPath,
          types: [...stat.types].sort(),
          fillRatePct: roundPct(stat.presentInEvents, g.events),
        })),
    }));

  return {
    schemaVersion: 1,
    service: "mixpanel",
    role: "sample",
    collectedOn: meta.collectedOn,
    window: {
      fromDate: meta.fromDate,
      toDate: meta.toDate,
      limit: meta.limit,
    },
    observedMonths: {
      oldest: oldestMonth,
      newest: newestMonth,
    },
    hasEvents: totalEvents > 0,
    sdkGroups,
  };
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Fetches one bounded export from `mixpanel/sample` into `<stateDir>/samples/`,
 * computes the strict allowlisted shape inventory (§9.6), writes ONLY the inventory JSON,
 * and ALWAYS deletes the raw export file in `finally` + signal handlers.
 */
export async function refreshMixpanelSampleInventory(options?: {
  readonly fromDate?: string | undefined;
  readonly toDate?: string | undefined;
  readonly limit?: number | undefined;
  readonly outPath?: string | undefined;
  readonly keepRaw?: boolean | undefined;
  readonly now?: Date | undefined;
}): Promise<RefreshSampleResult> {
  const now = options?.now ?? new Date();
  const { state, credentials } = inspectStateDir();
  if (!state.exists || state.projectsErrors.length > 0 || !state.projects) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `State directory or projects.json missing/invalid (${state.projectsPath})`,
    };
  }
  if (state.credentialsModeError) {
    return {
      verdict: "BLOCKED_CREDENTIALS",
      detail: state.credentialsModeError,
    };
  }

  // §9.6 safety refusal: a write token for `sample` must NEVER be present.
  if (credentials.HAPSU_HARNESS_MIXPANEL_SAMPLE_TOKEN) {
    return {
      verdict: "BLOCKED_CREDENTIALS",
      detail:
        "SAFETY REFUSAL: HAPSU_HARNESS_MIXPANEL_SAMPLE_TOKEN is set; a sample project must never have a write credential available (§9.6)",
    };
  }

  const sample = state.projects.projects.find(
    (p) => p.service === "mixpanel" && p.role === "sample",
  );
  if (!sample) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `No mixpanel project with role "sample" in ${state.projectsPath}`,
    };
  }

  const user = credentials.HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_USER;
  const secret = credentials.HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_SECRET;
  if (!user || !secret) {
    return {
      verdict: "BLOCKED_CREDENTIALS",
      detail:
        "Missing HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_USER or HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_SECRET",
    };
  }

  const today = utcDay(now);
  const toDate = options?.toDate ?? today;
  const fromDate = options?.fromDate ?? utcDay(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000));
  const limit = options?.limit ?? 1000;

  // B2: Validate window & row bound strictly BEFORE consuming ledger budget or calling fetch.
  if (!ISO_DAY_RE.test(fromDate) || Number.isNaN(Date.parse(`${fromDate}T00:00:00.000Z`))) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `Invalid --from date "${String(fromDate)}" (expected YYYY-MM-DD)`,
    };
  }
  if (!ISO_DAY_RE.test(toDate) || Number.isNaN(Date.parse(`${toDate}T00:00:00.000Z`))) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `Invalid --to date "${String(toDate)}" (expected YYYY-MM-DD)`,
    };
  }
  if (fromDate > toDate) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `Invalid date window: --from (${fromDate}) is after --to (${toDate})`,
    };
  }
  if (toDate > today) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `Invalid --to date "${toDate}": cannot exceed today (${today} UTC)`,
    };
  }
  const spanDays =
    (Date.parse(`${toDate}T00:00:00.000Z`) - Date.parse(`${fromDate}T00:00:00.000Z`)) / 86_400_000;
  if (spanDays > MAX_SAMPLE_WINDOW_DAYS) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `Window ${fromDate}..${toDate} (${Math.round(spanDays)} days) exceeds max ${MAX_SAMPLE_WINDOW_DAYS} days`,
    };
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SAMPLE_LIMIT) {
    return {
      verdict: "BLOCKED_ENV",
      detail: `Invalid --limit "${String(limit)}" (expected integer in 1..${MAX_SAMPLE_LIMIT})`,
    };
  }

  const budgetPeek = peekProjectBudget({
    stateDir: state.stateDir,
    service: "mixpanel",
    role: "sample",
    limitPerHour: MIXPANEL_HOURLY_LIMIT,
    needed: 1,
    now,
  });
  if (!budgetPeek.ok) {
    return {
      verdict: "BLOCKED_RATE_LIMIT",
      detail: `Mixpanel sample export budget exhausted (${budgetPeek.remaining}/${budgetPeek.limitPerHour})`,
    };
  }

  const exportHost = (sample.export_host ?? "https://data.mixpanel.com").replace(/\/$/, "");

  const samplesDir = path.join(state.stateDir, "samples");
  fs.mkdirSync(samplesDir, { recursive: true, mode: 0o700 });
  const rawFile = path.join(samplesDir, `mixpanel-sample-${process.pid}-${Date.now()}.jsonl`);

  const cleanupRaw = () => {
    if (options?.keepRaw) return;
    try {
      if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
    } catch {
      // best-effort cleanup
    }
  };
  const onSignal = () => {
    cleanupRaw();
    process.exit(130);
  };
  process.once("exit", cleanupRaw);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const budget = consumeProjectBudget({
      stateDir: state.stateDir,
      service: "mixpanel",
      role: "sample",
      limitPerHour: MIXPANEL_HOURLY_LIMIT,
      op: `h11-sample-inventory:${fromDate}..${toDate}:limit=${limit}`,
      now,
    });
    if (!budget.ok) {
      return {
        verdict: "BLOCKED_RATE_LIMIT",
        detail: "Mixpanel sample export budget exhausted",
      };
    }

    const params = new URLSearchParams({
      project_id: sample.project_id,
      from_date: fromDate,
      to_date: toDate,
      limit: String(limit),
    });
    let res: Response;
    try {
      res = await fetch(`${exportHost}/api/2.0/export?${params.toString()}`, {
        method: "GET",
        headers: { Authorization: basicAuth(user, secret), Accept: "text/plain" },
      });
    } catch (err) {
      return {
        verdict: "BLOCKED_ENV",
        detail: `Mixpanel sample export network error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        verdict: "BLOCKED_CREDENTIALS",
        detail: `Mixpanel sample export rejected credentials with HTTP ${res.status}`,
      };
    }
    if (res.status === 429) {
      return {
        verdict: "BLOCKED_RATE_LIMIT",
        detail: "Mixpanel sample export returned HTTP 429",
      };
    }
    if (!res.ok) {
      return {
        verdict: "BLOCKED_ENV",
        detail: `Mixpanel sample export failed with HTTP ${res.status}`,
      };
    }

    const rawText = await res.text();
    // Enforce row bound client-side as well as server-side (B2).
    const boundedLines = rawText
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .slice(0, limit);
    fs.writeFileSync(rawFile, `${boundedLines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });

    const lines = fs.readFileSync(rawFile, "utf8").split("\n");
    const inventory = buildAllowlistedMixpanelSampleInventory(lines, {
      collectedOn: utcDay(now),
      fromDate,
      toDate,
      limit,
    });

    const outPath = options?.outPath ?? path.resolve(import.meta.dirname, "sample-inventory.json");
    fs.writeFileSync(outPath, `${JSON.stringify(inventory, null, 2)}\n`, "utf8");

    return {
      verdict: "PASS",
      detail: `Built allowlisted Mixpanel sample inventory (${inventory.sdkGroups.length} SDK group(s); raw export deleted)`,
      outPath,
      inventory,
    };
  } finally {
    cleanupRaw();
    process.removeListener("exit", cleanupRaw);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
