# Release Runbook

> **Maintainer runbook:** For publishing the `@hapsu/cli` npm package and `hapsu-jobs` container image. Self-hosters do not need this file — see [Getting Started](./guides/getting-started.md).
> **Status:** Pre-release (`v0.1.0-rc.1` published via OIDC on 2026-12-10; `packages/cli/package.json` bumped to `0.1.0-rc.2` on `main` for the `v0.1.0-rc.2` prerelease, whose tag the maintainer pushes after the bump merges; `v0.1.0` GA pending). G1 and G2 (stream schema & error-response policy freeze) are done (G2 closed 2026-12-09, recorded in [`docs/gates.json`](gates.json)). Stable `v0.1.0` publishing happens only after **M3 fresh-account verification and human approval** ([#107](https://github.com/kmsbernard/hapsu/issues/107)).
> **Workflow:** `Release` ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) · **Work tracking:** [issue tracking](issue-tracking.md)

This runbook defines how to validate and publish the two Hapsu v0 release artifacts (**`hapsu-jobs` container image** and **npm `@hapsu/cli` package**, which installs the `hapsu` command) and run the final fresh-account verification.

---

## Quick Summary (TL;DR)

- **Dry-run check only (no publishing):**
  ```bash
  gh workflow run release.yml
  ```
- **One-time setup (details in Section 2):**
  1. Make the GitHub repository **Public** (required by `npm --provenance`)
  2. Create the public Docker Hub repository (`kmsbernard/hapsu-jobs`), enable immutable tags, and issue a PAT
  3. Create the GitHub `release` Environment (required reviewers, tag pattern `v*.*.*`, `vars.DOCKERHUB_USERNAME`, `secrets.DOCKERHUB_TOKEN`)
  4. Locally bootstrap-publish the first RC once → link **Trusted Publisher (OIDC)** on npmjs.com (`release.yml` / `release` environment, with **Direct publishing (`npm publish`)** and **Allow npm dist-tag** enabled in the npmjs.com UI)
- **Every release (details in Section 5):**
  1. Bump `version` in `packages/cli/package.json` (on the first release, also remove `private: true`; `repository`, `homepage`, `bugs`, and `keywords` are already set) and merge to `main` *(the image tag tracks this version automatically—do not edit `pyproject.toml`)*
  2. Push the tag:
     ```bash
     git checkout main && git pull --ff-only
     git tag -a v0.1.0 -m "Release v0.1.0"   # RCs use v0.1.0-rc.N, e.g. v0.1.0-rc.3 (npm `next`, and `latest` until GA: Section 2.4)
     git push origin v0.1.0
     ```
  3. In GitHub Actions, after `prepare` → `ci` → `package` → `image` pass, **approve the `release` Environment once** → Docker Hub push, anonymous public pull check, npm OIDC publish, and GitHub Release creation complete automatically.
  4. Edit the GitHub Release notes so they state what changed since the previous release (Section 5.1).

---

## 1. Release Pipeline and Key Design Decisions

```text
push tag (v*.*.*)  ──► publish mode
workflow_dispatch  ──► always dry-run rehearsal (no publish)
   │
   ▼
[prepare] ─── verify public repo, private flag, repository field, version, main ancestry
   │
   ▼
[ci] ──────── reuse .github/workflows/ci.yml (workflow_call)
   │
   ▼
[package] ─── pnpm pack → read jobsImage from package-manifest.json → clean out-of-repo install check
   │
   ▼
[image] ───── local linux/amd64 build · uid=10001 · CLI/PyIceberg smoke test
   │ (tag push && 1 human approval on GitHub Environment `release`)
   ▼
[publish] ─── push linux/amd64 to Docker Hub → docker logout & anonymous public pull check
              → publish the exact verified .tgz via npm OIDC Trusted Publishing (--access public --provenance)
   │
   ▼
[github-release] ─── create GitHub Release (--generate-notes + install/upgrade commands + digest)
```

Job dependencies (`needs:` in `release.yml`): `ci` ← `prepare`; `package` ← `prepare`, `ci`; `image` ← `prepare`, `ci`, `package`; `publish` ← `prepare`, `image`, `package`; `github-release` ← `prepare`, `package`, `publish`. `image` waits for `package` because it builds from the Node stager bundle (`hapsu-jobs-stage-bundle`) that `package` builds and uploads. `publish` and `github-release` run only on a tag push.

### Key Design Decisions

| Decision | Rationale |
|---|---|
| **Docker Hub (`docker.io`) over GHCR** | Among external registries, Cloudflare Containers natively supports pulling only from **Docker Hub (`docker.io`)**, Amazon ECR, and GAR—direct pulls from `ghcr.io` are unsupported (verified in `wrangler` `ExternalRegistryKind`). |
| **Single source of truth** | Version lives solely in `packages/cli/package.json` and the image name solely in `packages/cli/build.mjs`. The workflow reads `jobsImage` from `dist/package-manifest.json` produced by `pnpm pack`, avoiding naming drift or duplicate regexes. `apps/jobs/container/pyproject.toml` is not synced separately since the image tag is the version (avoiding `uv.lock` churn). |
| **Docker Buildx `provenance: false`, `sbom: false`** | Keeps a single `linux/amd64` manifest and avoids OCI Image Index wrapper compatibility issues at runtime. |
| **Anonymous public check (`imagetools inspect` after `docker logout`)** | Checking while logged in would silently pass even if the Docker Hub repo were accidentally private, breaking user `hapsu init`. Verify anonymous public pullability before publishing to npm. |
| **Single `publish` job + 1 approval + SHA-pinned actions** | Combining Docker push and npm publish into one `environment: release` job requires only one human approval and makes switching to digest pinning (`@sha256:`) in v1 a step-order change. All GitHub Actions are pinned by commit SHA to protect `id-token: write`. |
| **`pnpm pack` → `npm publish <tgz> --access public --provenance`** | Publishes the exact byte-for-byte `.tgz` that was tested, and omits `registry-url` on `actions/setup-node` so an empty `_authToken=` in `.npmrc` does not block OIDC Trusted Publishing. No `NPM_TOKEN` fallback path—OIDC only. The `[package]` clean-install check should verify both a normal install (`@napi-rs/keyring` loads cleanly) and `--omit=optional` (`hapsu --version` and env-token commands still work). |
| **Single publish trigger** | Only tag pushes (`v*.*.*`) publish; `workflow_dispatch` is always a `dry-run`. |

---

## 2. One-Time Setup (Human Tasks, Before M3)

### 2.1 Make the GitHub Repository Public (Required)
- If the repository is **Private**, `npm --provenance` will be rejected. Switch the repository to **Public** before the first M3 publish (the `prepare` job automatically blocks private repos).
- Right after switching to Public, enable and verify **Private vulnerability reporting** (Settings > Code security > Private vulnerability reporting), so the `SECURITY.md` link `https://github.com/kmsbernard/hapsu/security/advisories/new` opens a report form.

### 2.2 Docker Hub Setup
1. Create the publishing namespace on Docker Hub (`kmsbernard`) and a **public** repository named `hapsu-jobs`.
2. **Enable Immutable Tags (recommended)**: Because npm packages reference `:<version>` tags, enable immutable tags (or enforce a team rule) in Docker Hub repo settings to prevent overwriting published version tags.
3. The default image is `docker.io/kmsbernard/hapsu-jobs:<version>`. If the namespace ever changes, update it in `packages/cli/build.mjs` (and `packages/cli/test/package-source.test.ts`) first.
4. Create a Docker Hub Access Token (PAT) scoped only to write `kmsbernard/hapsu-jobs`, and add it to the GitHub **`release` Environment**:
   - **Environment Variable (`vars`):** `DOCKERHUB_USERNAME` *(must be in `vars`, not `secrets`, so matching namespace strings do not mask job outputs)*
   - **Environment Secret (`secrets`):** `DOCKERHUB_TOKEN`

### 2.3 GitHub `release` Environment, Branch Protection, and Tag Protection
1. Create the `release` environment under **Settings > Environments > New environment**.
2. Add human release approvers under **Required reviewers**.
3. Under **Deployment branches and tags**, choose `Selected branches and tags` and allow only the tag pattern `v*.*.*`.
4. Under **Settings > Rules > Rulesets**, configure both repository rulesets:
   - **`Protect main`** (`refs/heads/main`, active): enforce for admins as well (`bypass_actors: []`), block deletion and non-fast-forward (force push), and require the GitHub Actions `check` status check (`strict` / up-to-date branch required). Keep required PR review count unset so single-owner merges work cleanly once `check` passes and independent review is recorded.
   - **`Protect release tags (v*.*.*)`** (`refs/tags/v*.*.*`, active): restrict creation, update, and deletion of `v*.*.*` tags, allowing bypass only for the Repository Admin role.

### 2.4 Bootstrap npm `@hapsu/cli` and Configure Trusted Publisher (OIDC)
> npm Trusted Publishers (OIDC) can only be configured **after the package has been published to npmjs.com at least once**.

The package is scoped because the npm registry rejected the unscoped name `hapsu` (`403 Forbidden - Package name too similar to existing packages hapi,has`). It belongs to the free public npm organization `hapsu`; the account that publishes must be a member with publish rights. Scoped packages default to restricted access, so `publishConfig.access` is `public` in `packages/cli/package.json` and every publish command also passes `--access public`.

1. **One-time local bootstrap publish** (e.g., `0.1.0-rc.0`, `--tag next`):
   ```bash
   # After removing private and setting version in packages/cli/package.json
   pnpm --filter @hapsu/cli pack --pack-destination /tmp/hapsu-bootstrap
   npm login
   npm publish /tmp/hapsu-bootstrap/hapsu-cli-0.1.0-rc.0.tgz --access public --tag next
   ```
   *(Publish a minimal stub or the first RC once locally. Never store a long-lived `NPM_TOKEN` in CI.)*
   - This local publish does not push a container image: only a `v*.*.*` tag does. `docker.io/kmsbernard/hapsu-jobs:0.1.0-rc.0` therefore does not exist, and `@hapsu/cli@0.1.0-rc.0` exists only to create the npm package. Do not run `init` or `upgrade --source package` with it unless `HAPSU_JOBS_IMAGE` points to a published image.
   - **First-publish `latest` dist-tag quirk:** On a brand-new npm package's initial `--tag next` bootstrap publish (`0.1.0-rc.0`), npm also assigns `latest` to that first version (`npm dist-tag ls @hapsu/cli` will show both `latest` and `next` pointing to `0.1.0-rc.0`). Later `--tag next` publishes advance only `next`: the `0.1.0-rc.1` and `0.1.0-rc.2` releases left `latest` on `0.1.0-rc.0`, so an untagged `npx @hapsu/cli` installed the oldest prerelease. After the rc.2 release the owner moved `latest` to `0.1.0-rc.2` by hand (2026-12-12), so `latest` and `next` both point at `0.1.0-rc.2` before rc.3.
   - **What is decided for `0.1.0-rc.3`** (owner decision, 2026-12-12, [#256](https://github.com/kmsbernard/hapsu/issues/256)): `latest` moves to `0.1.0-rc.3` with the rc.3 release. If the `release.yml` rule below is not on `main` when `v0.1.0-rc.3` is tagged, the maintainer moves it after the release with the guarded recovery command below. Superseded prereleases (`0.1.0-rc.0` to `0.1.0-rc.2`) are not deprecated.
   - **Rule from then on: `latest` follows `next` until GA.** For a prerelease tag, `release.yml` decides from the npm registry, never from a switch (`packages/checks/src/release-dist-tags.ts`):

     | Version being released | Registry | Dist-tags pointed at it |
     | --- | --- | --- |
     | prerelease (e.g. `0.1.0-rc.4`) | no stable version yet (`0.0.0-stage` and every `-rc.N` are prereleases) | `next` (by `npm publish --tag next`), then `latest` (by `npm dist-tag add`) |
     | prerelease | `latest` already on a higher version | `next` only (`latest` never moves backwards) |
     | prerelease | incomplete or inconsistent registry data (no versions, an invalid version, no `latest`, `latest` not listed, package not found) | none: `prepare` fails, or the `latest` step stops without writing |
     | prerelease (e.g. `0.1.1-rc.0`) | any stable version exists | `next` only: GA and later stable releases own `latest` |
     | stable (e.g. `0.1.0`) | any | `latest` (by `npm publish --tag latest`) |

     How it runs:
     - `prepare` makes the decision (dry runs included) and writes it to its Job Summary. A stable version is decided without reading the registry. For a prerelease that will move `latest`, `prepare` also sets up the pinned Node (`PROMOTION_NODE_VERSION` in `release.yml`, `24.23.0` with npm 11.21.3) and checks that its npm can use OIDC for `npm dist-tag` (11.21.0+ on 11, 12.2.0+ on 12), so a dry run catches an unsupported npm.
     - The `publish` job runs one at a time for the whole package, across tags (concurrency group `release-npm-hapsu-cli`). It repeats the npm check before pushing anything. After `npm publish`, it runs `release-dist-tags.ts promote` with the same OIDC credential in the same `release`-approved job. Before every attempt it reads the registry again, waits until the new version is listed, and stops without writing on a stable version, a higher `latest`, or incomplete data. A permission error (401, 403, ENEEDAUTH) stops at once. Indexing delays and other errors are retried, within an 8-minute deadline inside a 12-minute step timeout.
     - At the end it reconciles the final registry state and reports one of: `moved` (confirmed on the registry), `already` (`latest` already pointed at the version, nothing written), `not-moved` (with the phase that stopped it), or `unknown` (an attempt ran and the final state could not be read). The `publish` summary and the GitHub Release state the result. A policy stop (stable or higher `latest`) is not a failure. Anything else leaves the package published under `next`, creates the GitHub Release with the result, and then fails the run.
     - **Recovery after a failed `latest` step.** Fix the cause first, usually **Allow npm dist-tag** in step 2. Then, logged in to npm as a publisher (`npm login`), with npm 11.21.0 or later, run the guarded command from a checkout of `main`:
       ```bash
       node --experimental-strip-types packages/checks/src/release-dist-tags.ts promote --version <version>
       ```
       It runs the same checks as the workflow: it reads the registry fresh, refuses if any stable version exists or `latest` is already higher, and confirms the result. Running it again once `latest` is set reports `already` and writes nothing. Never run a bare `npm dist-tag add … latest`: after GA it would displace the stable release. Do not re-run the `publish` job, because the image tag and npm version already exist. "Re-run failed jobs" re-runs only `github-release`, which leaves an existing release and its notes unchanged and fails again with the original result. If the GitHub Release notes should show the recovered state, edit them by hand.

2. **Configure Trusted Publisher with Direct publishing (`npm publish`) enabled (CRITICAL):**

   > [!IMPORTANT]
   > **npm Trusted Publishers created after September 2026 default to `stage publish` only.** Without enabling direct publishing, `npm publish` in GitHub Actions fails with:
   >
   > ```text
   > 403 Forbidden - PUT https://registry.npmjs.org/@hapsu%2fcli - OIDC permission denied for this action
   > ```
   >
   > even after OIDC token exchange and Sigstore provenance signing succeed.

   - **Option A — npmjs.com UI** (<https://www.npmjs.com/package/@hapsu/cli/access> > Trusted Publisher > GitHub Actions):
     - **Organization / User:** GitHub owner (e.g., `kmsbernard` or `hapsu-dev` if transferred)
     - **Repository:** `hapsu` *(the GitHub repository name, not the npm package name)*
     - **Workflow filename:** `release.yml`
     - **Environment name:** `release`
     - **Publishing permissions:** Enable **Direct publishing (`npm publish`)** (not `stage publish` only).
     - **Allow npm dist-tag:** Enable it, so the `latest` rule above can run `npm dist-tag add` through OIDC. It is off by default, and publish permission does not grant it ([npm trusted publishing docs](https://docs.npmjs.com/trusted-publishers)). OIDC for `npm dist-tag` needs npm CLI 11.21.0 or later (12.2.0 on npm 12); the workflow checks its npm before pushing anything.
   - **Option B — npm CLI (`npm >= 11.15.0`)** (to inspect an existing Trusted Publisher, revoke a stage-only entry, or configure with `--allow-publish`):
     ```bash
     npm trust list @hapsu/cli
     npm trust revoke --id <id> @hapsu/cli
     npm trust github @hapsu/cli --repo <owner>/<repo> --file release.yml --env release --allow-publish --allow-stage-publish --yes
     ```
     `npm trust` 11.21.3 has no flag for **Allow npm dist-tag**. After creating an entry with Option B, enable that setting in the UI (Option A).
3. Every subsequent RC and stable release publishes strictly via GitHub Actions OIDC + Sigstore provenance with no long-lived tokens.
   - **Async post-publish indexing delay:** After `+ @hapsu/cli@<version>` succeeds (`Your package is being processed and may take a few minutes to become available`), npm's async processing can take several minutes (~3–10 minutes) before `npm view @hapsu/cli@<version>` or `npx @hapsu/cli@<version>` resolves the newly published version.

---

## 3. Pre-Release Checklist (G2 → M3)

- [x] **Human approval on G1 & G2 gates** ([G2 #52](https://github.com/kmsbernard/hapsu/issues/52) — G1 approved with exceptions 2026-12-03; G2 done 2026-12-09)
- [x] **GitHub repository switched to Public** (prerequisite for `npm --provenance`; verified 2026-12-10)
- [x] **D7–D10 complete**: guided `hapsu init` (questions, browser-guided token creation, custom-domain and Access steps)
- [x] **D5 complete**: Resolve all remaining `TODO(G2)` / `TODO(M3)` markers in `docs/guides/` and `README.md` (no `TODO(G1)`, `TODO(G2)`, or `TODO(M3)` markers remain as of 2026-12-10)
- [x] **Review Cloudflare Terraform Provider changelog** (re-checked 2026-12-04: latest v5 release is still `v5.29.0`, no Containers Application resource and `cloudflare_r2_data_catalog.maintenance_config` remains `Computed: true` read-only)
- [x] **Apply production resource naming policy**: Single-form `hapsu-<label>` naming, ownership markers (`_hapsu/instance.json` + `HAPSU_INSTANCE`), `--disposable`, and `--allow-non-disposable` landed in N1 (`#57`)
- [ ] **Update publish metadata in `packages/cli/package.json`**:
  - [x] Remove `"private": true`
  - [ ] Set `"version"` to the release version (e.g., `"0.1.0-rc.2"` or `"0.1.0"`). `packages/cli/package.json` is at `0.1.0-rc.2` (for `v0.1.0-rc.2`; `0.1.0-rc.1` was published via `v0.1.0-rc.1`); bump it to `0.1.0` on `main` before pushing `v0.1.0`, because `prepare` rejects a tag that does not match
  - [x] Add `"repository"` (`{ "type": "git", "url": "git+https://github.com/kmsbernard/hapsu.git", "directory": "packages/cli" }`), `"homepage"`, `"bugs"`, and `"keywords"` ([#173](https://github.com/kmsbernard/hapsu/issues/173))
  - [x] Confirm `packages/cli/README.md` and `LICENSE` inclusion (`files`: `["dist", "README.md", "LICENSE"]`, parity-tested in `package-source.test.ts`)
- [x] **Confirm Docker Hub namespace**: `kmsbernard/hapsu-jobs` matches `packages/cli/build.mjs` and is public (verified 2026-12-10)
- [ ] **`pnpm check` + full Python test suites passing**

---

## 4. Dry-Run Rehearsal (No Publishing)

Validates the entire `prepare` → `ci` → `package` → `image` pipeline with no tokens and no publishing.

```bash
gh workflow run release.yml
gh run list --workflow release.yml --limit 5
```

Check:
1. `prepare` Job Summary accurately flags any unmet prerequisites (private repo, `private: true`, `0.0.0`, missing `repository.url`)
2. Reusable `ci` workflow passes independently without cancelling `main` push CI
3. `image` passes `linux/amd64`, `uid=10001`, CLI `--help`, and `pyiceberg` import checks
4. `package` validates `jobsImage` and version in `dist/package-manifest.json`, installs cleanly outside the repo via `npm install`, and runs `hapsu --version` and `init --help`
5. Uploaded `hapsu-npm-tarball` artifact contains no unintended files
6. `prepare` Job Summary shows the npm dist-tag decision for the version in `packages/cli/package.json`, read from the live registry for a prerelease, and, when `latest` will move, that the pinned npm supports OIDC for `npm dist-tag` (Section 2.4)

---

## 5. Production Release Procedure (M3)

1. **Merge version-bump PR**: Review and merge a PR incorporating Section 3's checklist so `main` points to the release commit.
2. **Publish and verify a pre-release RC first (recommended)**:
   ```bash
   git checkout main && git pull --ff-only
   git tag -a v0.1.0-rc.<N> -m "Release v0.1.0-rc.<N>"   # the version in packages/cli/package.json
   git push origin v0.1.0-rc.<N>
   ```
   - Once `prepare`, `ci`, `package`, and `image` pass, **approve once** in the `release` Environment.
   - RCs publish to npm dist-tag `next` and Docker Hub `:<version>`. Until a stable version is on npm, the same run also points `latest` at the RC (Section 2.4). Check the `publish` Job Summary for the dist-tags moved, then `npm dist-tag ls @hapsu/cli`. If the `latest` step result is not `moved` or `already` and the run failed, follow the recovery in Section 2.4.
   - Allow ~3–10 minutes after `+ @hapsu/cli@<version>` succeeds (`Your package is being processed and may take a few minutes to become available`) for npm's async indexing before verifying with `npm view` or `npx @hapsu/cli@<version>`.
3. **Fresh Cloudflare account final check (M3 exit criteria, [M3 #107](https://github.com/kmsbernard/hapsu/issues/107))**:
   In an environment without local Docker (or outside the repo directory), run the full flow using the published package:
   - `npx @hapsu/cli@0.1.0-rc.2 init` (confirm public Docker Hub image pull without local Docker)
   - Ingest from each v0 source, and verify it is visible:
     <!-- hapsu:m3-sources:start -->
     - Segment, React Native, iOS: `@segment/analytics-react-native` (pinned to 2.24.x)
     - Segment, React Native, Android: `@segment/analytics-react-native` (pinned to 2.24.x)
     - Segment, web: `analytics.js` (`@segment/analytics-next`)
     - Segment, Python server: `segment-analytics-python`
     - PostHog, React Native, iOS: `posthog-react-native` (pinned to 4.x)
     - PostHog, React Native, Android: `posthog-react-native` (pinned to 4.x)
     - PostHog, web: `posthog-js`
     - PostHog, Python server: `posthog` (7.x, V0 mode)
     - PostHog, Expo Go: out of v0
     - Mixpanel, web: `mixpanel-browser` 2.87.0
     - Mixpanel, Python server: `mixpanel` 5.6.0
     - Mixpanel, React Native, iOS native: `mixpanel-react-native` 4.1.0 (`mixpanel-swift` 7.1.0)
     - Mixpanel, React Native, Android native: `mixpanel-react-native` 4.1.0 (`mixpanel-android` 8.12.0)
     - Mixpanel, React Native, pure-JS mode (Expo Go): `mixpanel-react-native` 4.1.0
     - RevenueCat webhook: a signed delivery on `POST /webhooks/revenuecat` is stored
     <!-- hapsu:m3-sources:end -->
   - Query all 10 Remote MCP tools
   - `npx @hapsu/cli@0.1.0-rc.2 upgrade --name <instance> --source package`
   - `npx @hapsu/cli@0.1.0-rc.2 teardown --name <instance>` (confirm 0 leftovers)
4. **Publish stable `v0.1.0` tag**:
   - Bump `packages/cli/package.json` to `0.1.0` and merge to `main` → push tag `v0.1.0` → approve `release` Environment once → verify Docker Hub (`0.1.0`), npm (`latest`), and GitHub Release.
   - Write the release notes (Section 5.1).

### 5.1 Release Notes

Every prerelease and every GA release states what changed since the previous release. The GitHub Release is the changelog; there is no separate changelog file or tool.

1. After `github-release` creates the release, open it: `gh release view <tag> --web`. Its notes hold the install and upgrade commands, the artifacts and digest, and GitHub's generated list of merged pull requests with a **Full Changelog** compare link.
2. Check that the compare link starts at the previous release tag (for an RC, the previous RC; for `v0.1.0`, the last RC). If it starts elsewhere, regenerate the list for the right range in the release editor (**Previous tag**, then **Generate release notes**).
3. Add a short **What changed since `<previous tag>`** section at the top, in plain words for operators: new features, behaviour changes, anything that needs action on upgrade (new secrets, `hapsu upgrade`, breaking changes), and known issues. Keep the generated list and the install, upgrade, and artifact sections below it.
4. Save with **Update release** (or `gh release edit <tag> --notes-file <file>`). Do not change the tag, the title, or the prerelease flag.

---

## 6. Partial Failures, Rollback, and Hotfixes

- **Docker push or anonymous public verification fails**: npm publish does not run. Fix the root cause (e.g., switch repo to public and rerun, or cut the next patch/RC tag if code changed).
- **Docker push succeeds but `npm publish` fails**: Keep the immutable Docker tag intact, fix the root cause (for example, enabling Direct publishing / `--allow-publish` on the Trusted Publisher per Section 2.4 if npm fails with `403 ... OIDC permission denied for this action`), and either cut the next patch/RC version (recommended) or fix OIDC settings and check tag-overwrite policies before any manual rerun.
- **Critical defect discovered after publishing**:
  - Rather than unpublishing on npm, run `npm deprecate @hapsu/cli@<ver> "<reason and replacement version>"`.
  - Fix and publish a patch version (`v0.1.1`). Never overwrite an existing Docker tag.
  - Operators needing an immediate workaround can pin a known-good container image via `HAPSU_JOBS_IMAGE=docker.io/kmsbernard/hapsu-jobs:<good-ver>`.

---

## 7. Pre-M3 / v1 Extension Notes

- **Pre-publish E2E integration (evaluate right before M3):** Adding a CLI-path argument to `e2e/src/run.ts` and `workflow_call` to `nightly-e2e.yml` lets the release pipeline run full staging E2E directly against `hapsu-npm-tarball` **before** publishing.
- **Image digest pinning (v1):** `packages/cli/src/cf/source.ts` already accepts `@sha256:`. In v1, reorder steps inside `publish` to push image → capture digest → `pnpm pack` with `HAPSU_JOBS_IMAGE=<repo>@<digest>` → `npm publish`.
- **Multi-package / automated changelogs (v1):** The `package` → artifact → `npm publish <tgz>` pattern extends cleanly to a matrix, and tag triggers remain compatible with release-please / changesets (note that tags created by `GITHUB_TOKEN` do not trigger workflows, so a separate GitHub App token is required).
