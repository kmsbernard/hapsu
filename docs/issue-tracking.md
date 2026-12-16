# Work tracking with GitHub issues

> **Maintainer & contributor guide:** Documents Hapsu's internal issue labels, how to work an issue, and CI issue audit. External users reporting a bug only need the **Bug report** issue template (and [`SECURITY.md`](../SECURITY.md) for security vulnerabilities).

[GitHub issues](https://github.com/kmsbernard/hapsu/issues) are the single source of truth for open work, product decisions, and confirmed defects. There is no committed issue snapshot or work-plan mirror in Git.

- **Product requirements**: [hapsu-project-brief.md](./hapsu-project-brief.md) and [`docs/spec/`](./spec/)
- **Measurements**: [evidence](./evidence/README.md)
- **Protected instances**: kept in each operator's local configuration ([operations guide](./guides/operations.md#6-tearing-down-an-instance))
- **v0 source checklist**: [release-runbook.md](./release-runbook.md#5-production-release-procedure-m3)
- **Gate decisions**: `docs/gates.json` (G2 authority; [issue #52](https://github.com/kmsbernard/hapsu/issues/52) is an informational mirror)

## Agent-first issue model

Open leaf issues are **Work Packets** sized to one PR (or one decision/verification session). Legacy task IDs are kept in parentheses in titles (for example, `(F7)`) for cross-referencing specs and commits.

Expected packet headings by issue kind (templates live in `.github/ISSUE_TEMPLATE/`):
- **Task (`kind:task`)**: `Goal`, `Acceptance Criteria` (`- [ ]`), `Constraints`, `Verification`, `References`
- **Decision (`kind:decision`)**: `Question` (or `Context`), `Options`, `Acceptance Criteria`, `References`
- **Defect (`kind:defect`)**: `Problem`, `Acceptance Criteria`, `Verification`, `References` (and `Decision Needed` when a product ruling is required)

### Hierarchy and dependencies

- **Milestones (3)**: `G2: Schema Freeze`, `v0 Release`, `Post-v0`.
- **Epics (6)**: Top-level `kind:epic` issues group all leaf issues via native GitHub **Sub-issues**. Agents should read their assigned leaf issue plus its parent epic rather than scanning every open issue. Do not open a PR directly against an epic.
- **Dependencies**: Tracked via native GitHub **`Blocked by`** relationships. `.github/workflows/issue-unblock.yml` (`packages/checks/src/issue-unblock.ts`) reconciles the full open board on issue `closed` / `reopened` events, every 6 hours, and on manual dispatch. It adds a label before it removes one, one label at a time, so it never erases a label someone else added:
  - An open blocker (or local G2 `#52` while `docs/gates.json` records G2 as open) adds `blocked`. A reopened blocker adds `blocked` again.
  - When an issue labelled `blocked` has no open blocker left and every blocker closed as `COMPLETED`, `blocked` is removed. A `kind:decision` issue gets `needs-owner` instead; any other issue just loses `blocked`.
  - When an issue labelled `blocked` has no open blocker left but a blocker closed as `NOT_PLANNED` or `DUPLICATE`, `blocked` is replaced by `needs-owner`.
  - Only issues that carry `blocked` are unblocked, so once the owner removes `needs-owner` a later sweep never adds it back. Epics, `ci-failure` / `sdk-drift` alerts and untriaged `kind:bug-report` issues are never touched.
  - Known limitation, not fixed before v0: if a blocker is linked and then closed as `NOT_PLANNED` or `DUPLICATE` before a sweep has added `blocked`, the issue gets neither `blocked` nor `needs-owner`. This race is rare, and fixing it needs event-specific add-only logic. Check the issue by hand when you close a blocker that way.

### Labels

Every open issue has exactly one kind label and a milestone. Any other label is added only when someone has to act on it. There are two exceptions to the milestone rule. Untriaged `kind:bug-report` issues and automated `ci-failure` / `sdk-drift` alert issues are opened without a milestone. They get one when someone triages them.

- In progress is shown by the linked PR or the assignee, not a label.
- Deferred work is in the `Post-v0` milestone, not labelled.
- Who does the work is not labelled.

The full label set (11):

| Label | Colour | Meaning |
| --- | --- | --- |
| `kind:task` | `0075ca` | Single-PR execution work packet |
| `kind:defect` | `e11d48` | Confirmed defect (pinned in `packages/checks/known-defects.json`) |
| `kind:decision` | `d876e3` | Product or design decision to resolve before implementation |
| `kind:epic` | `3e4b9e` | Parent grouping sub-issues (do not open a PR directly for an epic) |
| `kind:bug-report` | `d73a4a` | External bug report from the **Bug report** template; triage only |
| `needs-owner` | `fbca04` | The owner must decide, approve spend or publishing, or supply credentials |
| `blocked` | `d93f0b` | Blocked by one or more open GitHub issues (set automatically) |
| `needs-live-cf` | `fef2c0` | Requires a temporary Cloudflare instance or cost-bearing run (one deployment at a time; check approval) |
| `touches-contract` | `f9d0c4` | Touches `packages/schema/`, the `packages/core` public API, or `harness/core/` (a maintainer reviews and merges) |
| `ci-failure` | `b60205` | A watched GitHub Actions workflow failed (opened by Ops Alert with `kind:defect`) |
| `sdk-drift` | `c2e0c6` | SDK version drift alert from Weekly SDK Drift Check (opened with `kind:task`) |

`needs-owner` means the owner has to act: decide, approve spend or publishing, or supply credentials. Remove it when the owner has answered. `blocked` follows the native `Blocked by` links; do not set or clear it by hand unless the links are wrong.

`kind:bug-report` comes from the **Bug report** template (`.github/ISSUE_TEMPLATE/bug-report.yml`) and carries no other label; `issue-unblock` never changes it. A maintainer triages it and replaces `kind:bug-report` with `kind:defect` or `kind:task` and a milestone.

### Finding work

- Open work: `is:issue is:open -label:blocked -label:needs-owner -label:kind:epic -label:kind:bug-report -milestone:Post-v0 no:assignee`, then skip any issue that already has a linked open PR. Untriaged bug reports are not picked up; a maintainer triages them first.
- Owner attention: `is:open label:needs-owner`

## Working an issue

1. Pick an open issue that is not `blocked`, not `needs-owner`, not an untriaged `kind:bug-report`, has no assignee and no linked open PR. Assign yourself (or comment with your agent identity and branch name) so others see it is taken.
2. Read the issue Work Packet and its parent epic. Respect `touches-contract` and `needs-live-cf` constraints.
3. Reference the issue in the PR (`Closes #N` when the PR finishes all acceptance criteria, or `Refs #N` if partial). Open the PR early (draft is fine): the linked PR is what shows the issue is in progress.
4. When the PR merges and closes `#N`, `.github/workflows/issue-unblock.yml` removes `blocked` from downstream issues automatically.

## Live CI issue check

`pnpm test` stays completely offline (verifying spec waiver format/`file_exists`, known-defect test pins, and `docs/gates.json` syntax). In GitHub Actions, `.github/workflows/ci.yml` runs `packages/checks/src/issue-audit.ts` fail-closed (`issues: read`, `pull-requests: read`) to check **only** code-coupled staleness:

- Every `issue_closed` waiver in `docs/spec-waivers.json` and `docs/spec-row-waivers.json` references an open issue that is not already closed and not being closed by the current PR (`closingIssuesReferences`).
- Every pin in `packages/checks/known-defects.json` references an open issue that is not already closed and not being closed by the current PR, and every `undecided` pin still points to an open `kind:decision` issue.

Filing or editing unrelated GitHub issues (including new bug reports or ad-hoc CLI issues) never blocks code PRs or releases.

Run locally with Node 24 (`gh` login or `GITHUB_TOKEN`):

```bash
node --experimental-strip-types packages/checks/src/issue-audit.ts
```

## Recorded gate decisions

`docs/gates.json` is the authoritative record of the G2 production schema-freeze decision (`"G2": "done"` on `main`); [issue #52](https://github.com/kmsbernard/hapsu/issues/52) is an informational mirror. [M3](https://github.com/kmsbernard/hapsu/issues/107) builds on the completed G2, `N1` (`#57`), `D5` (`#68`), Mixpanel, Capture v1, and RevenueCat verification work and awaits human publication approval and the final fresh-account release check.

PRs follow the [independent-review workflow](./reviews/README.md).
