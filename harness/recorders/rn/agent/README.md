# Mac agent scripts

Read-only environment check and a Node/pnpm bootstrap for the Mac recording agent. The procedure is [docs/runbooks/mac-recording/README.md](../../../../docs/runbooks/mac-recording/README.md). Approvals are [docs/runbooks/mac-recording/approvals.md](../../../../docs/runbooks/mac-recording/approvals.md).

| File | Role |
|---|---|
| `env-check.sh` | Read-only. Prints one JSON report. Exit 1 when a required item is missing or mismatched. |
| `bootstrap.sh` | Fixes Node to `.nvmrc` and pnpm to `packageManager`. Dry-run is the default. |
| `lib.sh` | Pin parsing shared by the two scripts. Sourcing it runs nothing. |
| `rn-drift-candidate.ts` | Copies the sample RN app into an isolated scratch directory, installs the target RN SDK version, records with `pnpm harness record --unattended`, and runs `pnpm harness drift --candidate-dir --candidate-version` without mutating `fixtures/`. |

Both scripts locate the repo from their own path. Run them from anywhere.

## env-check.sh

```bash
harness/recorders/rn/agent/env-check.sh
harness/recorders/rn/agent/env-check.sh --self-test
```

Normal mode writes a single JSON document to stdout. `required_ok` is true only when every required item is `ok`. Exit 0 in that case, exit 1 otherwise, exit 2 on a usage or pin-parse error. The item ids and which ones are required are listed in [docs/runbooks/mac-recording/environment.md](../../../../docs/runbooks/mac-recording/environment.md).

The process sets `COREPACK_ENABLE_NETWORK=0` so `pnpm -v` cannot download a missing corepack package. A non-zero `pnpm -v` is status `missing` and the detail starts with `pnpm unusable`. A version that prints but does not equal `packageManager` is `mismatch`. Node is `mismatch` when it does not match `.nvmrc` or does not satisfy `engines.node`. The engines parser accepts one bound: `>=`, `>`, or an exact version.

Git remotes are recorded as names (`git remote`), not URLs. Token-shaped text is redacted before it is written. Do not paste a report that you have not looked at; the redaction is a backstop, not a reason to commit `git remote -v`.

`--self-test` runs the check twice: once on the real `PATH`, then once with stub `xcodebuild`, `node`, and `pnpm` prepended. On Linux the host `xcodebuild` item must be `missing` and the stub must be `ok`. The stub node is a version that does not match `.nvmrc` (v22.23.0 when the pin is 24) and must be `mismatch`. The stub pnpm exits non-zero with a corepack cache error naming `pnpm@12.18.0` and must be `missing`. A second stub that prints `9.9.9` must be `mismatch`. The self-test also checks that a fake `ghs_` token does not survive redaction. Exit 0 when those assertions pass, even if `host.required_ok` is false. Exit 2 when an assertion fails. A green self-test is not a ready Mac.

## bootstrap.sh

```bash
harness/recorders/rn/agent/bootstrap.sh
harness/recorders/rn/agent/bootstrap.sh --dry-run
harness/recorders/rn/agent/bootstrap.sh --apply
```

No flags and `--dry-run` are the same: print every command, run none, exit 0. `--apply` runs them.

It will:

- use `fnm` if it is on `PATH`, otherwise `nvm` if `nvm.sh` is already installed
- `fnm install` / `nvm install` and `use` of the `.nvmrc` pin
- `corepack enable` and `corepack prepare pnpm@<packageManager version> --activate`

A Node switch always prepares pnpm afterwards, because the new Node's corepack has not activated this version yet. That prepare is also the repair when corepack cannot find the pinned pnpm in its cache.

It will not install nvm, fnm, Xcode, an Android image, Maestro, cloudflared, or CocoaPods. If neither version manager is installed, dry-run prints both command lists and says `--apply` would stop. `--apply` then exits 1 without running `corepack`. If `.nvmrc` cannot satisfy `engines.node`, the script exits 1 and installs nothing.

`--apply` is a tool install. The Mac agent runs it only after the PM's approval block is in the prompt (brief amendment 15). See [docs/runbooks/mac-recording/approvals.md](../../../../docs/runbooks/mac-recording/approvals.md). The script does not check that block and does not record it.

## rn-drift-candidate.ts

```bash
HAPSU_NO_STORED_AUTH=1 node --experimental-strip-types \
  harness/recorders/rn/agent/rn-drift-candidate.ts \
  --protocol segment --sender rn-ios --sdk-version 2.25.0 --dry-run
```

See [docs/runbooks/mac-recording/rn-drift-candidate.md](../../../../docs/runbooks/mac-recording/rn-drift-candidate.md) for the full flag reference, prerequisites, safety guarantees, and troubleshooting. Offline Vitest unit and integration tests live in `harness/test/rn-drift-candidate.test.ts` and run under `pnpm test` and CI.
