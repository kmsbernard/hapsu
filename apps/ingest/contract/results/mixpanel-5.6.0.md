# Mixpanel Python SDK Contract & Stub Recording (`mixpanel==5.6.0`)

- **Mode**: `faults` | **Upstream**: `stub` | **Transport**: HTTPS (localhost TLS)
- **Checks**: 9 passed, 0 failed

## Recorded Payload Scenarios
- `consumer-journey`: 8 requests (/track, /track, /track, /track, /engage, /engage, /engage, /groups)
- `buffered-batch`: 2 requests (/track, /engage)

## Measured Fault & Retry Table (HTTPS, `retry_limit=4`, `backoff=0.1`)

| Case | Attempts | Delivered | Exception | Elapsed (ms) |
|---|---:|---|---|---:|
| `200-status-1` | 1 | yes | `none` | 2 |
| `200-status-0-invalid-token` | 1 | no | `MixpanelException` | 1 |
| `200-missing-status-key` | 1 | no | `KeyError` | 1 |
| `400-hapsu-body` | 1 | no | `KeyError` | 2 |
| `400-mixpanel-body` | 1 | no | `MixpanelException` | 1 |
| `401-hapsu-body` | 1 | no | `KeyError` | 2 |
| `401-mixpanel-body` | 1 | no | `MixpanelException` | 2 |
| `413-hapsu-body` | 1 | no | `KeyError` | 1 |
| `429-no-retry-after` | 1 | no | `MixpanelException` | 1 |
| `429-with-retry-after-1s` | 2 | yes | `none` | 1014 |
| `503-transient-1x` | 2 | yes | `none` | 6 |
| `503-persistent` | 5 | no | `MixpanelException` | 1431 |
| `drop-transient-1x` | 2 | yes | `none` | 11 |
| `drop-persistent` | 5 | no | `MixpanelException` | 1450 |
