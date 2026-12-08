# Review records

The `merge-gate` job (`.github/workflows/merge-gate.yml`) is the independent-review check. It is advisory until branch protection or a ruleset is available. The workflow does not change protection. Until then, main-health remains the safety net for the CI `check` job.

A pull request passes the review part of the check in either of these ways. The review record is the working path. The GitHub review stays in the check.

## GitHub review

An APPROVED review whose `commit_id` is the pull request head SHA, from a login other than the author. The comparison is case-insensitive after trimming. A review on an older SHA does not count. An approval by the author does not count.

There is no second GitHub identity, so this path cannot pass today. That gap is on the G-07 row in `docs/work-plan.md`.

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

Today every agent pushes as `kmsbernard`, so two models share one GitHub login. A review record is how those names are distinguished. Contract approval, below, records that a contract change was intentional. It does not prove a second GitHub identity. That gap is on the G-07 row in `docs/work-plan.md`.

## Contract approval

If the pull request diff touches a contract path, the pull request also needs a label `contract-approved:<prefix>` or a commit trailer `Contract-Approved: <sha>`. The PM applies or approves that label or trailer. The value is a hex prefix of the head SHA, at least 7 characters. The label can be applied after the head exists. A trailer inside the head commit cannot name that commit's own full SHA, because the SHA covers the message. The trailer counts only in the commit message's trailer block.

Adding a review record does not approve a contract change. The label or trailer has to match the current head.

Contract paths are listed in `.github/CODEOWNERS`: `packages/schema/`, the public `@hapsu/core` modules (`packages/core/src/index.ts` and the modules it re-exports; `packages/core/src/webcrypto.ts` is not exported), and `harness/core/` (every module is re-exported from `harness/core/index.ts`).

## Minsik approval

A change that touches the G2 schema freeze or the M3 publish needs Minsik's own approval. The check looks for a label `minsik-approved:<prefix>` (the same 7-character hex prefix of the head as contract approval) or a front-matter field `minsik_approved` on the review record, set to a quote or a link. The field is read even when the rest of the record does not pass as a review. A whitespace-only value does not count.

`MINSIK_APPROVAL_PATHS` in `packages/checks/src/merge-gate.ts` is empty. The work plan describes G2 as a decision about the events and identity_edges columns and the cost table, and M3 as publishing the jobs image and the npm package. Neither is a file list, so the check does not guess paths. Until that list is filled, this part of the check does not fail a pull request.

## Pull request body

The body uses `.github/pull_request_template.md`. The sections Summary, Spec deviations, Work-plan rows, Checks not run, and Review record each need text. `None` counts. A blank section, or a section whose only text is an HTML comment, does not.
