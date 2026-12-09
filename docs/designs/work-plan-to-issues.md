# Design: GitHub issue tracking

Implemented by the [issue tracking workflow](../issue-tracking.md). Tasks and decisions live in GitHub issues. Offline tests read a committed issue snapshot. The production schema-freeze decision stays in a committed gate file and its issue mirror is checked in CI. Protected account resources stay documented separately and are checked against runtime guards.

The [migration record](../reviews/issue-migration.md) records fidelity, corrections and deviations from the original design. The original full design is in Git history at `b4b21ff5d5f2258644f9eb349224184c4dea5465`; the [historical dry run](../reviews/work-plan-migration-dry-run.md) is retained for audit.

## Decisions made during cutover

- Preserve `docs/gates.json` and its parser, CODEOWNERS ownership, and offline/live mirror checks. G2 stays open until its approved decision is recorded. The later user decision on 2026-12-09 retired the automated merge gate and SHA-bound approval labels; [independent review and CI](../reviews/README.md) remain required. The original base-SHA approval mechanism is described in the historical migration record.
- CI compares every field of a changed issue row, including identity and dependencies. The original minimum was state, status, found and undecided. Unchanged rows need no API read in ordinary CI. Gate-only edits also check the mirror. Scheduled drift compares all tracked issues.
- Preserve the old source solely as a frozen parser test fixture. Operational loaders never read that fixture; no generated work-plan index replaces the deleted document.
- Correct the release dependency to include N1: the source explicitly required N1 before publication. Parser grammar is not a reason to discard this condition.
- Historical review citations can refer to the retired source. Living documents cannot link to it or name its retired path.
