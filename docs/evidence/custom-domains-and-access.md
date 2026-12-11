# Custom domains and Cloudflare Access

Live checks of the optional domain and Access steps of `hapsu init` ([spec 6.6](../spec/6.6-deployment.md)). Run on 2026-12-10 on temporary instances with synthetic data; every instance was removed afterwards with no leftovers.

## Hostname that already has a DNS record

With an A record on the hostname, `PUT /workers/domains` answered HTTP 409 with code `100117`:

> Hostname '…' already has externally managed DNS records (A, CNAME, etc). Delete them first or try a different hostname.

`hapsu init --ingest-domain` exited 1 with that text and its own guidance, and left the record unchanged. An AAAA record was not tried separately.

## New custom domain and DNS

A new domain can look missing for up to 30 minutes on a computer that asked for it too early. The zone's own name servers answered `NXDOMAIN` 0.2 s after the domain was attached and had the record by 3.4 s. The zone lets resolvers keep `NXDOMAIN` for 1800 s.

`hapsu init` therefore waits for the record through DNS over HTTPS before its first local lookup. On its first live run with that wait, a new domain was attached and verified on the first try in 6.4 s.

## Access with a service-token-only policy

`hapsu init --mcp-domain … --access` created the Access application and verified it.

| Request | Answer |
|---|---|
| No credentials, `/mcp` and `/healthz` | 403 from Access, with no `Location` header |
| Hapsu MCP token only | 403 from Access |
| Unknown service token, or a wrong secret | 401 from Access |
| Valid service token, 0.2 s after it was created | 401 from Access |
| Same token from 2 s later, `/healthz` | 200 from the Worker |
| Same token, `/mcp` `tools/list`, with or without the Hapsu token | 200, 10 tools |

## Empty Access list

`GET /access/apps` answers HTTP 200 with an empty list when the token has no Access permission, so an empty list does not prove that there are no applications.

| Request | Token with Access: Apps and Policies Edit | Token with no Access permission |
|---|---|---|
| `GET /access/apps` | 200, applications listed | 200, empty list |
| `GET /access/policies` | 200, empty list | 200, empty list |
| `GET /access/policies/<zero UUID>` | 404 `12135` `access.api.error.not_found` | 403 `1010` `auth.forbidden` |

When the application list is empty, the CLI reads `/access/policies/<zero UUID>`. It accepts a 404 with that not-found error or a successful 200, and treats any other answer as "not checked".

**NOT OBSERVED**: the error payload of an account where Zero Trust was never set up.
