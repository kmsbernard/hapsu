import fs from "node:fs";
import path from "node:path";
import { TABLES } from "@hapsu/schema";
import {
  fixtureToRawRequest,
  isFormat2FixtureFile,
  type LoadedFixture,
  loadFixtureFile,
  type MultiRequestRowsFile,
  matchLegacySidecar,
  type ProtocolHarness,
  protocolFromFixturePath,
  type RowsFile,
} from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_SERVICES, SAMPLE_INVENTORY_REFRESHERS } from "../services/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function walkJsonFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkJsonFiles(full));
    else if (entry.name.endsWith(".json")) results.push(full);
  }
  return results.sort();
}

interface PathStat {
  types: Set<string>;
  count: number;
  examples: string[];
}

function collectJsonKeyPaths(
  value: unknown,
  prefix: string,
  out: Map<string, PathStat>,
  redactValues: ReadonlySet<string>,
  depth = 0,
): void {
  if (depth > 12) return;
  if (value === null) {
    addStat(out, prefix || "$", "null", "null");
    return;
  }
  if (Array.isArray(value)) {
    addStat(out, prefix || "$", "array", `[len=${value.length}]`);
    // Inspect EVERY element of batched arrays so no event type's key paths are dropped (B3).
    for (const item of value) {
      collectJsonKeyPaths(item, `${prefix}[]`, out, redactValues, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      collectJsonKeyPaths(v, next, out, redactValues, depth + 1);
    }
    return;
  }
  const str = String(value);
  const safeExample = redactValues.has(str) ? "<redacted-key>" : str.slice(0, 40);
  addStat(out, prefix || "$", typeof value, safeExample);
}

function addStat(out: Map<string, PathStat>, keyPath: string, type: string, example: string): void {
  let stat = out.get(keyPath);
  if (!stat) {
    stat = { types: new Set(), count: 0, examples: [] };
    out.set(keyPath, stat);
  }
  stat.types.add(type);
  stat.count++;
  if (stat.examples.length < 2 && !stat.examples.includes(example)) {
    stat.examples.push(example);
  }
}

export interface ProtocolInventory {
  readonly protocol: string;
  readonly senders: readonly {
    readonly senderId: string;
    readonly ingestFixtures: number;
    readonly rowCount: number;
    readonly wireKeyPaths: readonly {
      readonly path: string;
      readonly types: readonly string[];
      readonly count: number;
      readonly examples: readonly string[];
    }[];
    readonly columnFillRates: readonly {
      readonly column: string;
      readonly nonNull: number;
      readonly total: number;
      readonly fillRatePct: number;
    }[];
  }[];
}

function readGoldenRowsForFixture(fixtureId: string): RowsFile | undefined {
  const hashIdx = fixtureId.indexOf("#");
  if (hashIdx !== -1) {
    const base = fixtureId.slice(0, hashIdx);
    const seq = fixtureId.slice(hashIdx + 1);
    const filePath = path.join(REPO_ROOT, `${base}.rows.json`);
    if (!fs.existsSync(filePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as MultiRequestRowsFile;
    return parsed.requests?.[seq];
  }
  const filePath = path.join(REPO_ROOT, `${fixtureId}.rows.json`);
  if (!fs.existsSync(filePath)) return undefined;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as RowsFile;
}

/** Builds the wire key-path + normalized column fill-rate inventory for one protocol (§4.1). */
export async function buildProtocolInventory(
  manifest: ProtocolHarness,
): Promise<ProtocolInventory> {
  const candidateFiles = [
    ...walkJsonFiles(path.join(REPO_ROOT, "fixtures")),
    ...walkJsonFiles(path.join(REPO_ROOT, "apps/ingest/test/fixtures/recorded-web")),
  ];

  const loadedFixtures: LoadedFixture[] = [];
  for (const absPath of candidateFiles) {
    const rel = path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
    if (
      rel.endsWith(".rows.json") ||
      rel.endsWith(".calls.json") ||
      rel.endsWith("legacy-sidecars.json") ||
      rel.includes("/export/") ||
      rel === "fixtures/rows-changelog.json"
    ) {
      continue;
    }
    const raw = JSON.parse(fs.readFileSync(absPath, "utf8")) as unknown;
    if (isFormat2FixtureFile(raw)) {
      const proto = raw.protocol ?? protocolFromFixturePath(rel);
      if (proto !== manifest.protocol) continue;
      loadedFixtures.push(...(await loadFixtureFile(rel, raw, manifest)));
    } else {
      const sidecar = matchLegacySidecar(rel, manifest.legacySidecars ?? []);
      if (!sidecar) continue;
      loadedFixtures.push(...(await loadFixtureFile(rel, raw, manifest, sidecar)));
    }
  }

  const eventColumns = TABLES.events.fields.map((c) => c.name);
  const bySender = new Map<
    string,
    {
      ingestFixtures: number;
      keyPaths: Map<string, PathStat>;
      rows: Record<string, unknown>[];
    }
  >();

  for (const sender of manifest.senders) {
    bySender.set(sender.id, { ingestFixtures: 0, keyPaths: new Map(), rows: [] });
  }

  for (const fixture of loadedFixtures) {
    const rawReq = fixtureToRawRequest(fixture);
    if (manifest.wire.classify(rawReq).kind !== "ingest") continue;
    const bucket = bySender.get(fixture.sender.id) ?? {
      ingestFixtures: 0,
      keyPaths: new Map<string, PathStat>(),
      rows: [],
    };
    bySender.set(fixture.sender.id, bucket);
    bucket.ingestFixtures++;

    const decoded = await manifest.wire.decode(rawReq);
    const redactSet = new Set([
      ...Object.values(manifest.wire.fakeKeys),
      ...manifest.wire.findKeys(decoded, rawReq),
    ]);
    if (decoded.json !== null) {
      collectJsonKeyPaths(decoded.json, "", bucket.keyPaths, redactSet);
    }

    const golden = readGoldenRowsForFixture(fixture.id);
    if (golden) {
      for (const row of golden.events) {
        bucket.rows.push(row as unknown as Record<string, unknown>);
      }
    }
  }

  const senders = [...bySender.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([senderId, b]) => {
      const wireKeyPaths = [...b.keyPaths.entries()]
        .sort(([a], [bPath]) => a.localeCompare(bPath))
        .map(([keyPath, stat]) => ({
          path: keyPath,
          types: [...stat.types].sort(),
          count: stat.count,
          examples: stat.examples,
        }));

      const total = b.rows.length;
      const columnFillRates = eventColumns.map((column) => {
        let nonNull = 0;
        for (const r of b.rows) {
          if (r[column] !== null && r[column] !== undefined) nonNull++;
        }
        return {
          column,
          nonNull,
          total,
          fillRatePct: total > 0 ? Math.round((nonNull / total) * 1000) / 10 : 0,
        };
      });

      return {
        senderId,
        ingestFixtures: b.ingestFixtures,
        rowCount: total,
        wireKeyPaths,
        columnFillRates,
      };
    });

  return { protocol: manifest.protocol, senders };
}

interface SampleInventoryFile {
  readonly schemaVersion: number;
  readonly service: string;
  readonly role: string;
  readonly collectedOn: string;
  readonly window: { readonly fromDate: string; readonly toDate: string; readonly limit: number };
  readonly observedMonths?: { readonly oldest: string | null; readonly newest: string | null };
  readonly hasEvents: boolean;
  readonly sdkGroups: readonly {
    readonly mp_lib: string;
    readonly lib_version: string;
    readonly sharePct: number;
    readonly eventNames: readonly { readonly name: string; readonly sharePct: number }[];
    readonly properties: readonly {
      readonly path: string;
      readonly types: readonly string[];
      readonly fillRatePct: number;
    }[];
  }[];
}

function readCommittedSampleInventory(service: string): SampleInventoryFile | null {
  const filePath = path.join(REPO_ROOT, "harness/services", service, "sample-inventory.json");
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as SampleInventoryFile;
}

export async function runInventory(args: readonly string[]): Promise<number> {
  const jsonMode = args.includes("--json");
  const refreshSample = args.includes("--refresh-sample");
  const keepRaw = args.includes("--keep-raw");
  let fromDate: string | undefined;
  let toDate: string | undefined;
  let limit: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--json" || arg === "--refresh-sample" || arg === "--keep-raw") continue;
    if (arg === "--from" && args[i + 1]) {
      fromDate = args[++i];
    } else if (arg === "--to" && args[i + 1]) {
      toDate = args[++i];
    } else if (arg === "--limit" && args[i + 1]) {
      limit = Number(args[++i]);
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  const target = positional[0];
  const knownNames = [
    ...new Set([
      ...BUILTIN_PROTOCOLS.map((p) => p.protocol),
      ...BUILTIN_SERVICES.map((s) => s.service),
    ]),
  ].sort();

  if (!target) {
    console.error(
      `Usage: pnpm harness inventory <protocol|service> [--json] [--refresh-sample --from YYYY-MM-DD --to YYYY-MM-DD --limit N]\nAvailable: ${knownNames.join(", ")}`,
    );
    return 1;
  }

  if (refreshSample) {
    const refresher = SAMPLE_INVENTORY_REFRESHERS[target];
    if (!refresher) {
      console.error(`No sample inventory refresher registered for "${target}".`);
      return 2;
    }
    const res = await refresher({ fromDate, toDate, limit, keepRaw });
    console.log(JSON.stringify(res, null, 2));
    return res.verdict === "PASS" ? 0 : 2;
  }

  const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === target);
  const sampleInventory = readCommittedSampleInventory(target);
  if (!manifest && !sampleInventory) {
    console.error(`Unknown protocol/service "${target}". Available: ${knownNames.join(", ")}`);
    return 1;
  }

  const inv = manifest ? await buildProtocolInventory(manifest) : null;
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ...(inv ?? { protocol: target, senders: [] }),
          ...(sampleInventory ? { sampleInventory } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (inv) {
    console.log(`=== Corpus Inventory: ${inv.protocol} ===\n`);
    for (const s of inv.senders) {
      console.log(
        `## Sender: ${s.senderId} (${s.ingestFixtures} ingest fixtures, ${s.rowCount} golden rows)`,
      );
      console.log(`   Wire JSON key paths: ${s.wireKeyPaths.length}`);
      for (const kp of s.wireKeyPaths.slice(0, 20)) {
        console.log(
          `     ${kp.path} (${kp.types.join("|")}, n=${kp.count}) e.g. ${kp.examples.join(", ")}`,
        );
      }
      if (s.wireKeyPaths.length > 20) {
        console.log(`     ... (${s.wireKeyPaths.length - 20} more; pass --json for full list)`);
      }
      if (s.rowCount > 0) {
        const alwaysNull = s.columnFillRates.filter((c) => c.nonNull === 0).map((c) => c.column);
        const populated = s.columnFillRates.filter((c) => c.nonNull > 0);
        console.log("   Normalized column fill rates:");
        for (const c of populated) {
          console.log(
            `     ${c.column.padEnd(24)} ${c.fillRatePct.toFixed(1).padStart(5)}% (${c.nonNull}/${c.total})`,
          );
        }
        if (alwaysNull.length > 0) {
          console.log(`   Always NULL (${alwaysNull.length}): ${alwaysNull.join(", ")}`);
        }
      }
      console.log("");
    }
  }

  if (sampleInventory) {
    console.log(
      `=== Sample Shape Inventory (§9.6, allowlisted): ${sampleInventory.service} (collected ${sampleInventory.collectedOn}, window ${sampleInventory.window.fromDate}..${sampleInventory.window.toDate}, limit=${sampleInventory.window.limit}) ===\n`,
    );
    if (sampleInventory.observedMonths) {
      console.log(
        `Observed months: ${sampleInventory.observedMonths.oldest ?? "none"} .. ${sampleInventory.observedMonths.newest ?? "none"}\n`,
      );
    }
    for (const g of sampleInventory.sdkGroups) {
      console.log(`## SDK: ${g.mp_lib} @ ${g.lib_version} (${g.sharePct.toFixed(1)}% share)`);
      console.log(
        `   Events: ${g.eventNames.map((e) => `${e.name} (${e.sharePct.toFixed(1)}%)`).join(", ")}`,
      );
      console.log(`   Allowlisted properties (${g.properties.length}):`);
      for (const p of g.properties) {
        console.log(
          `     ${p.path.padEnd(32)} ${p.fillRatePct.toFixed(1).padStart(5)}%  [${p.types.join("|")}]`,
        );
      }
      console.log("");
    }
  }
  return 0;
}
