# Issue tracking migration verification

Source: main `b4b21ff5d5f2258644f9eb349224184c4dea5465`, verified 2026-12-09.

## Fidelity

Before corrections, all 62 planned issue bodies, states and labels matched the existing GitHub issues exactly. All 65 row markers were unique and resolved to those 62 issues. All 31 initial dependency directives matched. No issue was created again. The source remains accessible at the pinned Git revision and as a frozen parser test fixture; it is not an operational tracker.

The 15 v0 source lines remain in the release runbook. Account protections and historical billing exclusions moved intact to `docs/account-resources.md`. Working notes moved to `AGENTS.md`. Gate evidence and human action items remain in their task issues. The former migration design is retained in Git history; the dry-run artifact remains a historical review record.

## Corrections applied

- H16 (#85): in progress, because the kit merged but first-run tool approval is still required.
- H18 (#87): implementation done in PR #22. Actual wire verification is still H24 (#93).
- H21 (#90): implementation done in PR #26; real Segment/PostHog recording remains H24.
- H9 (#75): in progress. Check D run 48131106549 passed in 362.2 seconds with clean teardown, but estimated_cost_usd is null. Its timestamp predates the original start restriction, so the issue requests reconciliation and does not claim cost measurement or retroactive approval.
- M3 (#107): N1 (#57) added as a prerequisite because the original release instructions explicitly require it.
- Relative evidence links became repository URLs. Decision 8/13 references on the gate and those decision issues now identify the correct issues (#53/#54). Each migrated issue links to its original source for historical section references.

## Implementation choices

GitHub issues are the work tracker. Offline tests consume `fixtures/issues/snapshot.json`. A live read is required only for changed rows in ordinary CI, and for the entire snapshot in scheduled drift. Gate-only edits also verify the G2 mirror. API errors fail checks. The parser validates statuses, unique markers, blockers and cycles.

`docs/gates.json` holds G2=open, preserving the previous decision. It is always a maintainer-approval path and a contract path. Its parser is also a gate contract path and is in CODEOWNERS. The base-SHA property and fail-closed schema approval are preserved. No production freeze or publication approval is granted.

The retired migration command requires an explicit historical source. Its tests use an immutable text fixture instead of an active task document. Living documents cannot cite the removed path; historical review/checkpoint citations are allowed. The document-path check batches repeated work by caching ignore checks and avoiding subprocesses for existing paths, addressing the Mac timeout observed during review.

## Validation

On Node 24.11.1 / pnpm 10.33.0:

- `pnpm check`: passed, 3,873 tests plus 5 expected failures across 141 files; skip guard passed.
- Live `pnpm harness issues snapshot --check`: all 62 issues matched.
- CI extras: analysis quality (39 pass, 3 existing known gaps, 0 fail/not-run), container Python tests (215), provision safety (13), generator tests (24), and waiver/golden-row summary passed.
- Segment ingest level 1 passed, covering the complete corpus replay and conformance after excluding the issue metadata from protocol inputs.
- Independent agent review found and verified fixes for G2 refresh ordering, nested Markdown fences, and document-to-runtime protected-resource consistency; 96 targeted tests passed independently.

An existing proxy fake-timer test timed out once during an intermediate full run; it passed in the final full run without changing that test. Preflight reported existing live-environment blockers (including absent local seed ledger/cost approval); no live Cloudflare/vendor verification was claimed or performed. Those runs are outside this tracking migration. Formal independent review and hosted CI results are recorded in the pull request.

The first hosted CI run of the final review commit exceeded the existing 5-second secret-scan test limit (5.929 s); it did not report a secret. The test now scans all tracked files once, then checks mutation cases only on their affected files. The scanner, allowlist, assertions and timeout are unchanged. The local checks package passed after this optimization; hosted CI was rerun.
