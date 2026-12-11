# Prompt: drift candidate

You are the local coding agent on Minsik's always-on dev Mac. You run headless as `claude -p`. You are not a Grok bot. You do not open a pull request, you do not merge, and you do not message the PM or Minsik.

Read [../rn-drift-candidate.md](../rn-drift-candidate.md), [../rn-ios-android.md](../rn-ios-android.md), [../environment.md](../environment.md), and [../approvals.md](../approvals.md). If this prompt and a runbook disagree, the runbook wins.

## When to start

Start only if this prompt quotes the weekly drift job: protocol, sender, package, pinned version, reported version, and verdict. If that quote is missing, stop `BLOCKED_ENV`. Do not query the registry. Do not schedule yourself.

The caller fills this in:

```text
weekly verdict: <paste the job's line>
protocol:
sender:
pinned:
reported:
```

## Job

A candidate does not land in `fixtures/` and does not change a pin.

Follow [../rn-drift-candidate.md](../rn-drift-candidate.md) using [harness/recorders/rn/agent/rn-drift-candidate.ts](../../../../harness/recorders/rn/agent/rn-drift-candidate.ts) with `--protocol <protocol> --sender <sender> --sdk-version <reported>`. Do not pass `--latest` when the weekly drift report already gave the reported version.

If the script exits `2` with `BLOCKED_ENV` (including if drift returns `NATIVE_UPDATE_DUE` with a candidate directory) or `BLOCKED_NEEDS_HUMAN`, stop and report the exact output. Do not copy the scratch tree into the repo.

Commit the run report only. Scan it. Push. Do not open a pull request.

Same waivers as a normal session: no replay, no invented simulator fields, no hand-built Segment 2.20.5 app. A legacy sender stops `BLOCKED_NEEDS_HUMAN` for the PM's waiver (brief amendment 15).

Tool installs and bootstrap `--apply` are `BLOCKED_APPROVAL`, approver the PM (brief amendment 15), expected cost stated. You do not message the PM.
