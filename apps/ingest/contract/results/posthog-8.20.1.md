# posthog 8.20.1 (Python Capture v1): stub recording & fault results

- **Mode**: `faults` | **Upstream**: `stub` | **Sender**: `python-v1`
- **Verdict**: **PASS** (89/89 checks)

## Observed retry behavior (background consumer, default `max_retries=3`)

| Status | Persistent attempts | Delays (s) | Outcome | `on_error` | Transient (1x then 200) |
|---|---:|---|---|---:|---|
| `400` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `401` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `403` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `404` | 4 | [0.13, 0.18, 0.48] | dropped | 1 | 2 attempt(s), delivered |
| `408` | 4 | [0.09, 0.19, 0.51] | dropped | 1 | 2 attempt(s), delivered |
| `413` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `415` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `429+Retry-After` | 4 | [2.02, 2.02, 2.02] | dropped | 1 | 2 attempt(s), delivered |
| `429` | 4 | [0.14, 0.18, 0.46] | dropped | 1 | 2 attempt(s), delivered |
| `500` | 4 | [0.12, 0.21, 0.39] | dropped | 1 | 2 attempt(s), delivered |
| `503` | 4 | [0.12, 0.19, 0.32] | dropped | 1 | 2 attempt(s), delivered |
| `drop` | 4 | [0.13, 0.26, 0.47] | dropped | 1 | 2 attempt(s), delivered |

## Capture v1 2xx per-event response handling

| Case | Attempts | Events per attempt | Same Request-Id | `on_error` |
|---|---:|---|---|---:|
| `200-empty-results` | 1 | [2] | yes | 0 |
| `200-explicit-ok` | 1 | [2] | yes | 0 |
| `200-partial-drop` | 1 | [2] | yes | 1 |
| `200-partial-retry-transient` | 2 | [2, 1] | yes | 0 |
| `200-legacy-v0-body` | 1 | [2] | yes | 1 |

## `sync_mode=True`

| Status | Attempts | Delays (s) | Raised to caller | `on_error` |
|---|---:|---|---|---:|
| `400` | 1 | [] | None | 1 |
| `401` | 1 | [] | None | 1 |
| `404` | 4 | [0.12, 0.18, 0.48] | None | 1 |
| `429+Retry-After` | 4 | [2.02, 2.02, 2.01] | None | 1 |
| `503` | 4 | [0.13, 0.2, 0.51] | None | 1 |

## Side calls

- `remote_evaluation`: ['POST /flags/?v=4 -> 200', 'POST /flags/?v=4 -> 200']
- `local_evaluation`: ['GET /flags/definitions -> 200', 'POST /flags/ -> 200']
