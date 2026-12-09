# Review records

The `merge-gate` job (`.github/workflows/merge-gate.yml`) is the independent-review check. It runs on `pull_request_target`. GitHub loads that workflow file from the default branch. The job checks out only the pull request base SHA and runs that copy of `packages/checks/src/merge-gate.ts`. The head is not checked out, and its code is not run. Changed files, the review record at the head, labels, and the body are read through the GitHub API. It is advisory until branch protection or a ruleset is available. The workflow does not change protection. Until then, main-health remains the safety net for the CI `check` job.

A pull request passes the review part of the check in either of these ways. The review record is the working path. The GitHub review stays in the check.

## GitHub review

An APPROVED review whose `commit_id` is the pull request head SHA, from a login other than the author. The comparison is case-insensitive after trimming. A review on an older SHA does not count. An approval by the author does not count.

There is no second GitHub identity, so this path cannot pass today. That gap is on [G-07 (#106)](https://github.com/kmsbernard/hapsu/issues/106).

Submitting a review does not by itself start this job. `pull_request_review` runs from the merge branch, so the workflow does not use that event. The approval is read the next time `pull_request_target` runs (a push, an edit, or a label change).

## Review record

Path: `docs/reviews/<number>.md` on the head commit. The file starts with flat front matter:

```yaml
---
pr: 123
head_sha: <40 hex characters of the reviewed commit>
reviewer: <identity or model>
implementer: <identity or model>
verdict: approve
---
```

The text after the front matter is the review. `reviewer` and `implementer` must both be non-empty and must differ, compared case-insensitively after trimming. `verdict` must be `approve`. `pr` is the pull request number.

`head_sha` is the pull request head, or the diff from that commit to the head touches only this record file. That is how the record can be added after the review without the new commit invalidating the SHA it names. The diff is GitHub's three-dot compare. Any other file in that diff means the record does not cover the head.

Any agent or model other than the implementer may write the record. The implementer does not write their own approval. `reviewer` and `implementer` are identity or model names, and they must differ.

Today every agent pushes as `kmsbernard`, so two models share one GitHub login. A review record is how those names are distinguished. Contract approval, below, records that a contract change was intentional. It does not prove a second GitHub identity. That gap is on [G-07 (#106)](https://github.com/kmsbernard/hapsu/issues/106).

## Contract approval

If the pull request diff touches a contract path, the pull request also needs a label `contract-approved:<prefix>` or a commit trailer `Contract-Approved: <sha>`. The PM applies or approves that label or trailer. The value is a hex prefix of the head SHA, at least 7 characters. The label can be applied after the head exists. A trailer inside the head commit cannot name that commit's own full SHA, because the SHA covers the message. The trailer counts only in the commit message's trailer block.

Adding a review record does not approve a contract change. The label or trailer has to match the current head.

Contract paths are listed in `.github/CODEOWNERS` and enforced by `isContractPath` in `packages/checks/src/merge-gate.ts`:

- `packages/schema/`
- the public `@hapsu/core` modules (`packages/core/src/index.ts` and the modules it re-exports; `packages/core/src/webcrypto.ts` is not exported)
- `harness/core/` (every module is re-exported from `harness/core/index.ts`)
- the gate's own files, in `GATE_CONTRACT_FILES`: `packages/checks/src/merge-gate.ts` (the checker, including `isContractPath`, `GATE_CONTRACT_FILES`, and `MAINTAINER_APPROVAL_PATHS`), `.github/workflows/merge-gate.yml`, `.github/CODEOWNERS`, and every module the gate imports (`packages/checks/src/pr-template.ts` for the template, `packages/checks/src/issue-snapshot.ts` for G2 parsing; `packages/checks/src/spec-trace.ts` remains protected for waiver evaluation). Each entry is one exact path. A pull request that edits one of these needs `contract-approved`. The job still runs the base copy; the label is what lets that edit become the next base.

## Maintainer approval

A change under `packages/schema/` needs a maintainer's approval only after G2 status on the base branch is done (G2 in `docs/gates.json` at the pull request base SHA, not the head checkout). A change to `docs/gates.json`, to the M3 publish, to `fixtures/rows-changelog.json`, or to `harness/recording-waivers.json` always does. The check looks for a label `maintainer-approved:<prefix>` (the same 7-character hex prefix of the head as contract approval) or a front-matter field `maintainer_approved` on the review record, set to a quote or a link. The field is read even when the rest of the record does not pass as a review. A whitespace-only value does not count. The label `minsik-approved:<prefix>` and the field `minsik_approved` are deprecated aliases. They still pass, and the gate prints a deprecation notice. They are removed after open pull requests use `maintainer-approved` (`packages/checks/approval-aliases.json`). Who the maintainer is lives only in `.github/CODEOWNERS`.

`MAINTAINER_APPROVAL_PATHS` in `packages/checks/src/merge-gate.ts`:

- `packages/schema/` — G2 schema freeze. A trailing slash matches that directory and everything under it. The brief freezes production stream schemas at G2, and names `packages/schema/tables/*.json` as the one source of column names, types, nullability, and allowed values. The G2 issue freezes the `events` and `identity_edges` stream schemas, including the promoted columns and the web columns. These paths are also contract paths, so they still need `contract-approved`. This entry is active only once G2 status on the base branch is done, read from `docs/gates.json` (`G2` is exactly `open` or `done`). Until then schema changes need `contract-approved` and not `maintainer-approved`; if that base file cannot be found, read, or parsed, the gate treats G2 as done and reports the reason. A head that rewrites the file does not change the status.
- `.github/workflows/release.yml` — the M3 publish workflow, named Release (M3 Draft). A `v*.*.*` tag push publishes the jobs image and the npm package. See the [release runbook](../release-runbook.md).
- `packages/cli/package.json` — the published npm package `hapsu`. It holds `version` (the release version), `private`, `files`, `bin`, and the `prepack` script that `pnpm pack` runs before `npm publish`. The same file also holds dependencies, engines, and the typecheck and test scripts; the check matches the whole file.
- `packages/cli/build.mjs` — that `prepack` script, and the source of the jobs image name embedded in the published package. The release publishes that image with the npm package. The release workflow reads the image name from the packed manifest this script writes.
- `fixtures/rows-changelog.json` — golden-row `--reason` text. Exact path. On the active list whether or not G2 is done.
- `docs/gates.json` — schema-freeze approval state; always requires both contract and maintainer approval.
- `harness/recording-waivers.json` — recording-waiver reasons. Exact path. Manifests are not gated. On the active list whether or not G2 is done.

An entry that ends with `/` matches that directory and everything under it. Any other entry is one exact path.

## Pull request body

The body uses `.github/pull_request_template.md`. The sections Summary, Spec deviations, Work-plan rows, Checks not run, and Review record each need text. `None` counts. A blank section, or a section whose only text is an HTML comment, does not.
