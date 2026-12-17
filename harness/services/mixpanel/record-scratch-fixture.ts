/**
 * Records the Mixpanel import Check C fixture from `mixpanel/scratch` (issue #233 phase 2).
 *
 *   node --experimental-strip-types harness/services/mixpanel/record-scratch-fixture.ts \
 *     --confirm-live --out-dir <stateDir>/fixture-capture
 *
 * Sends today's (UTC) seed slice of the current generator (`MIXPANEL_IMPORT_GENERATOR_CURRENT`,
 * v2 since 2026-12-12: 5 `/track` events with `ip=0`, 1 `/engage` profile with
 * `$ip: "0"`) to the scratch project with the scratch token, reads the day back through Raw
 * Data Export and the profile through `/api/query/engage` (at most 6 quota requests), and writes
 * the sanitized `<day>.jsonl`, `<day>.engage.json` and `<day>.seed.json` into `--out-dir`, which
 * must be inside the harness state directory. Nothing is written into the repository: a person
 * copies the files after reading them. Every credential, the project ID and every IP-shaped or
 * vendor-session value is replaced or refused; the script fails closed instead of writing a
 * file that still holds one.
 */
import fs from "node:fs";
import path from "node:path";
import { consumeProjectBudget } from "../../cli/ledger.ts";
import { inspectStateDir } from "../../cli/state-dir.ts";
import { bytesToUtf8, type RawRequest } from "../../core/index.ts";
import { mixpanelManifest } from "../../protocols/index.ts";
import {
  createPureMixpanelImportSpec,
  MIXPANEL_DEFAULT_SEED_CURRENT,
  MIXPANEL_IMPORT_GENERATOR_CURRENT,
} from "./import-spec.ts";

const QUERY_HOSTS: Readonly<Record<string, string>> = {
  us: "https://mixpanel.com",
  eu: "https://eu.mixpanel.com",
  in: "https://in.mixpanel.com",
};

/** Location keys Mixpanel may derive from a request address; never committed with real values. */
export const LOCATION_KEYS = [
  "mp_country_code",
  "$region",
  "$city",
  "$country_code",
  "$timezone",
  "$geo_source",
];

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
/**
 * IPv6 in full (8 groups) or compressed (`::`) form, not inside a longer word: `12:00:00` and
 * `std::string` are not addresses, `2001:db8::1`, `fe80::1` and `::ffff:192.0.2.1` are. No global
 * flag, so `test` keeps no state.
 */
const IPV6 =
  /(?<![\w:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?::\d{1,3}(?:\.\d{1,3}){3})?(?![\w:])/i;

export class CaptureRefused extends Error {}

/**
 * Sanitizes one export record or profile: location keys get fixed placeholders (keeping the
 * key and its JSON type), and the capture is refused if any value still holds a secret or an
 * IP address. Returns the location keys it replaced.
 */
export function sanitizeRecord(
  record: Record<string, unknown>,
  propsKey: "properties" | "$properties",
  secrets: readonly string[],
): { record: Record<string, unknown>; replaced: string[] } {
  const props = { ...((record[propsKey] ?? {}) as Record<string, unknown>) };
  const replaced: string[] = [];
  for (const key of LOCATION_KEYS) {
    if (key in props) {
      replaced.push(key);
      props[key] =
        key === "$timezone" ? "Etc/UTC" : key.endsWith("country_code") ? "ZZ" : "Synthetic";
    }
  }
  const out = { ...record, [propsKey]: props };
  const text = JSON.stringify(out);
  for (const secret of secrets) {
    if (secret.length >= 4 && text.includes(secret)) {
      throw new CaptureRefused("a captured record still holds a credential or the project ID");
    }
  }
  for (const value of Object.values(props)) {
    if (typeof value === "string" && (IPV4.test(value) || IPV6.test(value))) {
      throw new CaptureRefused("a captured record holds an IP-shaped value");
    }
  }
  return { record: out, replaced };
}

function basic(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
}

/** The command. Exported for tests; refuses before any request when the state is unsafe. */
export async function runRecorder(argv: readonly string[]): Promise<number> {
  if (!argv.includes("--confirm-live")) {
    console.error("plan only: pass --confirm-live --out-dir <dir inside the state directory>");
    return 2;
  }
  const outIdx = argv.indexOf("--out-dir");
  const outDir = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  const { state, credentials } = inspectStateDir();
  if (!state.exists || !state.projects) {
    console.error("BLOCKED_ENV: harness state directory or projects.json missing");
    return 2;
  }
  if (state.credentialsModeError) {
    console.error("BLOCKED_CREDENTIALS: credentials.env mode wider than 0600");
    return 2;
  }
  if (!outDir || !path.resolve(outDir).startsWith(path.resolve(state.stateDir) + path.sep)) {
    console.error("refused: --out-dir must be inside the harness state directory");
    return 2;
  }
  const project = state.projects.projects.find(
    (p) => p.service === "mixpanel" && p.role === "scratch",
  );
  const token = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN;
  const user = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER;
  const secret = credentials.HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET;
  if (project?.role !== "scratch" || !token || !user || !secret) {
    console.error(
      "BLOCKED_CREDENTIALS: mixpanel scratch project, token or service account missing",
    );
    return 2;
  }
  const secrets = [
    token,
    user,
    secret,
    `${user}:${secret}`,
    Buffer.from(`${user}:${secret}`).toString("base64"),
    project.project_id,
  ];
  const spend = (op: string) => {
    const b = consumeProjectBudget({
      stateDir: state.stateDir,
      service: "mixpanel",
      role: "scratch",
      limitPerHour: 55,
      op: `fixture:${op}`,
    });
    if (!b.ok) throw new CaptureRefused("BLOCKED_RATE_LIMIT: scratch hourly budget exhausted");
  };
  const stop = (where: string, status: number) => {
    if (status === 429) throw new CaptureRefused(`BLOCKED_RATE_LIMIT: ${where} returned 429`);
    if (status === 401 || status === 403) {
      throw new CaptureRefused(`BLOCKED_CREDENTIALS: ${where} returned ${status}`);
    }
  };

  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const spec = createPureMixpanelImportSpec();
  const slice = spec.computeExpectedSlice({
    generatorVersion: MIXPANEL_IMPORT_GENERATOR_CURRENT,
    seed: MIXPANEL_DEFAULT_SEED_CURRENT,
    day,
    now,
  });
  const fakeKey = mixpanelManifest.wire.fakeKeys.python ?? "";
  const host = project.host.replace(/\/$/, "");
  const send = async (req: RawRequest) => {
    const raw = req.body ? bytesToUtf8(req.body) : "";
    const res = await fetch(`${host}${req.path}${req.query ? `?${req.query}` : ""}`, {
      method: req.method,
      headers: req.headers,
      body: fakeKey ? raw.split(fakeKey).join(token) : raw,
      redirect: "manual",
    });
    const text = await res.text();
    stop(req.path, res.status);
    let status: unknown;
    try {
      status = (JSON.parse(text) as { status?: unknown }).status;
    } catch {
      status = undefined;
    }
    if (!res.ok || status !== 1) {
      throw new CaptureRefused(
        `${req.path} refused (HTTP ${res.status}, verbose ${String(status)})`,
      );
    }
  };
  for (const req of [...slice.liveRequests, ...(slice.snapshotRequests ?? [])]) await send(req);
  console.log(
    `sent ${MIXPANEL_IMPORT_GENERATOR_CURRENT} slice for ${day} to mixpanel/scratch at ${now.toISOString()}`,
  );

  const exportHost = (project.export_host ?? "https://data.mixpanel.com").replace(/\/$/, "");
  const wanted = new Set(slice.expectedEventIds);
  let lines: Record<string, unknown>[] = [];
  for (const waitSec of [60, 120, 240]) {
    await new Promise((r) => setTimeout(r, waitSec * 1000));
    spend(`export:${day}`);
    const params = new URLSearchParams({
      project_id: project.project_id,
      from_date: day,
      to_date: day,
      time_in_ms: "true",
    });
    const res = await fetch(`${exportHost}/api/2.0/export?${params}`, {
      headers: { Authorization: basic(user, secret), Accept: "text/plain" },
    });
    const text = await res.text();
    stop("export", res.status);
    if (!res.ok) throw new CaptureRefused(`export returned HTTP ${res.status}`);
    lines = text
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) =>
        wanted.has(String((r.properties as Record<string, unknown> | undefined)?.$insert_id)),
      );
    console.log(`export poll after ${waitSec}s: ${lines.length}/${wanted.size} seed events`);
    if (lines.length >= wanted.size) break;
  }
  if (lines.length < wanted.size) throw new CaptureRefused("seed events not all exported yet");

  const region = exportHost.includes("-eu") ? "eu" : exportHost.includes("-in") ? "in" : "us";
  const expectedProfile = spec.profiles?.computeExpectedProfiles({
    generatorVersion: MIXPANEL_IMPORT_GENERATOR_CURRENT,
    seed: MIXPANEL_DEFAULT_SEED_CURRENT,
    day,
    now,
  });
  const distinctId = expectedProfile?.profiles[0]?.distinctId ?? "";
  let page: Record<string, unknown> = {};
  for (const waitSec of [0, 60, 120]) {
    await new Promise((r) => setTimeout(r, waitSec * 1000));
    spend("engage");
    const res = await fetch(
      `${QUERY_HOSTS[region]}/api/query/engage?project_id=${encodeURIComponent(project.project_id)}`,
      {
        method: "POST",
        headers: {
          Authorization: basic(user, secret),
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ distinct_id: distinctId }).toString(),
      },
    );
    const text = await res.text();
    stop("/engage", res.status);
    if (!res.ok) throw new CaptureRefused(`/engage returned HTTP ${res.status}`);
    page = JSON.parse(text) as Record<string, unknown>;
    const n = Array.isArray(page.results) ? page.results.length : 0;
    console.log(`engage poll after ${waitSec}s: ${n} profile(s)`);
    if (n >= 1) break;
  }
  const results = Array.isArray(page.results) ? (page.results as Record<string, unknown>[]) : [];
  if (results.length < 1) throw new CaptureRefused("seed profile not indexed yet");

  const replaced = new Set<string>();
  const order = new Map(slice.expectedEventIds.map((id, i) => [id, i]));
  const eventLines = lines
    .map((r) => sanitizeRecord(r, "properties", secrets))
    .map((s) => {
      for (const k of s.replaced) replaced.add(`event:${k}`);
      return s.record;
    })
    .sort(
      (a, b) =>
        (order.get(String((a.properties as Record<string, unknown>).$insert_id)) ?? 0) -
        (order.get(String((b.properties as Record<string, unknown>).$insert_id)) ?? 0),
    );
  const profiles = results.map((r) => {
    const s = sanitizeRecord(r, "$properties", secrets);
    for (const k of s.replaced) replaced.add(`profile:${k}`);
    return s.record;
  });
  // The page's session_id is a vendor session handle: replaced, its presence kept.
  const engage = {
    ...page,
    ...(typeof page.session_id === "string"
      ? { session_id: "1700000000-RECORDED-SESSION-REDACTED" }
      : {}),
    results: profiles,
  };
  if (typeof page.session_id === "string") replaced.add("engage:session_id");
  for (const secretValue of secrets) {
    if (JSON.stringify(engage).includes(secretValue))
      throw new CaptureRefused("engage page holds a secret");
  }
  const seedMeta = {
    origin: "recorded",
    note: "",
    redactedFields: [...replaced].sort(),
    service: "mixpanel",
    generatorVersion: MIXPANEL_IMPORT_GENERATOR_CURRENT,
    seed: MIXPANEL_DEFAULT_SEED_CURRENT,
    day,
    now: now.toISOString(),
    projectId: "proj_mixpanel_py",
  };
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(outDir, `${day}.jsonl`),
    `${eventLines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(outDir, `${day}.engage.json`),
    `${JSON.stringify(engage, null, 2)}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(outDir, `${day}.seed.json`),
    `${JSON.stringify(seedMeta, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(
    `wrote ${eventLines.length} export lines and ${profiles.length} profile(s) for ${day}; replaced: ${[...replaced].sort().join(", ") || "none"}`,
  );
  return 0;
}

if (import.meta.main) {
  runRecorder(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(
        err instanceof CaptureRefused
          ? err.message
          : `error: ${err instanceof Error ? err.name : "unknown"}`,
      );
      process.exit(2);
    },
  );
}
