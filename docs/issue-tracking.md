# Work tracking with GitHub issues

> **Maintainer & contributor guide:** Documents Hapsu's internal issue labels, agent queues, and CI issue audit. External users reporting a bug only need the **Bug report** issue template (and [`SECURITY.md`](../SECURITY.md) for security vulnerabilities).

[GitHub issues](https://github.com/kmsbernard/hapsu/issues) are the single source of truth for open work, product decisions, and confirmed defects. There is no committed issue snapshot or work-plan mirror in Git.

- **Product requirements**: [hapsu-project-brief.md](./hapsu-project-brief.md) and [`docs/spec/`](./spec/)
- **Historical measurements**: [completed-work.md](./completed-work.md)
- **Protected instances**: kept in each operator's local configuration ([operations guide](./guides/operations.md#6-tearing-down-an-instance))
- **v0 source checklist**: [release-runbook.md](./release-runbook.md#5-production-release-procedure-m3)
- **Gate decisions**: `docs/gates.json` (G2 authority; [issue #52](https://github.com/kmsbernard/hapsu/issues/52) is an informational mirror)

## Agent-first issue model

Open leaf issues are **Work Packets** sized to one PR (or one decision/verification session). Legacy task IDs are kept in parentheses in titles (for example, `(F7)`) for cross-referencing specs and commits.

Expected packet headings by issue kind (templates live in `.github/ISSUE_TEMPLATE/`):
- **Task (`kind:task`)**: `Goal`, `Acceptance Criteria` (`- [ ]`), `Constraints`, `Verification`, `References`
- **Decision (`kind:decision`)**: `Question` (or `Context`), `Options`, `Acceptance Criteria`, `References`
- **Defect (`kind:defect`)**: `Problem`, `Acceptance Criteria`, `Verification`, `References` (and `Decision Needed` when a product ruling is required)
- **Gate (`gate`)**: `Goal`, `Decisions Needed`, evidence summary, `References`

### Hierarchy and dependencies

- **Milestones (3)**: `G2: Schema Freeze`, `v0 Release`, `Post-v0`.
- **Epics (6)**: Top-level `kind:epic` issues group all leaf issues via native GitHub **Sub-issues**. Agents should read their assigned leaf issue plus its parent epic rather than scanning every open issue. Do not open a PR directly against an epic.
- **Dependencies**: Tracked via native GitHub **`Blocked by`** relationships. `.github/workflows/issue-unblock.yml` (`packages/checks/src/issue-unblock.ts`) reconciles the full open board on issue `closed` / `reopened` events, every 6 hours, and on manual dispatch using targeted add-first label mutations (add target state, verify via fresh read, then remove the obsolete state; partial dual-state transitions recover automatically on the next sweep while the required target is unchanged, and agents must exclude `state:blocked`, `state:needs-human`, `state:in-progress`, and `state:deferred` when querying ready queues):
  - When all blockers close with `COMPLETED` (and `docs/gates.json` records `G2: "done"` for G2-blocked work), `state:blocked` moves to `state:ready` (or `state:needs-human` for `actor:human`, `kind:decision`, or `gate`).
  - If a blocker closes as `NOT_PLANNED` or `DUPLICATE`, downstream `state:blocked` or `state:ready` issues move to `state:needs-human` for triage.
  - If a blocker reopens, `state:ready` moves back to `state:blocked` (independent `state:needs-human`, `state:deferred`, and `state:in-progress` holds are preserved).

### Labels

Work issues use three orthogonal label axes (automated `ci-failure` and `sdk-drift` alert issues are separate):

1. **Execution state (`state:*`)**:
   - `state:ready` — All blockers and decisions are resolved; ready for immediate pickup.
   - `state:in-progress` — Actively worked on in a branch or PR.
   - `state:blocked` — Blocked by one or more open native `Blocked by` issues.
   - `state:needs-human` — Waiting on maintainer/PM decision, cost approval, secrets, or gate sign-off.
   - `state:deferred` — Intentionally deferred beyond v0 or gated on a future date.
2. **Execution actor (`actor:*`)**:
   - `actor:implementer` — Coding/testing PR agent.
   - `actor:mac` — Mac simulator/emulator recording agent.
   - `actor:pm` — PM / triage / spec-sync agent.
   - `actor:human` — Human maintainer action (decision, approval, external credentials).
3. **Kind (`kind:*`)**:
   - `kind:epic` · `kind:task` · `kind:decision` · `kind:defect`
   - `kind:bug-report` — External report from the **Bug report** template (`.github/ISSUE_TEMPLATE/bug-report.yml`). It carries no `state:*` or `actor:*` label, and `issue-unblock` never changes its state. A maintainer triages it and replaces `kind:bug-report` with `kind:defect` or `kind:task` plus state and actor labels before it enters any queue.

Optional operational constraint flags:
- `touches-contract` — Touches `packages/schema/`, `packages/core` public API, or `harness/core/` (PM reviews and merges).
- `needs-live-cf` — Requires a temporary Cloudflare instance or cost-bearing run (single deployment at a time; check approval).
- `gate` — Schema-freeze or release gate mirror.

### Agent queues

- Implementer queue: `is:open label:state:ready label:actor:implementer -label:state:blocked -label:state:needs-human -label:state:in-progress -label:state:deferred`
- Mac recording queue: `is:open label:state:ready label:actor:mac -label:state:blocked -label:state:needs-human -label:state:in-progress -label:state:deferred`
- Maintainer attention queue: `is:open label:state:needs-human`

## Working an issue

1. Pick an issue from your role's `state:ready` queue. Confirm no agent has already claimed it, switch its label to `state:in-progress`, and comment with your agent identity and branch name (and assign if applicable).
2. Read the issue Work Packet and its parent epic. Respect `touches-contract` and `needs-live-cf` constraints.
3. Reference the issue in the PR (`Closes #N` when the PR finishes all acceptance criteria, or `Refs #N` if partial).
4. When the PR merges and closes `#N`, `.github/workflows/issue-unblock.yml` reconciles newly unblocked downstream issues automatically.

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
