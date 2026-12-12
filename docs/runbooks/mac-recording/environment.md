# Environment

Read-only check, then repair. The check is [env-check.sh](../../../harness/recorders/rn/agent/env-check.sh). It prints one JSON report and does not install, boot, or write the repo. The exit code is 1 when a required item is `missing` or `mismatch`. `--self-test` is for CI. A passing self-test does not mean the Mac is ready. Read `required_ok` in a normal run.

Repair of Node and pnpm is [bootstrap.sh](../../../harness/recorders/rn/agent/bootstrap.sh). Dry-run is the default. `--apply` is a tool install, so it needs maintainer approval ([README.md](./README.md#stopping-and-reporting)). The script does not install nvm, fnm, Xcode, Android packages, Maestro, or cloudflared.

Every harness command in a session sets `HAPSU_NO_STORED_AUTH=1`.

## What the check records

Pins come from the repo, not from this page. Node must match `.nvmrc` (a pin of `24` matches any 24.x) and must satisfy `engines.node`. The check parses a single bound (`>=`, `>`, or an exact version). Anything else is `mismatch`. `pnpm -v` must equal the version in `packageManager`. If `pnpm -v` exits non-zero, the item is `missing` and the detail starts with `pnpm unusable`. That is usually a corepack cache miss: the pinned version is not in corepack's cache yet.

The pnpm probe runs with `COREPACK_ENABLE_NETWORK=0`, so a cache miss is reported and not downloaded. Git remote URLs are not recorded (a URL can carry a token). Token-shaped text is redacted before it enters the JSON.

Required items fail the exit code. Optional items are reported and do not.

| Id | Area | Required | Command the check runs |
|---|---|---|---|
| `sw_vers` | machine | no | `sw_vers` |
| `uname_machine` | machine | no | `uname -m` |
| `cpu_brand` | machine | no | `sysctl -n machdep.cpu.brand_string` |
| `memsize` | machine | no | `sysctl -n hw.memsize` |
| `disk_root` | machine | no | `df -h /` |
| `pmset` | machine | no | `pmset -g` |
| `console_user` | gui | on Darwin | `stat -f%Su /dev/console` |
| `xcodebuild` | xcode | yes | `xcodebuild -version` |
| `xcode_select` | xcode | yes | `xcode-select -p` |
| `simctl` | xcode | yes | `xcrun --find simctl` |
| `simctl_runtimes` | xcode | no | `xcrun simctl list runtimes` |
| `simctl_devices` | xcode | no | `xcrun simctl list devices available` |
| `xcode_sdks` | xcode | no | `xcodebuild -showsdks` |
| `pod` | ios | yes | `pod --version` |
| `ruby` | ios | no | `ruby -v` |
| `brew` | ios | no | `brew --version` |
| `java` | android | yes, presence only | `java -version` |
| `android_sdk` | android | yes | `ANDROID_HOME` or `ANDROID_SDK_ROOT` is a directory |
| `adb` | android | yes | `adb version` |
| `emulator` | android | yes | `emulator -version` |
| `emulator_avds` | android | yes | `emulator -list-avds` (empty list is `mismatch`) |
| `sdkmanager` | android | no | `sdkmanager --list_installed` |
| `avdmanager` | android | no | `avdmanager list avd` |
| `node` | node | yes | `node -v` against `.nvmrc` and `engines.node` |
| `pnpm` | node | yes | `pnpm -v` against `packageManager` |
| `npm` | node | no | `npm -v` |
| `corepack` | node | no | `corepack --version` |
| `uv` | node | no | `uv --version` |
| `python3` | node | no | `python3 --version` |
| `git` | git | yes | `git --version` |
| `playwright` | node | no | `pnpm exec playwright --version` |
| `maestro` | ui | no | `maestro --version` |
| `cloudflared` | tunnel | no | `cloudflared --version` |
| `claude` | agent | no | `claude --version` |
| `git_remote` | git | yes | `git remote` (names only) |
| `gh` | git | no | `gh auth status` (login state only) |
| `npm_registry` | network | no | `curl -sI https://registry.npmjs.org/` |

`console_user` is required on Darwin. A value of `root` or `loginwindow` is `mismatch`: no GUI user is logged in. Log in at the machine; a script cannot do it. On any other OS the item is `missing` and not required, and a recording session still stops `BLOCKED_ENV` because recordings need a Mac.

`gh` does not fail the exit code. The push step still stops `BLOCKED_ENV` when `gh` is missing or not logged in. Do not create a token and do not pass one on the command line.

An arm64 Mac (`uname -m`) needs an arm64 Android system image. The check does not enforce the image ABI. The first Android boot confirms it.

## When the check fails

If Node or pnpm is not `ok`, run bootstrap in dry-run (the default) and attach that output to the report. Do not pass `--apply` before it is approved.

If some other required item is `missing` or `mismatch` and the fix is an install or a download (Xcode runtime, system image, CocoaPods, JDK, Maestro, cloudflared), stop `BLOCKED_APPROVAL`. List each item id, the command that failed, and the expected cost (0 unless a purchase is required).

If `android_sdk` is `missing` or `mismatch` and `$HOME/Library/Android/sdk` already exists, export `ANDROID_HOME` to that directory for the session and re-run the check. That is not an install.

If the host is not Darwin, stop `BLOCKED_ENV`. Do not start an emulator here.

## Repair without an install

At most two repairs in one session, then `BLOCKED_ENV`.

- Simulator: `xcrun simctl shutdown all`, then boot the same simulator again.
- `adb`: `adb kill-server`, then `adb start-server`.
- Emulator: quit the emulator process this session started and start the same AVD again with `-no-window -no-snapshot`. Do not delete an AVD.
- Mac sleep: `caffeinate -dimsu` for the session, stopped at the end.
- SDK path: export `ANDROID_HOME` when the directory is already there.

Do not run `sdkmanager`, `xcodebuild -downloadPlatform`, or a package manager as a repair. Those are installs and need approval.

## Headless notes

- A logged-in GUI session has to be up. Check `console_user`.
- `caffeinate -dimsu` for the whole session.
- Android: `emulator -avd <name> -no-window -no-snapshot`, then `adb wait-for-device`. Pick a name from `emulator -list-avds`. Do not create an AVD without approval.
- iOS: `xcrun simctl boot <udid>` for an available simulator. Do not download a runtime without approval.
- App: Expo dev build, not Expo Go. From [harness/recorders/rn/app](../../../harness/recorders/rn/app), `npx expo prebuild`, then `npx expo run:ios --device <simulator>` or `npx expo run:android`.
- Android traffic to the recorder uses `adb reverse tcp:8787 tcp:8787`.
- A Debug simulator build is expected to need no Apple Developer account. That is an inference. If the build asks for a team or a signing identity, stop `BLOCKED_NEEDS_HUMAN`. Do not create an Apple ID or a Play Console account.
- An unattended agent needs only `xcrun simctl`, `adb`, `emulator`, `npx expo`, `pnpm`, `git`, and read-only shell. Anything wider needs approval.
