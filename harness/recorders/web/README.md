# Web SDK recording kit

Run from the Hapsu root with the workspace dependencies installed. This command installs the pinned recorder dependencies and browser engines, exercises both SDKs on three profiles, and regenerates all 12 fixtures and the recording inventory.

```sh
(source ~/.nvm/nvm.sh && nvm use && cd harness/recorders/web && npm ci --no-audit --no-fund && npm run record)
```

Replay the saved fixtures locally without starting a browser or installing the recorder.

```sh
pnpm --filter @hapsu/ingest exec vitest run test/shell/recorded-web.test.ts
```

The pins are `posthog-js@1.467.3`, `@segment/analytics-next@1.84.4` and `playwright@1.65.1`. The desktop and Pixel 7 profiles use Chromium 159.0.8154.6. The iPhone 15 profile uses WebKit 27.2. The engines execute the published npm bundles. **The mobile profiles are emulated. These recordings do not establish real Mobile Safari or Android Chrome device behavior.** Playwright supplies the user agent, screen and device parameters. The recorder sets locale to en-US and timezone to UTC.

## Capture

1. No fixed ports are needed: the site, referring origin, collector, and external-network guard all bind port 0 on loopback.
2. Run the recording command (defaults to a temporary scratch directory; pass `--write-committed` to write Format 2 files directly under `fixtures/<protocol>/web/<version>/recorded/`). Each profile starts fresh browser contexts for direct, tagged campaign and cross-origin arrivals. The campaign visit identifies a user to expose first-touch attributes. The cross-origin visit follows an actual hyperlink, pushes a new history entry, calls the SDK's page method, tracks before identify, identifies, groups, tracks again and follows an actual link to a second document. The SPA call gives Segment an explicit name. A separate fresh PostHog context exercises the automatic initial pageview with no application capture call. Each action waits for its event at the collector.
3. Run the replay command or `pnpm check`. The fixtures store ten common event checkpoints per mode/profile, the additional automatic PostHog checkpoint, startup calls, flag requests and browser preflights. Auxiliary timing can change between recordings. UUIDs, SDK timestamps and compressed bytes also change.

The SDKs use synthetic keys already present in the Worker test bindings. Both configuration and event traffic go to the local collector. The collector returns the minimal settings and remote config used by the Worker, disables remote features, accepts uploads and allows CORS so the SDKs can finish. On Segment the harness supplies the destination's `apiKey` as well as the loader's `writeKey`, since the local settings response is empty under `Segment.io`. PostHog pageviews are explicit except in the automatic checkpoint. Click autocapture and pageleave are disabled so each action can be identified. Its bot filter is disabled because it recognizes Playwright, and its default batching timer is shortened. PostHog still tags the emulated browser as a bot.

The recorder also exercises opt-in configurations for the existing batch routes. Segment selects `deliveryStrategy.strategy = "batching"`. PostHog sets the pinned instance's `analyticsDefaultEndpoint` field to `"/batch/"` before the first explicit capture and sets `disable_compression: true` at init. Endpoint field assignment is a version-specific diagnostic, outside the normal initialization options. The default runs apply neither override. [Client configuration](./client.js)

The recording fails on attempted external traffic. The browser uses a rejecting loopback proxy, a content security policy, passive request observation and blocked service workers. Passive observation preserves native CORS preflights. Only an explicit allowlist of headers is saved, excluding cookies. The server captures body bytes before decoding them and keeps the original base64 side by side with decoded JSON. The independent page URL, browser referrer and document title are stored outside the SDK payload under `pages`.

## Cookieless mode recording (#252)

A separate script records posthog-js `cookieless_mode` traffic with the current SDK, pinned as the `posthog-js-current` alias (`posthog-js@1.458.9`) so the cookieless fixtures stay on 1.458.9 independently of the main `posthog-js` pin.

```sh
(source ~/.nvm/nvm.sh && nvm use && cd harness/recorders/web && npm ci --no-audit --no-fund && npm run record:cookieless)
```

It uses Desktop Chrome only and the same loopback collector, guard proxy and content security policy as the journey recorder. Five scenarios each start a fresh context: `cookieless_mode: "always"`, and `"on_reject"` with consent pending, after `opt_in_capturing()`, after `opt_out_capturing()`, and switching between them. Each scenario calls pageview, track and, where relevant, identify and alias. The output is one Format 2 file per request under [fixtures/posthog/web/1.458.9/recorded-cookieless/](../../../fixtures/posthog/web/1.458.9/recorded-cookieless/), plus `<scenario>.meta.json` with the step that produced each request and the SDK identity and browser storage after each step. There is no `calls.json`, because these scenarios test consent and not the call-fact journey. The [characterisation test](../../../apps/ingest/test/shell/posthog-cookieless.characterisation.test.ts) replays them through the Worker and pins what Hapsu stores today.

## No-storage modes recording (#252)

A third script records the SDK modes that keep no client state, with the current releases of each SDK (mixpanel-browser 2.87.0, @segment/analytics-next 1.84.4, posthog-js 1.458.9 as `posthog-js-current`).

```sh
(source ~/.nvm/nvm.sh && nvm use && cd harness/recorders/web && npm ci --no-audit --no-fund && npm run record:no-storage)
```

It uses the same Desktop Chrome setup, loopback collector, guard proxy and content security policy. Four scenarios each start a fresh context: mixpanel-browser `consent_mode: 'exempt'` (autocapture page views, clicks, scrolls and page exits, an SPA navigation and two reloads before consent, then `opt_in_tracking()`, a track and a reload), mixpanel-browser `disable_persistence: true`, @segment/analytics-next `disableClientPersistence: true`, and posthog-js `persistence: 'memory'` (each a page view and a track, a reload, and both again). The output is one Format 2 file per request under `fixtures/<protocol>/web/<version>/recorded-no-storage/`, plus `<scenario>.meta.json` with the step of each request and the browser storage after each step. A Mixpanel request whose event has no `distinct_id`, `$user_id`, `$identified_id` or `$device_id` declares `expect.rejected: ["mixpanel.missing_distinct_id"]`, which is what Hapsu answers today. The [characterisation test](../../../apps/ingest/test/shell/no-storage.characterisation.test.ts) replays them through the Worker.

## Output

- Format 2 fixture directories under [fixtures/posthog/web/1.467.3/recorded/](../../../fixtures/posthog/web/1.467.3/recorded/) (and the earlier `1.462.0/recorded/` and `1.455.4/recorded/`) and [fixtures/segment/web/1.84.4/recorded/](../../../fixtures/segment/web/1.84.4/recorded/) hold one Format 2 JSON per request (`<scenario>-<seq>.json`), sibling `<scenario>.calls.json` (on fresh recordings), and `<scenario>.meta.json` (captured `pages` DOM locations and per-request `checkpoints`).
- [Replay suite](../../../apps/ingest/test/shell/recorded-web.test.ts) submits every captured request to `SELF.fetch`, exactly as the browser sent it, and inspects rows from the fake Pipelines bindings. (When the recording was made the Worker rejected the default event routes and the suite used a rewritten probe for them; it now accepts them, so every request is replayed unchanged.)
- [Findings and field evidence](https://github.com/kmsbernard/hapsu/blob/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc/5/web-recorder/report.md) give the compatibility and freeze decisions. [Recording inventory](https://github.com/kmsbernard/hapsu/blob/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc/5/web-recorder/report.json) lists engine versions, request totals, routes and scenario coverage per fixture.
