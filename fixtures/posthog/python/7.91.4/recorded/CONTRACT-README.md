# posthog (Python) 7.91.4: live contract recordings

Originally recorded by the live contract suite (`pnpm harness record posthog python`,
`apps/ingest/contract/`) driving the real SDK (V0 capture mode, the default) through a recording
proxy in front of the local Worker, and now stored in Format 2 (`format: 2`, `sender`,
`received_at`, `request`, `response`) alongside the archived 7.91.4 captures in this directory.
Keys are fake: `phc_FAKE…` project key, `phx_FAKE…` personal key. Absolute paths in `$exception`
frames are rewritten to `/repo/...` and `/home/user/...`. Host values (`$os`, `$python_version`)
are those of the recording machine.

Shapes beyond the archived 7.91.4 files:

- `batch-all-call-types-plain.json`: one `/batch/` request holding every capture-side call
  (capture with groups and `$session_id`, personless capture, numeric `distinct_id`, Korean and
  emoji names, `set`, `set_once`, `group_identify`, `alias`, manual `$identify`, manual `$screen`,
  `capture_exception`, and a capture inside `new_context()` with `identify_context` and `tag`).
- `ai-batch-all-call-types-plain.json`: `capture_ai("$ai_generation")`, which posts to
  `/i/v0/ai/batch/` (the AI lane), not `/batch/`.
- `remote_config.json`: `get_remote_config_payload()` with a personal key,
  `GET /api/projects/@current/feature_flags/<key>/remote_config?token=…`.

Replayed on every commit by `apps/ingest/test/harness-replay.test.ts` (Layer 1 invariants and
Layer 3 golden rows).
