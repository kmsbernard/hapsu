# React Native session, one sender

One session records one sender on one simulator or one emulator. A simulator or emulator recording counts as a device recording. Keep only the latest recording for that sender. Do not keep a second copy beside an older physical-device recording.

The human tap list in [poc/5/rn-recorder/CHECKLIST.md](../../../poc/5/rn-recorder/CHECKLIST.md) is not this procedure. Journeys for Segment, PostHog, and Mixpanel are driven inside the app. Do not tap through them. Do not use Maestro for them.

## Senders

| Protocol | Sender | Where it runs |
|---|---|---|
| segment | `rn-ios` | iOS Simulator |
| segment | `rn-android` | Android Emulator |
| segment | `rn-legacy` | Do not build it by downgrading the current sample app. See below. |
| posthog | `rn-ios` | iOS Simulator |
| posthog | `rn-android` | Android Emulator |
| mixpanel | `rn-ios` | iOS Simulator |
| mixpanel | `rn-android` | Android Emulator |
| mixpanel | `rn-js` | Simulator or emulator, with `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` |

`rn-legacy` is Segment React Native 2.20.5. The current sample app is pinned to 2.24.2. There is no legacy app variant in this kit. Do not change the pin in the sample app. Stop `BLOCKED_NEEDS_HUMAN`. The report asks the PM for a waiver because the legacy sender will not build in this app (Q4, brief amendment 15). Do not delete fixtures.

## What a device recording does not include

Do not construct these into a device recording. They stay constructed, and the waiver text is the PM's (Q2, brief amendment 15). Stop `BLOCKED_NEEDS_HUMAN` if a scenario needs one of them and no waiver is already recorded. Do not edit a manifest.

- IDFA and other ad IDs
- push tokens
- StoreKit purchases
- Play Billing purchases
- a real network-type change (airplane mode, cellular versus wifi)
- OS-level background timing

Offline and retry cases do not need a radio switch. The recorder answers planned failures and drops.

Session replay is waived (Q3). Do not record a PostHog `$snapshot` or `misc` replay payload. Do not install a replay plugin.

## Worktree

From the main checkout, after `git fetch origin main`:

```bash
git worktree add -b rec/<protocol>-<sender>-<YYYYMMDD> \
  <sibling-of-the-checkout> origin/main
```

The worktree is not inside the main checkout. On the Mac observed on 2026-12-09 the checkout is `~/Development/hapsu`; a sibling directory is the right shape. That path is an example, not a requirement. The date is the session date on the Mac.

Set `HAPSU_NO_STORED_AUTH=1` for every harness command.

## Steps

1. Run [env-check.sh](../../../poc/5/rn-recorder/agent/env-check.sh) with no flags. Follow [environment.md](./environment.md) for a required failure. Do not start a simulator while `required_ok` is false.
2. Start `caffeinate -dimsu`. Stop it when the session ends, including on a failure.
3. Boot one simulator or one headless emulator. Android: `emulator -avd <name> -no-window -no-snapshot`, then `adb wait-for-device`, then `adb reverse tcp:8787 tcp:8787`. iOS: `xcrun simctl boot <udid>`.
4. From [poc/5/rn-recorder/app](../../../poc/5/rn-recorder/app), `npx expo prebuild`, then `npx expo run:ios --device <simulator>` or `npx expo run:android`. This is a dev build, not Expo Go. The bundle id is `dev.hapsu.rnrecorder` ([poc/5/rn-recorder/app/app.json](../../../poc/5/rn-recorder/app/app.json)). For mixpanel `rn-js`, set `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` for that build.
5. `pnpm harness preflight`.
6. Record:

```bash
HAPSU_NO_STORED_AUTH=1 pnpm harness record <protocol> <sender> \
  --mode payloads --upstream stub --unattended --out <scratch>
```

`--unattended` runs `env-check.sh` first, spawns the recorder with the in-app driver, and enforces a session timeout (`--timeout SEC`, default 600s). If it exits `2` with `BLOCKED_ENV`, stop `BLOCKED_ENV` and quote the error line. Do not pass `--interactive`. Do not start [poc/5/rn-recorder/recorder/recorder.ts](../../../poc/5/rn-recorder/recorder/recorder.ts) by hand to bypass `--unattended`. Fault mode uses `--mode faults` only when the prompt for this session says so.

7. `pnpm harness verify <protocol> ingest --level 2`, then `pnpm test`. A failure is status `FAIL`. Stop. Do not edit fixtures. Do not run `pnpm harness rows update`. Do not pass `--reason`.

## Backgrounding (unverified proposal)

These commands have not been verified against a running recorder. The first session that needs a background or foreground step treats them as a proposal and checks them. Maestro is not the fallback if the check fails.

iOS, send the app to the background, then bring it back:

```bash
xcrun simctl launch booted com.apple.mobilesafari
xcrun simctl launch booted dev.hapsu.rnrecorder
```

Android:

```bash
adb shell input keyevent KEYCODE_HOME
adb shell monkey -p dev.hapsu.rnrecorder -c android.intent.category.LAUNCHER 1
```

The sample app posts React Native's AppState to `POST /_rec/appstate` on the recorder. That write shows up as an `appstate` line in the session `timeline.jsonl`. There is no GET for that route. After the background command, the new line's state is `background` or `inactive`. After the foreground command, the new line's state is `active`. If either line is missing, the proposal failed. Stop `BLOCKED_ENV`. Do not retry the same session with Maestro.

Maestro is a fallback only for a tap the in-app driver cannot make, such as a purchase modal or a permission dialog that `xcrun simctl privacy booted grant` cannot cover. The observed Mac has Maestro 2.2.0. That version is not a requirement. The check only cares that `maestro` is present, and it is optional. Segment, PostHog, and Mixpanel journeys are not this fallback.

Permission prompts: `xcrun simctl privacy booted grant <service> dev.hapsu.rnrecorder` for the service the scenario names. Do not grant contacts, photos, or location "to be safe".

Force-stop when the scenario says to restart:

```bash
xcrun simctl terminate booted dev.hapsu.rnrecorder
adb shell am force-stop dev.hapsu.rnrecorder
```

## Commit and push

Status `PASS` only after verify and `pnpm test` pass.

Stage only:

- files under `fixtures/<protocol>/<sender>/`
- calls files and rows files that belong to that sender
- lines removed from [harness/reencoded-wire.json](../../../harness/reencoded-wire.json) when those lines name a fixture this session replaced. Do not add lines. If you are not sure a line matches, leave the file unchanged and name the line in the report.
- `poc/5/rn-recorder/results/runs/<run-id>/report.md`

Do not stage a lockfile, the sample app, or anything else. If the worktree has other changes, do not commit them and do not discard them. Status `BLOCKED_NEEDS_HUMAN`, list the paths, do not push.

Before commit, scan `git diff --cached`:

- reject a private key, a bearer token, an `x-access-token`, a webhook signing secret, an API key, an email address, a phone number, or an IDFA
- the fixture keys baked into the app are synthetic and may stay: the Segment write key `FAKE_WRITE_KEY_rn`, the PostHog key that is `phc_` followed by `FAKE` repeated, and `FAKE_MIXPANEL_TOKEN_rn0000000001`
- on a hit, status `BLOCKED_CREDENTIALS`. The report names the file and the pattern. It does not quote the value. Do not hand-edit the fixture to scrub it. Do not push those files.

Then:

```bash
git push -u origin HEAD
```

That uses the Mac's existing `gh` login. Do not pass a token. Do not run `gh pr create`. Do not merge. Mul opens the pull request. The PM merges when CI is green and the diff stays inside the list above (brief amendment 15).

The report lists the branch, the sender, verify's one-line result, the files committed, and any reencoded-wire line left for Mul. No raw request bodies.

## Hung simulator

Follow the repairs in [environment.md](./environment.md). Two repairs, then `BLOCKED_ENV`. Do not use that budget on an approval stop or on `FAIL`.
