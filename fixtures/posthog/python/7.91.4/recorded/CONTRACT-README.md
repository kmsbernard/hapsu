# posthog (Python) 7.91.4: contract recordings

Recorded by the Python contract suite (`pnpm harness record posthog python --mode payloads --upstream stub`,
`apps/ingest/contract/sdk/posthog_contract.py`) driving the real SDK (V0 capture mode, the default)
through the manifest stub proxy in Format 2 (`format: 2`, `sender`, `received_at`, `request`,
`response`) with original wire bytes. Keys are fake: `phc_FAKE…` project key, `phx_FAKE…` personal
key. Absolute paths in `$exception` frames are rewritten to `/repo/...` and `/home/user/...`. Host
values (`$os`, `$python_version`) are those of the recording machine.

Scenarios:

- `all-call-types-01.json` + `all-call-types.calls.json`: all-call-types Format 2 journey with
  `hapsu_step` markers (`track`, `identify`, `screen`, `group`, `alias`).
- `batch-all-call-types-plain-01.json`: one `/batch/` request holding every capture-side call
  (capture with groups and `$session_id`, personless capture, numeric `distinct_id`, Korean and
  emoji names, `set`, `set_once`, `group_identify`, `alias`, manual `$identify`, manual `$screen`,
  `capture_exception`, and a capture inside `new_context()` with `identify_context` and `tag`).
- `ai-batch-all-call-types-plain-01.json`: `capture_ai("$ai_generation")`, which posts to
  `/i/v0/ai/batch/` (the AI lane), not `/batch/`.
- `remote-evaluation-flags-01.json` / `remote-evaluation-batch-01.json`: remote flag evaluation
  (`POST /flags/?v=4`) and the subsequent `$feature_flag_called` + `checkout_viewed` batch.
- `local-evaluation-flags-01.json` / `local-evaluation-batch-01.json`: local-evaluation fallback
  (`POST /flags/?v=4`) and `$feature_flag_called` batch.
- Retained original-wire captures: `capture_gzip-1.json` (gzip + future-timestamp reset),
  `local_evaluation-1.json` (`GET /flags/definitions`), and `remote_config.json`
  (`GET /api/projects/@current/feature_flags/new-checkout/remote_config`).

Replayed on every commit by `apps/ingest/test/harness-replay.test.ts` (Layer 1 invariants,
Layer 2 call facts, and Layer 3 golden rows).
