# Security Policy

## Supported Versions

Hapsu is pre-1.0. Security fixes are released only for the latest `0.x` minor version of the `@hapsu/cli` npm package and its matching `hapsu-jobs` container image. Run `hapsu upgrade` before reporting an issue against an older release.

| Version | Supported |
|---|---|
| Latest `0.x` minor | Yes |
| Older `0.x` releases | No |

## Reporting a Vulnerability

Please report suspected vulnerabilities privately through **GitHub Private Vulnerability Reporting**:

**<https://github.com/kmsbernard/hapsu/security/advisories/new>**

**Do not** open a public GitHub issue, pull request, or discussion for a security vulnerability.

To help us investigate quickly, please include (when known):

- The affected component (`hapsu` CLI, `hapsu-ingest`, `hapsu-mcp`, `hapsu-jobs`, or documentation) and version / commit SHA.
- Clear steps to reproduce and the expected security impact.
- Whether the issue depends on a specific Cloudflare setup (for example Custom Domains, Cloudflare Access, or `workers.dev`).

The maintainer will acknowledge your report, keep you updated in the private advisory, and credit you when a fix is published unless you prefer to remain anonymous.

## Never Post Secrets

Never paste Cloudflare API tokens, R2 access keys, Hapsu write keys, webhook tokens or signing secrets, MCP Bearer tokens, Cloudflare Access Service Token secrets, or Cloudflare account IDs into a public issue, pull request, log snippet, or advisory. Always redact credentials before sharing output.

If a credential was exposed, rotate it immediately:
- [Credential Rotation Runbook](docs/guides/operations.md#3-credential-rotation-runbook)
- [Privacy, Security, TTL & GDPR](docs/guides/privacy-security-gdpr.md)
