# React Native session, one sender

One session records one sender on one simulator or one emulator. A simulator or emulator recording counts as a device recording. Keep only the latest recording for that sender. Do not keep a second copy beside an older physical-device recording.

The human tap list in [harness/recorders/rn/CHECKLIST.md](../../../harness/recorders/rn/CHECKLIST.md) is not this procedure. Journeys for Segment, PostHog, and Mixpanel are driven inside the app. Do not tap through them. Do not use Maestro for them.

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

`rn-legacy` is Segment React Native 2.20.5. The current sample app is pinned to 2.24.2. Do not change the pin in the sample app. iOS: build the app from [app/variants/segment-legacy](../../../harness/recorders/rn/app/variants/segment-legacy/README.md) in a copy outside the worktree and record `startup` and `baseline-segment` with `pnpm harness record segment rn-legacy`; captures land in `fixtures/segment/rn-legacy/2.20.5/recorded-ios/`. Android: 2.20.5's native module does not compile on React Native 0.88 (see that README). Stop `BLOCKED_NEEDS_HUMAN`. The report asks the PM for a waiver or for a sample app on an older React Native (Q4, brief amendment 15). Do not delete `batch-android`.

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

1. Run [env-check.sh](../../../harness/recorders/rn/agent/env-check.sh) with no flags. Follow [environment.md](./environment.md) for a required failure. Do not start a simulator while `required_ok` is false.
2. Start `caffeinate -dimsu`. Stop it when the session ends, including on a failure.
3. Boot one simulator or one headless emulator. Android: `emulator -avd <name> -no-window -no-snapshot`, then `adb wait-for-device`, then `adb reverse tcp:8787 tcp:8787`. iOS: `xcrun simctl boot <udid>`.
4. `pnpm harness preflight`.
5. Start the unattended recorder first so the scenario is already active before the app connects:

```bash
HAPSU_NO_STORED_AUTH=1 pnpm harness record <protocol> <sender> \
  --mode payloads --upstream stub --unattended [--scenario <id>] --out <scratch>
```

`--unattended` runs `env-check.sh` first, starts [harness/recorders/rn/recorder/recorder.ts](../../../harness/recorders/rn/recorder/recorder.ts) with `--unattended --fail-closed-keys` (auto-starting `--scenario <id>` or the protocol's default scenario for `--mode`, failing fast with exit `2` / `BLOCKED_ENV` before listening if no compatible scenario exists in `scenarios.json`, and shutting down with exit `0` only after saving when the in-app driver posts `driver-finished` / `h3-driver-finished`), and enforces a session timeout (`--timeout SEC`, default 600s). Fault mode uses `--mode faults` only when the prompt for this session says so.
   - If the CLI exits `2` with `BLOCKED_ENV` naming a missing or mismatched required tool whose fix requires installing or downloading software (or running `bootstrap.sh --apply`), stop and escalate as `BLOCKED_APPROVAL` per [approvals.md](./approvals.md) and [environment.md](./environment.md) — do not install anything without approval.
   - For any other CLI `BLOCKED_ENV` exit (non-macOS host, no GUI `console_user`, session timeout / hung simulator after two repairs), stop `BLOCKED_ENV` and quote the error line.
   - Do not pass `--interactive`, and do not start [harness/recorders/rn/recorder/recorder.ts](../../../harness/recorders/rn/recorder/recorder.ts) by hand to bypass `--unattended`.

6. While the unattended recorder is listening, build and launch the Expo dev build from [harness/recorders/rn/app](../../../harness/recorders/rn/app) with the in-app driver enabled (`EXPO_PUBLIC_HAPSU_DRIVE=1`, or `EXPO_PUBLIC_HAPSU_DRIVE_H3=1` for Mixpanel `baseline-mixpanel`; add `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` for Mixpanel `rn-js`): `npx expo prebuild`, then `EXPO_PUBLIC_HAPSU_DRIVE=1 npx expo run:ios --device <simulator>` or `EXPO_PUBLIC_HAPSU_DRIVE=1 npx expo run:android`. This is a dev build, not Expo Go. The bundle id is `dev.hapsu.rnrecorder` ([harness/recorders/rn/app/app.json](../../../harness/recorders/rn/app/app.json)). Once the in-app driver completes the active scenario and posts `driver-finished` (or `h3-driver-finished`), the recorder saves the session and exits `0`; if the app hangs past `--timeout`, the CLI terminates the recorder process group cleanly and exits `2` with `BLOCKED_ENV`.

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
- `harness/recorders/rn/results/runs/<run-id>/report.md`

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
