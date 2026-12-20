// spec: 6.7.requirements

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { privacyDefaultProblems, r2TokenBindings } from "../src/safety.ts";
import { tagsInSource } from "../src/spec-trace.ts";
import { repoRoot, splitTableRow } from "./repo.ts";

/**
 * Complete 9/9 row-to-behavioral-test traceability map for `docs/spec/6.7-non-functional.md`.
 * Every row in the spec table must appear here and link to real behavioral tests (traced with
 * `// spec: 6.7.requirements` or `# spec: 6.7.requirements`) plus config and doc agreement checks.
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

  it("row 3 (Minimum Spec & Cost): spec 6.7 and costs-and-quotas.md state the same monthly figures and README.md states the starting figure", () => {
    const costRow = rows.get("Minimum Spec & Cost") ?? "";
    expect(costRow).toContain("Workers Paid ($5/month)");
    expect(costRow).not.toContain("$15–$44");
    const tiers = ["10M", "50M", "100M"].map((tier) => {
      const hit = new RegExp(`(\\$[\\d.]+(?:–\\$[\\d.]+)?)/month at ${tier} events/month`).exec(
        costRow,
      );
      expect(hit, `spec 6.7 row 3 figure at ${tier}`).not.toBeNull();
      return { tier, figure: hit?.[1] ?? "" };
    });

    // README carries only the starting (10M) figure and links to the Costs guide,
    // which carries all three tiers and the six-month-midpoint basis.
    const readme = read("README.md");
    const startFigure = tiers[0]?.figure ?? "";
    expect(startFigure).toMatch(/^\$\d+\.\d{2}$/);
    expect(readme).toContain(`modeled monthly cost starts at ${startFigure} `);
    expect(readme).toContain("](https://kmsbernard.github.io/hapsu/operate/costs-and-quotas/)");
    expect(readme).not.toContain("$15–$44");
    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain("365-day retention at the 6-month midpoint");
    expect(costsGuide).not.toContain("$15 – $44");
    expect(costsGuide).not.toContain("TBD (PoC 5)");
    for (const { tier, figure } of tiers) {
      expect(costsGuide).toContain(`| ${tier} | **\`${figure.replace("–", " – ")} / mo\`** |`);
    }
  });

  it("row 4 (Target Scale & Growth Path): documents the v0 growth path and v1+ scale triggers", () => {
    const scaleRow = rows.get("Target Scale & Growth Path") ?? "";
    expect(scaleRow).toContain("v0 (Lean Basin)");
    expect(scaleRow).toContain("without modifying the ingest path");

    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain("Signs your workload has outgrown direct Basin SQL queries");
    expect(costsGuide).toContain("with zero changes to `hapsu-ingest`");
  });

  it("row 5 (Ingest Latency & Duplicates): states the measured latency and schedules the 365-day TTL job", () => {
    const latencyRow = rows.get("Ingest Latency & Duplicates") ?? "";
    expect(latencyRow).toContain("110–135 s");
    expect(latencyRow).toContain("at-least-once");
    expect(latencyRow).toContain("365-day TTL");
    expect(latencyRow).toContain("1d");

    // Scheduled weekly TTL (365-day default) configured in jobs Worker + container.
    expect(read("apps/jobs/wrangler.jsonc")).toContain('"37 18 * * SUN"');
    expect(read("apps/jobs/container/src/hapsu_jobs/config.py")).toContain(
      "DEFAULT_TTL_RETENTION_DAYS = 365",
    );
  });

  it("row 6 (Network, Keys & Abuse Defense): isolates Workers/credentials/webhooks and configures the leaked-key defense", () => {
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

    // Official guides document zero-egress R2 Iceberg portability and direct DuckDB SQL access.
    const sqlGuide = read("docs/guides/sql-guide.md");
    expect(sqlGuide).toContain("Querying Directly with External Engines (DuckDB)");
    expect(sqlGuide).toContain("INSTALL iceberg;");
    const costsGuide = read("docs/guides/costs-and-quotas.md");
    expect(costsGuide).toContain("Apache Iceberg v2 (Parquet)");
    expect(costsGuide).toContain("$0 egress");
  });
});
