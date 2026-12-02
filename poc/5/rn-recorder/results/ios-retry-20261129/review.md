# Independent Review of I8 iOS Measurements

On 2026-11-30, an independent read-only review was conducted using Claude Code / Sonnet. Reviewed artifacts included the I8 diff, measurement reports, raw requests and timelines from all 7 completed runs, and the selection and audit scripts. The reviewer did not modify any files or touch the simulator.

## Verdict and Actions Taken

No critical or high findings were raised. The reviewer confirmed all 7 scenarios completed, 123 requests, wait durations, per-SDK attempt and delivery counts with 0 duplicates, parity between raw and selected runs, and matching archive checksums.

| Finding | Action Taken |
|---|---|
| Medium: Gitignored raw archive could be lost if the worktree is deleted | Copied the archive to `~/.local/share/hapsu/recordings/` and verified SHA-256. Documented local-storage scope and restore instructions in the README. |
| Low: Comment in `responses.ts` overstated iOS live-measurement coverage | Narrowed wording to RN 400/401/413/429/503 and explicitly attributed the 608 s 401 observation to Android. |
| Low: Disconnect explanation was folded into the quota comment | Moved into a separate comment and clarified that the 60 s quota cap does not prevent PostHog from discarding after 4 attempts. |
| Low: Description of unsent-probe preservation in PostHog 429+Retry-After was ambiguous | Clarified that the two probes were created and queued before restart, uploaded for the first time after restart, and discarded after 4 attempts each. |
| Low: Automated audit does not cover every aspect of run validity | Documented that foreground observation relies on execution procedure. Reviewer manually verified from raw logs the missing `Retry-After` on headerless 429, zero probe leakage from the aborted run, and matching runner terminate/launch + SDK app-launch events. |

Reconfirmed that PostHog's aggregate count of 8 attempts on `429+Retry-After` represents 4 attempts each across two distinct batches rather than 8 attempts on a single probe, influenced by batch-size shrinking carried over from the preceding 413—so per-event verification must be read alongside the summary table. Future independent runs can restart the app before each scenario to eliminate this carry-over.

The reviewer did not run `pnpm check` or the post-processor directly and did not re-verify the 84 pre-existing fixtures or the 5 baseline scenarios; full checks and archive reproduction passed separately in the working session. Manual reviewer checks and automated audit checks are kept explicitly distinct so automated coverage is not overstated.

Freezing server response policy (G2), optional iOS long-401 observation, and Cloudflare ingestion validation remain outside the completion scope of this review.
