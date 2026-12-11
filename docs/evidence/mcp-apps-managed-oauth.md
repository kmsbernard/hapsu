# MCP Apps over Access Managed OAuth

Live check of the MCP Apps views behind Cloudflare Access with Managed OAuth, the setup described as Option B in the [operations guide](../guides/operations.md). Run on 2026-12-10 on a temporary instance with a custom domain and synthetic data: 274 Segment messages and 13 RevenueCat deliveries for 15 visitors over 14 days.

| Check | Result | What was observed |
|---|---|---|
| Managed OAuth on a custom domain | **PASS** | `hapsu init --mcp-domain … --access-allow …` created the Access application. One `PUT` to that application turned Managed OAuth on, using the normal deploy token. The URL was added as a custom connector in the Claude Desktop app on macOS, with the OAuth client fields empty, and the login worked |
| `_meta` and `resources/read` through Access | **PASS** | Checked by script with a temporary service token. `tools/list` returned 10 tools, and only `render_chart`, `get_user_timeline`, `metric_timeseries` and `funnel` carried `_meta.ui.resourceUri`. `resources/read` returned the viewer byte-identical to the repository. All four tools returned `_meta.hapsu_ui` |
| Views in Claude Desktop | **PASS**, confirmed by a person | All four tools showed an interactive view. Changing the funnel range reloaded the view, and "Load older events" added events, so views can call tools through Claude |
| MCP Server Portal | **NOT OBSERVED** | Not tried |
| Token refresh | **NOT OBSERVED** | The instance was removed before the 15-minute access token could expire |

## What Managed OAuth changes

Requests without credentials:

| Request | Managed OAuth off | Managed OAuth on |
|---|---|---|
| `/mcp`, `/healthz` | 302 to the Access login | 401, `WWW-Authenticate: Bearer realm="OAuth"` with a `resource_metadata` URL |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` | 302 | 200, OAuth metadata |

The CLI used in this run did not yet recognize that `401` and showed `/healthz HTTP 401`. This was fixed in [#192](https://github.com/kmsbernard/hapsu/issues/192), tested offline only.

Client registration accepted `https://claude.ai/api/mcp/auth_callback` (201) and refused a redirect URI that was not allowed (400 `invalid_client_metadata`).
