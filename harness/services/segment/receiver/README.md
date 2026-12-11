# Segment H13 Read-Back Receiver Worker

Standing lightweight Cloudflare Worker that receives forwarded Segment **Webhooks (Actions)** events from `segment/scratch` and exposes a Bearer-authenticated read-back endpoint for `pnpm harness verify segment ingest --level 3` (Check A).

- **Approved standing instance:** `hapsu-seg-rx-f62435` (pinned in `wrangler.jsonc`). Do **not** deploy a second standing Worker unless retiring and replacing `hapsu-seg-rx-f62435`.
- **Why standing?** Segment Free has no Export API and no Public API, so the destination URL must be registered once in the Segment UI.
- **Cost & privacy:** Pure serverless (0 requests when idle = $0), SQLite Durable Object with alarm-driven 24-hour idle TTL expiry and a 5,000-row post-insert cap. Only the minimal allowlisted Check A fields (`type`, `event`, `messageId`, `userId`, `anonymousId`, `timestamp`, `originalTimestamp`, `receivedAt`) of synthetic events carrying `hapsu_harness_run_id` are stored.
- **Pinned approved name:** `wrangler.jsonc` pins `"name": "hapsu-seg-rx-f62435"` so running `wrangler deploy` without `--name` can never create an unapproved Worker name.

## Updating the Existing Approved Instance (`hapsu-seg-rx-f62435`)

To deploy code updates without changing existing secrets or the Segment UI configuration:

```bash
pnpm exec wrangler deploy \
  --config harness/services/segment/receiver/wrangler.jsonc \
  --name hapsu-seg-rx-f62435 \
  --keep-vars
```

## Fresh Provisioning (Only If Retiring & Replacing `hapsu-seg-rx-f62435`)

### 1. Generate Secrets & Deploy Worker

```bash
# Pick a unique 6-char suffix (lowercase alphanumeric)
WORKER_NAME="hapsu-seg-rx-$(openssl rand -hex 3)"
echo "Worker name: $WORKER_NAME"

# Generate both secrets into a temporary 0600 JSON file and deploy atomically
# (keep SEGMENT_WEBHOOK_SECRET for step 2 and RECEIVER_READ_TOKEN for step 3; never commit either)
WEBHOOK_SECRET="$(openssl rand -hex 32)"
READ_TOKEN="$(openssl rand -hex 32)"
SECRETS_TMP="$(mktemp)"
chmod 600 "$SECRETS_TMP"
printf '{"SEGMENT_WEBHOOK_SECRET":"%s","RECEIVER_READ_TOKEN":"%s"}\n' \
  "$WEBHOOK_SECRET" "$READ_TOKEN" > "$SECRETS_TMP"

pnpm exec wrangler deploy \
  --config harness/services/segment/receiver/wrangler.jsonc \
  --name "$WORKER_NAME" \
  --secrets-file "$SECRETS_TMP"
rm -f "$SECRETS_TMP"
```

Update the pinned name in `wrangler.jsonc` and your local protected list (`protected-instances.json` or `HAPSU_PROTECTED_INSTANCES`), then verify health:

```bash
curl -fsS "https://${WORKER_NAME}.<your-subdomain>.workers.dev/healthz"
```

### 2. Connect Segment Webhooks (Actions) on `segment/scratch`

In Twilio Segment UI for the **`segment/scratch`** source (never `seeded`):

1. Add Destination → **Webhooks (Actions)**.
2. **Settings → Advanced Settings → Shared Secret**: paste `SEGMENT_WEBHOOK_SECRET`.
3. **Mappings → New Mapping → Send**:
   - **Trigger:** match all probe event types (`type = "track" or type = "identify" or type = "page" or type = "screen" or type = "group" or type = "alias"`).
   - **URL:** `https://${WORKER_NAME}.<your-subdomain>.workers.dev/ingest`
   - **Method:** `POST`
   - **Data:** leave default (raw Segment event JSON).
4. Enable the mapping and the destination. (Segment's "Send Test Event" button returns `200 {"ok":true,"stored":0,"ignored":1}` because test events do not carry `hapsu_harness_run_id`.)

### 3. Configure Harness State Directory (`~/.local/state/hapsu-harness/`)

1. In `projects.json`, set `export_host` (HTTPS origin only) on the `segment` `scratch` entry:
   ```json
   {
     "service": "segment",
     "role": "scratch",
     "host": "https://api.segment.io",
     "export_host": "https://hapsu-seg-rx-<6chars>.<your-subdomain>.workers.dev",
     "project_id": "<SEGMENT_SCRATCH_SOURCE_ID>"
   }
   ```
2. In `credentials.env` (mode `0600`), add:
   ```bash
   HAPSU_HARNESS_SEGMENT_SCRATCH_RECEIVER_TOKEN=<RECEIVER_READ_TOKEN>
   ```
3. Run preflight and live Check A:
   ```bash
   HAPSU_NO_STORED_AUTH=1 pnpm harness preflight
   HAPSU_NO_STORED_AUTH=1 pnpm harness verify segment ingest --level 3 --mode diff
   ```

## Teardown (If Retired Later)

1. Disable/delete the Webhooks (Actions) destination in Segment UI.
2. Delete the Worker (automatically removes its embedded SQLite Durable Object):
   ```bash
   pnpm exec wrangler delete --name hapsu-seg-rx-f62435
   ```
