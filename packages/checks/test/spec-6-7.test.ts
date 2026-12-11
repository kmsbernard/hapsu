// spec: 6.7.requirements

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { privacyDefaultProblems, r2TokenBindings } from "../src/safety.ts";
import { tagsInSource } from "../src/spec-trace.ts";
import { repoRoot, splitTableRow } from "./repo.ts";

interface Poc5CostTier {
  readonly monthly_events: number;
  readonly workers_paid_base_usd: number;
  readonly workers_extra_requests_usd: number;
  readonly pipelines_sink_low_usd: number;
  readonly pipelines_sink_high_usd: number;
  readonly r2_storage_usd: number;
  readonly basin_catalog_ops_usd: number;
  readonly basin_sql_usd: number;
  readonly cleanup_ttl_usd: number;
  readonly total_low_usd: number;
  readonly total_high_usd: number;
}

interface Poc5Report {
  readonly verdict: string;
  readonly criteria: {
    readonly empirical_cost_and_reconciliation: {
      readonly status: string;
      readonly details: {
        readonly cost_model: {
          readonly tiers: readonly Poc5CostTier[];
        };
      };
    };
    readonly leaked_key_attack: {
      readonly status: string;
      readonly details: {
        readonly flood: {
          readonly accepted_output_bytes: number;
          readonly overshoot_bytes: number;
          readonly quota_exceeded_429: number;
          readonly max_observed_retry_after_s: number;
        };
        readonly unaffected_second_key: {
          readonly requests: number;
          readonly ok_200: number;
        };
      };
    };
  };
}

interface Day0Report {
  readonly verdict: { readonly code: string };
  readonly bootstrap: { readonly latency_sec: number };
  readonly results: readonly {
    readonly id: number;
    readonly status: string;
    readonly details: Readonly<Record<string, unknown>>;
  }[];
}

interface Poc1Report {
  readonly verdict: { readonly code: string };
  readonly dataset: {
    readonly events_rows: number;
    readonly loaded_layout: {
      readonly events_x6: { readonly rows: number };
    };
  };
  readonly criteria: readonly {
    readonly id: string;
    readonly measured: Readonly<Record<string, unknown>>;
  }[];
}

interface Poc2Report {
  readonly freshness: {
    readonly events: {
      readonly probes: number;
      readonly seen: number;
      readonly upper: { readonly p95: number };
    };
  };
}

interface Poc3Report {
  readonly followup_status: {
    readonly a_expiry_and_recheck: string;
    readonly b_pipelines_rewrite: string;
  };
  readonly criteria: readonly {
    readonly id: string;
    readonly verdict?: string;
    readonly measured?: Readonly<Record<string, unknown>>;
  }[];
}

/**
 * Complete 9/9 row-to-behavioral-test traceability map for `docs/spec/6.7-non-functional.md`.
 * Every row in the spec table must appear here and link to real behavioral tests (traced with
 * `// spec: 6.7.requirements` or `# spec: 6.7.requirements`) plus frozen PoC / manifest checks.
 */
const ROW_COVERAGE: Readonly<Record<string, readonly string[]>> = {
  "Language & License": [
    "apps/jobs/test/ttl-workflow.test.ts",
    "apps/jobs/test/gdpr-workflow.test.ts",
    "apps/jobs/test/import-workflow.test.ts",
    "apps/jobs/container/tests/test_ttl.py",
    "apps/jobs/container/tests/test_gdpr.py",
  ],
  Audience: ["packages/cli/test/cf.test.ts"],
  "Minimum Spec & Cost": ["packages/checks/test/spec-6-7.test.ts"],
  "Target Scale & Growth Path": [
    "apps/mcp/test/sql/poc1-guard.test.ts",
    "apps/mcp/test/tools/golden.test.ts",
  ],
  "Ingest Latency & Duplicates": [
    "apps/jobs/container/tests/test_ttl.py",
    "apps/jobs/container/tests/test_gdpr.py",
    "apps/mcp/test/tools/identity-sql.test.ts",
    "packages/cli/test/cf.test.ts",
  ],
  "Network, Keys & Abuse Defense": [
    "packages/checks/test/safety.test.ts",
    "apps/ingest/test/quota.test.ts",
    "apps/ingest/test/shell/worker.test.ts",
    "apps/ingest/test/shell/webhook-auth.test.ts",
    "apps/mcp/test/mcp/auth.test.ts",
    "apps/mcp/test/sql/guarded.test.ts",
  ],
  "Security, Privacy & Multi-Project": [
    "packages/checks/test/safety.test.ts",
    "apps/ingest/test/validate.test.ts",
    "apps/ingest/test/shell/worker.test.ts",
    "apps/ingest/test/adapters/segment/mapping.test.ts",
    "apps/ingest/test/adapters/posthog/normalize.test.ts",
    "apps/ingest/test/adapters/revenuecat/revenuecat.test.ts",
    "apps/mcp/test/sql/guard.test.ts",
  ],
  Observability: [
    "apps/ingest/test/healthz.test.ts",
    "apps/mcp/test/healthz.test.ts",
    "apps/ingest/test/quarantine-log.test.ts",
    "apps/mcp/test/tools/outputs.test.ts",
    "packages/cli/test/metrics.test.ts",
  ],
  "Data Portability": [
    "apps/jobs/container/tests/test_import_load.py",
    "harness/test/known-defects/d14-recipes.test.ts",
  ],
};

function read(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function usdRange(low: number, high: number, sep: string): string {
  return low === high ? usd(low) : `${usd(low)}${sep}${usd(high)}`;
}

function parseRequirementsRows(markdown: string): Map<string, string> {
  const lines = markdown.split("\n");
  const marker = lines.findIndex((line) => line.trim() === "<!-- spec-id: 6.7.requirements -->");
  expect(marker).toBeGreaterThanOrEqual(0);
  const rows = new Map<string, string>();
  for (let i = marker + 3; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.trim().startsWith("|")) break;
    const [area, req] = splitTableRow(line);
    if (area && req) rows.set(area.trim(), req.trim());
  }
  return rows;
}

describe("spec 6.7 non-functional, security, and operational requirements (9/9 rows)", () => {
  const spec = read("docs/spec/6.7-non-functional.md");
  const rows = parseRequirementsRows(spec);

  it("maps every row of 6.7.requirements (9/9) to real behavioral tests with valid spec tags", () => {
    expect([...rows.keys()]).toEqual(Object.keys(ROW_COVERAGE));
    expect(rows.size).toBe(9);

    for (const [area, testFiles] of Object.entries(ROW_COVERAGE)) {
      expect(testFiles.length, `row ${area} must trace at least one test file`).toBeGreaterThan(0);
      for (const rel of testFiles) {
        const abs = path.join(repoRoot, rel);
        expect(existsSync(abs), `missing traced test ${rel} for row ${area}`).toBe(true);
        const source = readFileSync(abs, "utf8");
        const parsed = tagsInSource(rel, source);
        expect(parsed.problems, `invalid spec tag in ${rel}`).toEqual([]);
        expect(
          parsed.tags.some((hit) => hit.id === "6.7.requirements"),
          `${rel} must cite 6.7.requirements`,
        ).toBe(true);
        const assertionPattern = rel.endsWith(".py") ? /\bassert\b/ : /\bexpect\(/;
        expect(assertionPattern.test(source), `${rel} must contain real test assertions`).toBe(
          true,
        );
      }
    }
  });

  it("row 1 (Language & License) and row 2 (Audience): MIT license, TS Workers, Workflows/Containers, and self-hoster docs", () => {
    expect(rows.get("Language & License")).toContain("MIT License");
    expect(rows.get("Language & License")).toContain(
      "Cloudflare Workflows + Cloudflare Containers",
    );
    expect(rows.get("Audience")).toContain("Open source for external self-hosters");
    expect(rows.get("Audience")).toContain("MIT");

    const rootPkg = JSON.parse(read("package.json")) as { license?: string };
    const cliPkg = JSON.parse(read("packages/cli/package.json")) as {
      name?: string;
      license?: string;
    };
    const ingestPkg = JSON.parse(read("apps/ingest/package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const mcpPkg = JSON.parse(read("apps/mcp/package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(rootPkg.license).toBe("MIT");
    expect(cliPkg.license).toBe("MIT");
    expect(cliPkg.name).toBe("@hapsu/cli");
    expect(existsSync(path.join(repoRoot, "LICENSE"))).toBe(true);
    expect(read("LICENSE")).toContain("MIT License");

    expect(ingestPkg.dependencies?.hono).toBeTruthy();
    expect(ingestPkg.devDependencies?.wrangler).toBeTruthy();
    expect(mcpPkg.dependencies?.hono).toBeTruthy();
    expect(mcpPkg.dependencies?.agents).toBeTruthy();
    expect(mcpPkg.dependencies?.["@modelcontextprotocol/server"]).toBeTruthy();
    expect(mcpPkg.dependencies?.zod).toBeTruthy();
    expect(mcpPkg.devDependencies?.wrangler).toBeTruthy();

    const jobsWrangler = read("apps/jobs/wrangler.jsonc");
    expect(jobsWrangler).toContain('"class_name": "TtlWorkflow"');
    expect(jobsWrangler).toContain('"class_name": "GdprWorkflow"');
    expect(jobsWrangler).toContain('"class_name": "ImportWorkflow"');
    expect(jobsWrangler).toContain('"containers":');
    expect(existsSync(path.join(repoRoot, "apps/jobs/container/build-stage.mjs"))).toBe(true);
    const pyproject = read("apps/jobs/container/pyproject.toml");
    expect(pyproject).toContain('license = "MIT"');
    expect(pyproject).toContain("pyiceberg");

    // Official self-hoster docs exist and carry zero remaining TODO(G2)/TODO(M3) markers.
    const officialDocs = [
      "README.md",
      ...readdirSync(path.join(repoRoot, "docs/guides"))
        .filter((name) => name.endsWith(".md"))
        .map((name) => `docs/guides/${name}`),
    ];
    expect(officialDocs.length).toBeGreaterThanOrEqual(8);
    for (const rel of officialDocs) {
      expect(read(rel), `${rel} still contains TODO(G2) or TODO(M3)`).not.toMatch(
        /TODO\((?:G2|M3)\)/,
      );
    }
  });

  it("row 3 (Minimum Spec & Cost): aligns spec 6.7, costs-and-quotas.md, and README.md with docs/evidence/poc-5.json", () => {
    const report = JSON.parse(read("docs/evidence/poc-5.json")) as Poc5Report;
    expect(report.verdict).toBe("PASS");
    const tiers = report.criteria.empirical_cost_and_reconciliation.details.cost_model.tiers;
    const t10 = tiers.find((tier) => tier.monthly_events === 10_000_000);
    const t50 = tiers.find((tier) => tier.monthly_events === 50_000_000);
    const t100 = tiers.find((tier) => tier.monthly_events === 100_000_000);
    expect(t10).toBeDefined();
    expect(t50).toBeDefined();
    expect(t100).toBeDefined();
    if (!t10 || !t50 || !t100) return;

    const costRow = rows.get("Minimum Spec & Cost") ?? "";
    expect(costRow).toContain("Workers Paid ($5/month)");
    expect(costRow).toContain(`${usd(t10.total_low_usd)}/month at 10M`);
    expect(costRow).toContain(
      `${usdRange(t50.total_low_usd, t50.total_high_usd, "–")}/month at 50M`,
    );
    expect(costRow).toContain(
      `${usdRange(t100.total_low_usd, t100.total_high_usd, "–")}/month at 100M`,
    );
    expect(costRow).not.toContain("$15–$44");

    const readme = read("README.md");
    expect(readme).toContain("modeled monthly cost at the six-month midpoint");
    expect(readme).toContain(`**${usd(t10.total_low_usd)}/month** at 10M`);
    expect(readme).toContain(
      `**${usdRange(t50.total_low_usd, t50.total_high_usd, "–")}/month** at 50M`,
    );
    expect(readme).toContain(
      `**${usdRange(t100.total_low_usd, t100.total_high_usd, "–")}/month** at 100M`,
    );
    expect(readme).not.toContain("$15–$44");

    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain(`**\`${usd(t10.total_low_usd)} / mo\`**`);
    expect(costsGuide).toContain(
      `**\`${usdRange(t50.total_low_usd, t50.total_high_usd, " – ")} / mo\`**`,
    );
    expect(costsGuide).toContain(
      `**\`${usdRange(t100.total_low_usd, t100.total_high_usd, " – ")} / mo\`**`,
    );
    expect(costsGuide).not.toContain("$15 – $44");
    expect(costsGuide).not.toContain("TBD (PoC 5)");
  });

  it("row 4 (Target Scale & Growth Path): backed by PoC 1 100M/600M-row evidence and documented v1+ scale triggers", () => {
    const scaleRow = rows.get("Target Scale & Growth Path") ?? "";
    expect(scaleRow).toContain("v0 (Lean Basin)");
    expect(scaleRow).toContain("without modifying the ingest path");

    const poc1 = JSON.parse(read("docs/evidence/poc-1.json")) as Poc1Report;
    expect(poc1.verdict.code).toBe("PASS");
    expect(poc1.dataset.events_rows).toBeGreaterThanOrEqual(100_000_000);
    expect(poc1.dataset.loaded_layout.events_x6.rows).toBeGreaterThanOrEqual(600_000_000);

    const t7 = poc1.criteria.find((c) => c.id === "timeline_7d_p95");
    const t30 = poc1.criteria.find((c) => c.id === "timeline_30d_p95");
    const funnelCost = poc1.criteria.find((c) => c.id === "funnel_cost_600m");
    expect(Number(t7?.measured.p95_two_step_s)).toBeLessThan(10);
    expect(Number(t30?.measured.p95_two_step_s)).toBeLessThan(30);
    expect(Number(funnelCost?.measured.usd_600m)).toBeLessThanOrEqual(0.15);

    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain("Scale-up triggers for a v1+ curated/sorted module");
    expect(costsGuide).toContain("with zero changes to `hapsu-ingest`");
  });

  it("row 5 (Ingest Latency & Duplicates): backed by Day 0 110–135 s latency, PoC 2 freshness, 365d TTL, and PoC 3 1d physical GDPR deletion", () => {
    const latencyRow = rows.get("Ingest Latency & Duplicates") ?? "";
    expect(latencyRow).toContain("110–135 s");
    expect(latencyRow).toContain("at-least-once");
    expect(latencyRow).toContain("365-day TTL");
    expect(latencyRow).toContain("1d");

    // Day 0 measured ingest visibility latency (110-135 s), at-least-once revenue dedup, and 1d snapshot minimum.
    const day0 = JSON.parse(read("docs/day0-smoke-report.json")) as Day0Report;
    expect(day0.verdict.code).toBe("GO_POC1");
    expect(day0.bootstrap.latency_sec).toBeGreaterThanOrEqual(110);
    expect(day0.bootstrap.latency_sec).toBeLessThanOrEqual(135);
    const check6 = day0.results.find((r) => r.id === 6);
    const check7 = day0.results.find((r) => r.id === 7);
    expect(check6?.details.revenue_exact_38).toBe(true);
    expect(check7?.details.min_snapshot_days_confirmed).toBe(1);

    // PoC 2 24h soak freshness p95 < 150 s with all probes seen.
    const poc2 = JSON.parse(read("docs/evidence/poc-2.json")) as Poc2Report;
    expect(poc2.freshness.events.seen).toBe(poc2.freshness.events.probes);
    expect(poc2.freshness.events.probes).toBeGreaterThan(4000);
    expect(poc2.freshness.events.upper.p95).toBeLessThan(150);

    // PoC 3 Follow-up Check A confirms physical file removal from R2 after 1d snapshot expiry with zero resurrection.
    const poc3 = JSON.parse(read("docs/evidence/poc-3.json")) as Poc3Report;
    expect(poc3.followup_status.a_expiry_and_recheck).toBe("PASS");
    expect(poc3.followup_status.b_pipelines_rewrite).toBe("PASS");
    const expiry = poc3.criteria.find((c) => c.id === "old_files_gone_after_expiry");
    const recheck = poc3.criteria.find((c) => c.id === "recheck_no_resurrection");
    expect(expiry?.verdict).toBe("PASS");
    expect(Number(expiry?.measured?.removed_by_jobs)).toBeGreaterThan(0);
    expect(expiry?.measured?.still_in_r2).toBe(0);
    expect(recheck?.verdict).toBe("PASS");
    expect(recheck?.measured?.target_rows_left).toBe(0);

    // Scheduled weekly TTL (365-day default) configured in jobs Worker + container.
    expect(read("apps/jobs/wrangler.jsonc")).toContain('"37 18 * * SUN"');
    expect(read("apps/jobs/container/src/hapsu_jobs/config.py")).toContain(
      "DEFAULT_TTL_RETENTION_DAYS = 365",
    );
  });

  it("row 6 (Network, Keys & Abuse Defense): isolates Workers/credentials/webhooks and verifies PoC 5 leaked-key defense", () => {
    const netRow = rows.get("Network, Keys & Abuse Defense") ?? "";
    expect(netRow).toContain("`hapsu-ingest`");
    expect(netRow).toContain("`hapsu-mcp`");
    expect(netRow).toContain("`hapsu-jobs`");
    expect(netRow).toContain("INGEST_WEBHOOK_<SOURCE>");

    const ingestWrangler = read("apps/ingest/wrangler.jsonc");
    const mcpWrangler = read("apps/mcp/wrangler.jsonc");
    const jobsWrangler = read("apps/jobs/wrangler.jsonc");

    // Three separate Workers with strict boundary configs.
    expect(ingestWrangler).toContain('"name": "hapsu-ingest"');
    expect(mcpWrangler).toContain('"name": "hapsu-mcp"');
    expect(jobsWrangler).toContain('"name": "hapsu-jobs"');

    // Ingest holds no R2 token/bucket binding and configures DO quota + 3 rate limiters + 5 MB body cap.
    expect(r2TokenBindings(ingestWrangler)).toEqual([]);
    expect(ingestWrangler).toContain('"class_name": "WriteKeyQuota"');
    expect(ingestWrangler).toContain('"QUOTA_DAILY_BYTES": "100000000000"');
    expect(ingestWrangler).toContain('"QUOTA_HOURLY_BYTES": "12000000000"');
    expect(ingestWrangler).toContain('"QUOTA_CHUNK_BYTES": "8000000"');
    expect(ingestWrangler).toContain('"name": "IP_RATE_LIMITER"');
    expect(ingestWrangler).toContain('"name": "KEY_RATE_LIMITER"');
    expect(ingestWrangler).toContain('"name": "KEY_BYTES_LIMITER"');
    expect(ingestWrangler).toContain('"MAX_BODY_BYTES": "5000000"');

    // MCP scan ceiling + private preview policy; Jobs private with isolated R2 catalog secret.
    expect(mcpWrangler).toContain('"MAX_SCAN_BYTES": "200000000000"');
    expect(mcpWrangler).toContain('"preview_urls": false');
    expect(jobsWrangler).toContain('"workers_dev": false');
    expect(jobsWrangler).toContain('"preview_urls": false');
    expect(jobsWrangler).toContain('"HAPSU_CATALOG_TOKEN"');

    // Leaked-key attack simulation results in costs-and-quotas.md match docs/evidence/poc-5.json.
    const report = JSON.parse(read("docs/evidence/poc-5.json")) as Poc5Report;
    const attack = report.criteria.leaked_key_attack;
    expect(attack.status).toBe("PASS");
    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain(
      attack.details.flood.accepted_output_bytes.toLocaleString("en-US"),
    );
    expect(costsGuide).toContain(`${attack.details.flood.overshoot_bytes} B\` overshoot`);
    expect(costsGuide).toContain(
      `${attack.details.flood.quota_exceeded_429}\` HTTP \`429\` (\`quota_exceeded\`)`,
    );
    expect(costsGuide).toContain(
      `${attack.details.unaffected_second_key.ok_200}/${attack.details.unaffected_second_key.requests}`,
    );
  });

  it("row 7 (Security, Privacy & Multi-Project): aligns PRIVACY_* defaults, 503 fail-closed rule, and multi-project scope", () => {
    const privacyRow = rows.get("Security, Privacy & Multi-Project") ?? "";
    expect(privacyRow).toContain("`PRIVACY_COLLECT_IP` (default `false`");
    expect(privacyRow).toContain("`PRIVACY_COLLECT_USER_AGENT` (default `true`");
    expect(privacyRow).toContain("`PRIVACY_STRIP_URL_QUERY` (default `false`");
    expect(privacyRow).toContain("`503`");
    expect(privacyRow).toContain("Multi-project is for convenience only (not a security boundary)");
    expect(
      privacyDefaultProblems(
        read("apps/ingest/src/adapters/hygiene.ts"),
        read("apps/ingest/src/shell/config.ts"),
        read("docs/guides/privacy-security-gdpr.md"),
        read("docs/guides/operations.md"),
      ),
    ).toEqual([]);
    expect(read("docs/guides/privacy-security-gdpr.md")).toContain(
      "Multi-project is NOT a security boundary",
    );
  });

  it("row 8 (Observability): documents /healthz, quarantine counters, get_status, and Pipelines drop metrics alongside traced behavioral suites", () => {
    const obsRow = rows.get("Observability") ?? "";
    expect(obsRow).toContain("/healthz");
    expect(obsRow).toContain("quarantine counters");
    expect(obsRow).toContain("`get_status`");
    expect(obsRow).toContain("Pipelines GraphQL drop metrics");

    const opsGuide = read("docs/guides/operations.md");
    expect(opsGuide).toContain("GET /healthz");
    expect(opsGuide).toContain("ingest.quarantine_sample");
    expect(opsGuide).toContain("`get_status`");
    expect(opsGuide).toContain("Pipelines drop metrics");
  });

  it("row 9 (Data Portability): verifies Apache Iceberg v2 + R2 zero egress and DuckDB external-engine guide", () => {
    const portRow = rows.get("Data Portability") ?? "";
    expect(portRow).toContain("Apache Iceberg + R2 (zero egress)");
    expect(portRow).toContain("DuckDB");

    // Frozen Day 0 verification of standard Apache Iceberg v2 format and day(__ingest_ts) partitioning.
    const day0 = JSON.parse(read("docs/day0-smoke-report.json")) as Day0Report;
    const check1 = day0.results.find((r) => r.id === 1);
    expect(check1?.status).toBe("PASS");
    expect(check1?.details.format_version).toBe(2);
    expect(check1?.details.partition_field_names).toEqual(["__ingest_ts_day"]);

    // Official guides document zero-egress R2 Iceberg portability and direct DuckDB SQL access.
    const sqlGuide = read("docs/guides/sql-guide.md");
    expect(sqlGuide).toContain("Querying Directly with External Engines (DuckDB)");
    expect(sqlGuide).toContain("INSTALL iceberg;");
    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain("Apache Iceberg v2 (Parquet)");
    expect(costsGuide).toContain("$0 egress");
  });
});
