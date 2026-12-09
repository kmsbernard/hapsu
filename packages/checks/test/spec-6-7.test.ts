// spec: 6.7.requirements

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { privacyDefaultProblems, r2TokenBindings } from "../src/safety.ts";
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

describe("spec 6.7 non-functional, security, and operational requirements", () => {
  const spec = read("docs/spec/6.7-non-functional.md");
  const rows = parseRequirementsRows(spec);

  it("declares MIT license and TypeScript + Cloudflare Workflows/Containers stack", () => {
    expect(rows.get("Language & License")).toContain("MIT License");
    expect(rows.get("Audience")).toContain("MIT");

    const rootPkg = JSON.parse(read("package.json")) as { license?: string };
    const cliPkg = JSON.parse(read("packages/cli/package.json")) as {
      name?: string;
      license?: string;
    };
    expect(rootPkg.license).toBe("MIT");
    expect(cliPkg.license).toBe("MIT");
    expect(cliPkg.name).toBe("hapsu");
    expect(existsSync(path.join(repoRoot, "LICENSE"))).toBe(true);
    expect(read("LICENSE")).toContain("MIT License");

    const jobsWrangler = read("apps/jobs/wrangler.jsonc");
    expect(jobsWrangler).toContain('"class_name": "TtlWorkflow"');
    expect(jobsWrangler).toContain('"class_name": "GdprWorkflow"');
    expect(jobsWrangler).toContain('"class_name": "ImportWorkflow"');
    expect(jobsWrangler).toContain('"containers":');
    const pyproject = read("apps/jobs/container/pyproject.toml");
    expect(pyproject).toContain('license = "MIT"');
    expect(pyproject).toContain("pyiceberg");
  });

  it("aligns Minimum Spec & Cost across spec 6.7, costs-and-quotas.md, and README.md with poc/5/report.json", () => {
    const report = JSON.parse(read("poc/5/report.json")) as Poc5Report;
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
    expect(costRow).toContain(`${usd(t10.total_low_usd)}/month at 10M`);
    expect(costRow).toContain(
      `${usdRange(t50.total_low_usd, t50.total_high_usd, "–")}/month at 50M`,
    );
    expect(costRow).toContain(
      `${usdRange(t100.total_low_usd, t100.total_high_usd, "–")}/month at 100M`,
    );
    expect(costRow).not.toContain("$15–$44");

    const readme = read("README.md");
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

  it("enforces Worker, host, and credential isolation plus abuse defenses", () => {
    const ingestWrangler = read("apps/ingest/wrangler.jsonc");
    const mcpWrangler = read("apps/mcp/wrangler.jsonc");
    const jobsWrangler = read("apps/jobs/wrangler.jsonc");

    // Separate Workers with distinct names.
    expect(ingestWrangler).toContain('"name": "hapsu-ingest"');
    expect(mcpWrangler).toContain('"name": "hapsu-mcp"');
    expect(jobsWrangler).toContain('"name": "hapsu-jobs"');

    // Ingest holds no R2 token/bucket binding and enforces DO quota + Rate Limiting + body caps.
    expect(r2TokenBindings(ingestWrangler)).toEqual([]);
    expect(ingestWrangler).toContain('"class_name": "WriteKeyQuota"');
    expect(ingestWrangler).toContain('"QUOTA_DAILY_BYTES": "100000000000"');
    expect(ingestWrangler).toContain('"QUOTA_HOURLY_BYTES": "12000000000"');
    expect(ingestWrangler).toContain('"QUOTA_CHUNK_BYTES": "8000000"');
    expect(ingestWrangler).toContain('"name": "IP_RATE_LIMITER"');
    expect(ingestWrangler).toContain('"name": "KEY_RATE_LIMITER"');
    expect(ingestWrangler).toContain('"name": "KEY_BYTES_LIMITER"');
    expect(ingestWrangler).toContain('"MAX_BODY_BYTES": "5000000"');

    // Webhook secrets are separate from public write keys and scoped per source.
    const keysSource = read("apps/ingest/src/shell/keys.ts");
    expect(keysSource).toMatch(/INGEST_WEBHOOK_\$\{source\.toUpperCase\(\)\}/);

    // MCP uses MAX_SCAN_BYTES + EXPLAIN pre-blocking + Access/Bearer auth, and disables preview URLs.
    expect(mcpWrangler).toContain('"MAX_SCAN_BYTES": "200000000000"');
    expect(mcpWrangler).toContain('"preview_urls": false');
    expect(read("apps/mcp/src/env.ts")).toContain("ACCESS_AUD");
    expect(read("apps/mcp/src/sql/guarded.ts")).toContain("EXPLAIN");

    // Jobs is private (no workers.dev / preview URLs) and isolates HAPSU_CATALOG_TOKEN in secrets.
    expect(jobsWrangler).toContain('"workers_dev": false');
    expect(jobsWrangler).toContain('"preview_urls": false');
    expect(jobsWrangler).toContain('"HAPSU_CATALOG_TOKEN"');
    expect(jobsWrangler).toContain('"37 18 * * SUN"');
    expect(read("apps/jobs/container/src/hapsu_jobs/config.py")).toContain(
      "DEFAULT_TTL_RETENTION_DAYS = 365",
    );
  });

  it("keeps privacy defaults, /healthz endpoints, leaked-key evidence, and official docs free of TODO(G2)/TODO(M3)", () => {
    // Privacy defaults documented in spec 6.7 and guides match parser constants.
    const privacyRow = rows.get("Security, Privacy & Multi-Project") ?? "";
    expect(privacyRow).toContain("`PRIVACY_COLLECT_IP` (default `false`");
    expect(privacyRow).toContain("`PRIVACY_COLLECT_USER_AGENT` (default `true`");
    expect(privacyRow).toContain("`PRIVACY_STRIP_URL_QUERY` (default `false`");
    expect(privacyRow).toContain("`503`");
    expect(
      privacyDefaultProblems(
        read("apps/ingest/src/adapters/hygiene.ts"),
        read("apps/ingest/src/shell/config.ts"),
        read("docs/guides/privacy-security-gdpr.md"),
        read("docs/guides/operations.md"),
      ),
    ).toEqual([]);

    // Observability: /healthz on ingest and mcp.
    expect(read("apps/ingest/src/index.ts")).toContain('"/healthz"');
    expect(read("apps/mcp/src/index.ts")).toContain('"/healthz"');

    // Leaked-key attack results documented in costs-and-quotas.md match poc/5/report.json.
    const report = JSON.parse(read("poc/5/report.json")) as Poc5Report;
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

    // No remaining TODO(G2) or TODO(M3) markers in official docs (docs/guides/ and README.md).
    const officialDocs = [
      "README.md",
      ...readdirSync(path.join(repoRoot, "docs/guides"))
        .filter((name) => name.endsWith(".md"))
        .map((name) => `docs/guides/${name}`),
    ];
    for (const rel of officialDocs) {
      const content = read(rel);
      expect(content, `${rel} still contains TODO(G2) or TODO(M3)`).not.toMatch(
        /TODO\((?:G2|M3)\)/,
      );
    }
  });
});
