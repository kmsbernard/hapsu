# Work tracking with GitHub issues

[GitHub issues](https://github.com/kmsbernard/hapsu/issues) are the single source of truth for open work, product decisions, and confirmed defects. There is no committed issue snapshot or work-plan mirror in Git.

- **Product requirements**: [hapsu-project-brief.md](./hapsu-project-brief.md) and [`docs/spec/`](./spec/)
- **Historical measurements**: [completed-work.md](./completed-work.md)
- **Protected account resources**: [account-resources.md](./account-resources.md)
- **v0 source checklist**: [release-runbook.md](./release-runbook.md#5-production-release-procedure-m3)
- **Gate decisions**: `docs/gates.json` (G2 authority; [issue #52](https://github.com/kmsbernard/hapsu/issues/52) is a mirror)

## Agent-first issue model

Every open leaf issue is a **Work Packet**: one PR-sized unit of work with explicit `Goal`, `Acceptance Criteria` (`- [ ]`), `Constraints`, `Verification`, and `References` (templates live in `.github/ISSUE_TEMPLATE/`). Legacy task IDs are kept in parentheses in titles (for example, `(F7)`) for cross-referencing specs and commits.

### Hierarchy and dependencies

- **Milestones (3)**: `G2: Schema Freeze`, `v0 Release`, `Post-v0`.
- **Epics (6)**: Top-level `kind:epic` issues group all leaf issues via native GitHub **Sub-issues**. Agents should read their assigned leaf issue plus its parent epic rather than scanning every open issue. Do not open a PR directly against an epic.
- **Dependencies**: Tracked via native GitHub **`Blocked by`** relationships (not prose directives). When a blocker closes, `.github/workflows/issue-unblock.yml` (`packages/checks/src/issue-unblock.ts`) checks every downstream `state:blocked` issue and automatically moves it to `state:ready` (or `state:needs-human` for `actor:human`, `kind:decision`, or `gate` issues) once all of its blockers are closed.

### Canonical labels

Every open work issue carries **exactly one** label from each of the three orthogonal axes (automated `ci-failure` and `sdk-drift` alert issues are exempt):

1. **Execution state (`state:*`)**:
   - `state:ready` — All blockers and decisions are resolved; ready for immediate pickup.
   - `state:in-progress` — Actively worked on in a branch or PR (prevents duplicate pickup).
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

Optional operational constraint flags:
- `touches-contract` — Touches `packages/schema/`, `packages/core` public API, or `harness/core/` (PM reviews and merges).
- `needs-live-cf` — Requires a temporary Cloudflare instance or cost-bearing run (single deployment at a time; check approval).
- `gate` — Schema-freeze or release gate mirror.

### Agent queues

- Implementer queue: `is:open label:state:ready label:actor:implementer`
- Mac recording queue: `is:open label:state:ready label:actor:mac`
- Maintainer attention queue: `is:open label:state:needs-human`

## Working an issue

1. Pick an issue from your role's `state:ready` queue and switch its label to `state:in-progress`.
2. Read the issue Work Packet and its parent epic. Respect `touches-contract` and `needs-live-cf` constraints.
3. Reference the issue in the PR (`Closes #N` when the PR finishes all acceptance criteria, or `Refs #N` if partial).
4. When the PR merges and closes `#N`, `.github/workflows/issue-unblock.yml` automatically promotes newly unblocked downstream issues.

## Live CI issue audit

`pnpm test` stays completely offline (verifying spec waiver format/`file_exists` and known-defect test pins). In GitHub Actions, `.github/workflows/ci.yml` runs `packages/checks/src/issue-audit.ts` fail-closed with `issues: read` to verify:

- Every `issue_closed` waiver in `docs/spec-waivers.json` and `docs/spec-row-waivers.json` references an open issue (expired waivers fail CI until tests are added or the waiver is renewed).
- Every pin in `packages/checks/known-defects.json` references an open issue, every `undecided` pin matches an open `kind:decision` + `state:needs-human` issue, and every open `kind:defect` issue has a pin.
- `docs/gates.json` agrees with G2 mirror issue `#52`.
- Every open work issue carries valid `kind:*`, `state:*`, and `actor:*` labels, and `state:ready` / `state:blocked` agree with native `Blocked by` state.

Run locally with Node 24 (`gh` login or `GITHUB_TOKEN`):

```bash
node --experimental-strip-types packages/checks/src/issue-audit.ts
```

## Recorded gate decisions

[Gate G2](https://github.com/kmsbernard/hapsu/issues/52) mirrors `docs/gates.json`, the committed record of the production schema-freeze decision. Changing the GitHub issue alone does not flip the gate; update `docs/gates.json` and close `#52` together after maintainer approval. [M3](https://github.com/kmsbernard/hapsu/issues/107) still requires publication approval and `N1` (`#57`) completion.

PRs follow the [independent-review workflow](./reviews/README.md).
