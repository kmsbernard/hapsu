# Security Policy

## Supported Versions

Hapsu is pre-1.0. Security fixes are made only for the latest `v0` minor release of the `hapsu` npm package and the matching `hapsu-jobs` container image. Upgrade with `hapsu upgrade` before reporting an issue against an older release.

| Version              | Supported |
| -------------------- | --------- |
| Latest `0.x` minor   | Yes       |
| Older `0.x` releases | No        |

## Reporting a Vulnerability

Report vulnerabilities privately through GitHub Private Vulnerability Reporting:

**<https://github.com/kmsbernard/hapsu/security/advisories/new>**

Do not open a public issue, pull request, or discussion for a suspected vulnerability.

Include, where you can:

- the affected component (`hapsu` CLI, `hapsu-ingest`, `hapsu-mcp`, `hapsu-jobs`, or a guide) and version,
- steps to reproduce, and the impact you expect,
- whether the issue needs a specific Cloudflare account configuration (custom domain, Access, `workers.dev`).

The maintainer will acknowledge the report, keep you updated in the advisory, and credit you when the fix is published unless you ask otherwise.

## Never Post Secrets

Never paste Cloudflare API tokens, R2 access keys, Hapsu write keys, MCP OAuth tokens, account IDs, or other credentials into a public issue, pull request, log excerpt, or advisory. Redact them before sharing anything. If a secret was exposed, rotate it immediately (see [Operations](docs/guides/operations.md) and [Privacy, Security & GDPR](docs/guides/privacy-security-gdpr.md)).
