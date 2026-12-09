# posthog-node 6.8.3 (Node Capture v1): stub recording & fault results

- **Mode**: `faults` | **Upstream**: `stub` | **Sender**: `node-v1`
- **Node**: `v24.23.0` | **Verdict**: **PASS** (49/49 checks)

## Observed retry behavior (queued `flush()`, default config)

| Status | Persistent attempts | Delays (s) | Outcome | `on_error` | Transient (1x then 200) |
|---|---:|---|---|---:|---|
| `400` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `401` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `403` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `404` | 4 | [0.1,0.19,0.34] | dropped | 1 | 2 attempt(s), delivered |
| `408` | 4 | [0.09,0.16,0.47] | dropped | 1 | 2 attempt(s), delivered |
| `413` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `415` | 1 | [] | dropped | 1 | 1 attempt(s), dropped |
| `429` | 4 | [0.09,0.2,0.38] | dropped | 1 | 2 attempt(s), delivered |
| `500` | 4 | [0.08,0.24,0.49] | dropped | 1 | 2 attempt(s), delivered |
| `503` | 4 | [0.09,0.23,0.37] | dropped | 1 | 2 attempt(s), delivered |
| `429+Retry-After` | 4 | [2,2,2] | dropped | 1 | 2 attempt(s), delivered |
| `drop` | 12 | [0.1,0.23,0.31,0.01,0.1,0.19,0.48,0.01,0.09,0.18,0.41] | dropped | 1 | 2 attempt(s), delivered |

## Capture v1 2xx per-event response handling

| Case | Attempts | Events per attempt | Same Request-Id | `on_error` |
|---|---:|---|---|---:|
| `200-empty-results` | 1 | [2] | yes | 0 |
| `200-explicit-ok` | 1 | [2] | yes | 0 |
| `200-partial-drop` | 1 | [2] | yes | 1 |
| `200-partial-retry-transient` | 2 | [2,1] | yes | 0 |
| `200-legacy-v0-body` | 1 | [2] | yes | 1 |

## `captureImmediate()`

| Status | Attempts | Delays (s) | Raised to caller | `on_error` |
|---|---:|---|---|---:|
| `400` | 1 | [] | none | 1 |
| `401` | 1 | [] | none | 1 |
| `404` | 4 | [0.11,0.16,0.41] | none | 1 |
| `429+Retry-After` | 4 | [2.01,2.01,2] | none | 1 |
| `503` | 4 | [0.08,0.18,0.32] | none | 1 |

## Side calls

- `remote_evaluation`: ["POST /flags/?v=4 -> 200","POST /flags/?v=4 -> 200"]
