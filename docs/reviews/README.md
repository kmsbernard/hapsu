# Independent review

Every pull request passes the full CI `check` job and receives review from an agent or model other than the implementer before merge. The PM reviews and merges the change. CI verifies the code; the reviewer checks correctness, specification compliance, regression risk and evidence. Main Health and Ops Alert continue monitoring main.

## Recording the review

Record the review in the PR or in a Markdown note under this directory. Include:

- Reviewer and implementer identities, with the reviewer independent of implementation.
- The scope reviewed, optionally with a commit or diff reference for navigation.
- Findings, their resolution, and the review verdict.
- Checks the reviewer ran, checks reported by the implementer, and checks not run.

The reviewer writes their own verdict. The implementer must not invent approval. Blocking findings are fixed and reviewed before merge. Substantive changes after approval need follow-up review; adding the review note or correcting documentation does not require a fresh approval solely because the commit SHA changes.

A numbered file, YAML front matter, exact head SHA, approval label or commit trailer is not required. Existing numbered records remain historical evidence and their original front matter does not impose a new workflow.

## Decisions that still require approval

Component contracts remain subject to PM review (brief amendment 15). G2 production schema freeze, M3 publication, cost-bearing work, production resource changes, and maintainer decisions on recording-waiver and golden-row reasons keep their existing approval requirements. Record those decisions in the relevant issue or PR. G2 remains recorded in `docs/gates.json` (with issue `#52` as a mirror); the schema, fixture, waiver, and live issue-staleness checks still run in CI.

Approval is about the proposed decision or action. Routine edits to a formerly gated file do not require a separate label or a renewed approval just because their commit SHA changes. A user authorization already covering the action remains valid.

## CI and ownership

The CI workflow, skip guard, specification and row-coverage checks, live waiver/pin staleness check (`issue-audit.ts`), queue reconciliation (`issue-unblock.yml`), Main Health, and Ops Alert remain in place. CODEOWNERS still identifies component and state-file owners. Where repository settings support required checks, require `check`; until then the PM verifies its successful result before merging. Independent review is an operating requirement; no replacement approval-bot workflow is introduced.

## Retired gate

On 2026-12-09 the user requested removal of the automated merge gate and its approval-label procedure while retaining CI and independent review. The workflow, gate-only parser, approval-alias configuration and dedicated tests were retired. Old review records and migration evidence describe the process used at the time; they are not current instructions.
