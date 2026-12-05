/**
 * Renders `poc/6/report.json` and `poc/6/report.md` per AGENTS.md PoC Report Contract,
 * scrubbing all secrets and Cloudflare account IDs so none ever touch disk.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Replaces every secret / account ID in a string with `<redacted>`.
 * @param {string} text
 * @param {readonly (string | undefined)[]} secrets
 */
export function redactText(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 4) {
      out = out.replaceAll(s, "<redacted>");
    }
  }
  return out;
}

/**
 * Deep-redacts any JSON-serializable object.
 * @param {unknown} value
 * @param {readonly (string | undefined)[]} secrets
 */
export function redactValue(value, secrets) {
  const raw = JSON.stringify(value);
  return JSON.parse(redactText(raw, secrets));
}

/**
 * Formats the human-readable Markdown report (`poc/6/report.md`).
 * @param {Record<string, any>} report
 */
export function renderMarkdown(report) {
  const lines = [
    "# PoC 6 — PostHog History Import Rehearsal (X5)",
    "",
    `- **Verdict:** \`${report.verdict}\``,
    `- **Run time (UTC):** ${report.started_at} → ${report.finished_at}`,
    `- **Instance (disposable):** \`${report.instance_label}\` (torn down: ${report.teardown?.ok ? (report.teardown?.verified_zero_leftovers ? "yes, 0 leftovers verified" : "yes (hapsu teardown exited 0)") : "CHECK REQUIRED"})`,
    `- **Window:** \`${report.window?.from ?? "?"}\` .. \`${report.window?.to ?? "?"}\` (${report.window?.days ?? 0} day(s))`,
    ...(report.error ? [`- **Error:** ${report.error}`] : []),
    "",
    "## Acceptance Criteria (Brief 6.9)",
    "",
    "| Check | Result | Key measurements |",
    "|---|---|---|",
  ];

  for (const c of report.checks ?? []) {
    const badge = c.pass ? "PASS" : "FAIL";
    const summaryParts = Object.entries(c.measured ?? {}).map(
      ([k, v]) => `${k}=${JSON.stringify(v)}`,
    );
    if (c.error) summaryParts.push(`error=${JSON.stringify(c.error)}`);
    lines.push(`| **${c.name}** | **${badge}** | ${summaryParts.join(", ")} |`);
  }

  if (report.sample) {
    const s = report.sample;
    lines.push(
      "",
      "## Real Export Sample & SDK Normalization (X1 / X5)",
      "",
      `- Rows inspected: **${s.total_rows}** (accepted events: ${s.accepted_events}, edges: ${s.accepted_edges})`,
      `- Export carries \`created_at\`: **${s.has_created_at ? "yes" : "no"}** (${s.rows_with_created_at}/${s.total_rows} rows)`,
      `- Top-level export columns: \`${Object.keys(s.top_level_columns ?? {}).join("`, `")}\``,
      `- Delivery lag (\`created_at - timestamp\`): p50=${s.delivery_lag_seconds?.p50 ?? "n/a"}s, p95=${s.delivery_lag_seconds?.p95 ?? "n/a"}s, p99=${s.delivery_lag_seconds?.p99 ?? "n/a"}s, max=${s.delivery_lag_seconds?.max ?? "n/a"}s (>1d: ${s.delivery_lag_seconds?.over_1d_rows ?? 0}, >7d: ${s.delivery_lag_seconds?.over_7d_rows ?? 0})`,
      "",
      "| SDK major | Rows | `user_id` | `session_id` | `country_code` | `os_name` | `app_version` |",
      "|---|---|---|---|---|---|---|",
    );
    for (const [sdk, m] of Object.entries(s.sdk_breakdown ?? {})) {
      lines.push(
        `| \`${sdk}\` | ${m.rows} | ${m.with_user_id} | ${m.with_session_id} | ${m.with_country_code} | ${m.with_os_name} | ${m.with_app_version} |`,
      );
    }
  }

  if (Array.isArray(report.commands_executed) && report.commands_executed.length > 0) {
    lines.push("", "## User CLI Commands Executed", "", "```bash");
    for (const cmd of report.commands_executed) {
      lines.push(cmd);
    }
    lines.push("```");
  }

  if (report.cleanup_secret) {
    lines.push(
      "",
      "## Post-Cutover Secret Cleanup",
      "",
      `- \`POSTHOG_API_KEY\` cleanup status: \`${report.cleanup_secret.status ?? "unknown"}\` (ok=${Boolean(report.cleanup_secret.ok)})`,
    );
  }

  if (report.timings_s) {
    lines.push("", "## Timings (seconds)", "");
    for (const [k, v] of Object.entries(report.timings_s)) {
      lines.push(`- ${k}: **${v} s**`);
    }
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

/**
 * Writes redacted `report.json` and `report.md` into `outDir`.
 * @param {string} outDir
 * @param {Record<string, any>} rawReport
 * @param {readonly (string | undefined)[]} secrets
 */
export async function writeReports(outDir, rawReport, secrets) {
  await mkdir(outDir, { recursive: true });
  const safeReport = redactValue(rawReport, secrets);
  const md = redactText(renderMarkdown(safeReport), secrets);
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(safeReport, null, 2)}\n`, "utf-8");
  await writeFile(join(outDir, "report.md"), md, "utf-8");
  return { report: safeReport, markdown: md };
}
