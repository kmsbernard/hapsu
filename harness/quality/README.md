# Analysis Quality Check

`pnpm harness quality` asks whether the rows Hapsu stores can answer product questions correctly.

The rest of the harness checks that the Worker stores what the spec says. That passes even when the spec's mapping is a poor one. This check takes its expectation from outside the spec: it simulates an app, so it knows who did what and when, and holds the stored rows to that.

## How it works

1. **Simulate** (`scenario.ts`). One fictional notes app with a marketing site, a web app, iOS and Android apps and a backend, over 21 days. The result is a list of SDK calls, each with the person who really made it and the true time.
2. **Render** (`renderers/`). Each protocol turns those calls into the requests its SDKs would send. Event shapes are taken from the recorded fixtures, and only what the scenario decides (IDs, times, names, properties) is overwritten.
3. **Replay** (`apps/ingest/test/quality-scenario.test.ts`). The requests go through the real Worker, each at its own send time.
4. **Check the rows** (`row-checks.ts`), with no SQL engine: every call stored once, on the right person after the documented identity merge, within 5 s of the true time, with the right kind, name, platform, country and app version.
5. **Ask the questions** (`questions.ts`, `evaluate.py`). Product questions (21 today) are answered with the SQL that `docs/guides/sql-guide.md` teaches, and each answer is compared with the simulation.

The scenario contains what makes these questions hard:

- people who browse anonymously and sign up days later
- a second device with anonymous use before login
- phones handed to another account after a logout that reset the SDK
- phone sessions made offline and delivered 2 to 40 hours late
- phones whose clock is hours or a day off
- retried requests (duplicates)
- purchases (whole and fractional amounts) and plan changes reported by the backend, which knows only the account ID
- company membership

## Running it

```bash
pnpm harness quality                      # every protocol, 400 persons, about 15 s
pnpm harness quality --protocol posthog   # one protocol
pnpm harness quality --persons 1000 --seed 7 --out /tmp/q   # another population, rows kept in /tmp/q
```

Exit code: `0` every row check and answer is right; `1` a row check or an answer is wrong, a query or the replay failed, or a known gap has closed; `2` the SQL questions could not run because `uv` is missing (reported as not run, never as passed).

Steps 1 to 4 also run in `pnpm test` on every commit, with 120 persons. Step 5 needs `uv` and runs through the command; CI runs it after the tests.

`--out DIR` keeps, per protocol, the stored rows (`events.jsonl`, `edges.jsonl`), the SQL of every question (`queries.json`) and its result (`results.json`). To try a query of your own on those rows:

```bash
uv run --script harness/quality/evaluate.py /tmp/q/posthog --sql "SELECT event_name, COUNT(*) FROM hapsu.events GROUP BY 1"
```

## Reading the result

| Outcome | Meaning |
|---|---|
| `PASS` | The answer equals the simulation's |
| `FAIL` | It does not. Either the mapping lost or changed something, or the documented SQL is wrong |
| `KNOWN_GAP` | The check or question is known to disagree with simulation truth today, for all protocols or for the ones named — either because of an open work-plan task (which fails with `GAP_CLOSED` once fixed) or an inherent wire-protocol limitation such as Mixpanel lacking `sent_at` and omitting `$time`/`$insert_id` on Web `/engage` & `/groups` (§6.3). A query that does not run is a `FAIL` even then |
| `GAP_CLOSED` | A fixable known gap now answers correctly. The run fails until the `knownGap` marker is removed |
| `NOT_RUN` | No SQL engine. Not a pass |

A failing row check (`r01`–`r11`) points at the adapter. A failing question whose row checks pass points at the SQL guide, or at something the row checks do not look at (`context`, `traits`, the promoted web columns).

## Extending it

**A protocol, or a new generation of an SDK** (Mixpanel; PostHog Capture v1). Add `renderers/<name>.ts` exporting a `QualityRenderer` and list it in `renderers/index.ts`. Nothing else changes: the scenario, the row checks and the questions are shared. A renderer states:

- `writeKey` and `projectId`: a key from `harness/credentials.json`. All senders of the scenario must land in one project.
- `delivery`: how each kind of device batches calls.
- `render(batch)`: the request. Start from a recorded event (`recordedEvent(fixture, pick)`) so the shape stays the real SDK's. Each event's ID must end with the call's `mid`; if the adapter does not keep the client's ID, set `midOf(row)`.
- `traits`: what the protocol does not send (today: a session ID), so a question can choose its SQL.

Two renderers may share a protocol and a project, for example `posthog` (legacy `/batch/`) and a Capture v1 one: each is replayed and evaluated on its own.

**A question.** Append to `QUESTIONS` in `questions.ts`: the SQL as the guide would have it written, and `expected`, computed from the scenario. If the question cannot be answered correctly yet, give it a `knownGap` with the work plan task, so the gap stays visible and the marker cannot outlive the fix.

**A situation** (say, a logout without an SDK reset). Add it to `buildScenario`. Every renderer then has to say what its SDK sends in that situation, and every expectation is recomputed from the new truth.

When you change a renderer, check that the check still bites: break something on purpose and see it fail. Replacing the corrected time with the client's own (`packages/core/src/time.ts`) fails `r09`, `r10` and the daily counts; this was tried on 2026-12-09.

## The same questions, asked of an agent

Hapsu's users are agents, so the documented SQL passing is half the answer: an agent must also arrive at that SQL from the docs alone. To test that:

1. `pnpm harness quality --protocol <p> --out <dir>`.
2. Give a fresh agent only `docs/guides/sql-guide.md`, the `--sql` command above, the project ID and the data period (2026-11-09 to 2026-11-30 UTC). It must not see this directory.
3. Ask it the questions in `questions.ts` by their titles, and ask what in the guide was missing or misleading.
4. Compare its answers with `want` in `<dir>/report.json`.

On 2026-12-09 two agents (one per protocol) answered 12 questions each and got all 24 right; both found the "Latest user traits" gap on their own.

## What it does not show

- **Basin SQL.** The SQL runs on DuckDB with the guide's functions emulated. DuckDB accepts more than Basin SQL, and nothing here measures scan cost. `json_get_float` is emulated as reading whole numbers too, which is what the guide says and what work plan task M7 has yet to confirm on Basin.
- **Situations the scenario leaves out.** A phone handed over without an SDK reset (the documented case in which the next person's anonymous events go to the previous account), and backend events that carry both an account ID and an anonymous ID (the only source of `observed` edges). Both exist in the recorded identity journeys; neither is simulated.
- **SDK behaviour the recordings lack.** Events are shaped from the fixtures and from what `scenario.ts` assumes the SDKs do. A wrong assumption there is a wrong test.
- **Requests the Worker does not accept at all.** An SDK version that posts to another endpoint has no renderer until someone writes one; `pnpm harness drift` is the check that notices new SDK versions.
- **Other SDKs and hand-written clients** of the same protocols.
