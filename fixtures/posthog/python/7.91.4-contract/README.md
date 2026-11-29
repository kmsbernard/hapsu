# posthog (Python) 7.91.4: live contract recordings

Written by the live contract suite (`pnpm --filter @hapsu/ingest contract posthog`,
`apps/ingest/contract/`), which drives the real SDK (V0 capture mode, the default) through a
recording proxy in front of the local Worker. Same file shape as `../7.91.4/` (`scenario`,
`method`, `path`, `query`, `headers`, `body` as text, `raw_body_base64` for gzip). Keys are fake:
`phc_FAKE…` project key, `phx_FAKE…` personal key. Absolute paths in `$exception` frames are
rewritten to `/repo/...` and `/home/user/...`. Host values (`$os`, `$python_version`) are those of
the recording machine.

Shapes the `7.91.4/` recordings do not cover:

- `batch-all-call-types-plain.json`: one `/batch/` request holding every capture-side call
  (capture with groups and `$session_id`, personless capture, numeric `distinct_id`, Korean and
  emoji names, `set`, `set_once`, `group_identify`, `alias`, manual `$identify`, manual `$screen`,
  `capture_exception`, and a capture inside `new_context()` with `identify_context` and `tag`).
- `ai-batch-all-call-types-plain.json`: `capture_ai("$ai_generation")`, which posts to
  `/i/v0/ai/batch/` (the AI lane), not `/batch/`.
- `remote_config.json`: `get_remote_config_payload()` with a personal key,
  `GET /api/projects/@current/feature_flags/<key>/remote_config?token=…`.

Not wired into the replay tests yet; that is a follow-up for the Worker tests' owner.
