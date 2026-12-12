# Design Draft: Protocol Verification Harness

> **Architecture design record (implemented):** For day-to-day harness commands and current coverage, see [`harness/README.md`](../../harness/README.md).

- **Status:** Draft 7, approved in principle (2026-12-05). The five decisions of §14 were confirmed by human decision on 2026-12-05 and are reflected in `docs/hapsu-project-brief.md` (amendment 2 of that date), the GitHub issues for track H and `AGENTS.md`. Built and merged in PR #11 (2026-12-07): the tasks of §15 are done except H12, H6a, H9 and H7, whose remaining work is tracked in [GitHub issues](https://github.com/kmsbernard/hapsu/issues) using [the issue workflow](../issue-tracking.md). The text below is the design as approved and still speaks of the tasks as pending; §16 lists what was unverified at that time.
- **Goal:** An agent working unattended on a protocol adapter or on the import tool produces better work because of this harness. Concretely, the agent:
  1. finds out early, and by itself, when its change is wrong;
  2. can tell a wrong change from an unavailable environment;
  3. cannot make a failing check pass without fixing the cause, unless it leaves a visible trace;
  4. can state truthfully what it did and did not verify.
- **Second goal:** Adding a service costs a manifest and thin drivers, not another set of hand-written replay tests, and touches no shared code (§13).
- **Recording (brief amendment 15, 2026-12-09):** Unattended simulator and emulator recording on a recording Mac (iOS Simulator and Android Emulator; no physical device, no store account, no real purchase), and vendor deliveries triggered on a throwaway project. A local coding agent runs every step that can be code; the rest are instruction docs for that agent.
- **One structure:** The harness is the same for every service: the same two verifications (ingest and import) at the same three levels, the same module, the same command, the same project roles (§1). What a service cannot do yet is a stated state of a cell, never a missing part of the structure.
- **Scope:** Every ingest source that has an adapter, which today means the SDK protocols (Segment, PostHog, and Mixpanel next) and the webhook sources (RevenueCat); and the history import.
- **Stream schemas:** untouched. Nothing here is gated on G2.
- **Review:** Drafts 1 to 3 were each reviewed by a separate Gemini session against the goal above. Draft 2 fixed the first review's findings and, by the second review, had grown too heavy and introduced errors of its own. Draft 3 corrected those and cut or deferred what did not earn its cost (§15, "Cut"). The third review judged draft 3 ready for a lead decision once five specific changes were made; draft 4 is draft 3 with those changes and nothing else. Draft 5 follows a review of how the design holds up as more services are added (webhook sources, vendors on an existing protocol, new kinds of sender, further imports); its changes were approved by a human on 2026-12-05. Draft 6 makes the structure uniform across services after the human decision of the same day that every service must get the same harness for ingest and for import, that a Segment import is a planned product feature, and that each service may have two written projects. A fourth review session read draft 6 and judged it to meet the goals and the one-structure requirement once five changes were made; draft 7 is draft 6 with those five and four smaller ones. One recommendation was not followed: deferring Segment's ingest level 3 (H13) for the sake of cost. It stays in phase 2, behind what H0 finds, because a maintainer requires the same verification for every service. The claims the reviews made about the code were checked. Nothing in this document was run; it is a reading of the code at commit `aa21406`.

---

## 1. One Harness, the Same for Every Service

The harness verifies two things about a service, each at three levels. This grid is the whole structure, and it is the same for Segment, PostHog, Mixpanel and every service added later.

| Level | **Ingest**: does Hapsu store what this service's senders send? | **Import**: does Hapsu bring over what this service already holds? |
|---|---|---|
| **1. Recorded** (every commit, no network) | Recorded traffic replayed through the Worker (§7) | Recorded export lines replayed through the import's normalizer (§9.3) |
| **2. Live source, local Hapsu** | Real senders run against a local Worker and recorded (§8) | A real export of seeded history run through the normalizer locally (§9.2) |
| **3. Against the real service** | The same requests sent to the service and to Hapsu, and the two compared (§9.1) | The real import command, run from the service into a temporary instance (§9.4) |

What each level is checked against:

| Level | Source of truth |
|---|---|
| 1 | Evidence recorded at levels 2 and 3, frozen |
| 2 | The real sender, run unmodified; the service's real export |
| 3 | The real service; and, for import, history we seeded ourselves and so know exactly |

**What "the same" means**

- **One module shape.** Every service has a service module with the same members (§6.2). None is optional.
- **One command.** `pnpm harness verify <service> ingest|import [--level 1|2|3]`.
- **One set of project roles.** Every service has a `scratch` project for ingest, a `seeded` project for import, and a `sample` project where an existing one with real data is available (§9.5).
- **One report.** `coverage` lists all six cells for every service, each with a state.

A service never lacks a cell. A cell that cannot run has a state that says why:

| State | Meaning |
|---|---|
| `ready` | Built and runnable |
| `planned` | A harness task builds it (§15) |
| `no tool` | The Hapsu feature it would test does not exist yet. The cell is defined and its checks are already written; it becomes runnable when the feature is built |
| `n/a` | Cannot apply to this service, with the reason |
| `unverified` | Depends on something the vendor probe (H0) has to measure first |

**Where each service stands** (nothing is built yet, so no cell is `ready`):

| Cell | Segment | PostHog | Mixpanel | RevenueCat |
|---|---|---|---|---|
| Ingest 1 | `planned` H1a (fixtures exist) | `planned` H1a (fixtures exist) | `planned` H3, then the adapter task | `planned` H12 |
| Ingest 2 | `planned` H2a, H2b (recorders exist) | `planned` H2a, H2b (recorders exist) | `planned` H3 | `planned` H12; the Mac agent triggers test-environment deliveries on a throwaway project |
| Ingest 3 | `planned` H13; `unverified`: how to read back what Segment kept | `planned` H6b | `planned` H5; `unverified`: export on the free plan | `n/a`: the vendor is the sender, so level 2 already is the real service |
| Import 1 | `no tool`: `hapsu import segment` is planned | `planned` H6a; `unverified`: export on the free plan | `planned` [#233](https://github.com/kmsbernard/hapsu/issues/233), since built: `MixpanelImportSpec` replays a sanitized live `/export` and `/engage` recording from `mixpanel/scratch` (`fixtures/mixpanel/export/v2/2026-12-12.*`; current state in `harness/README.md`) | `n/a`: a webhook source's own history is a non-goal (brief §5) |
| Import 2 | `no tool` | `planned` H6a; `unverified` as above | `planned` [#246](https://github.com/kmsbernard/hapsu/issues/246); seed day `2026-12-12` in `mixpanel/seeded` is readable from `2026-12-15T00:00Z` | `n/a` |
| Import 3 | `no tool` | `planned` H9; `unverified` as above | `planned` #246; `workflow_dispatch` only, after cost approval | `n/a` |

The differences in this table are differences of state, not of structure. Segment's import column is empty of results because Hapsu has no Segment import to test, not because the harness treats Segment differently. When that import is built, its task supplies an `ImportSpec` (§9.4) and starts seeding its project, and the three import cells run the checks that already exist for PostHog. No check is written per service. The spec itself may have to grow for a source unlike PostHog's; that is where a new import's differences go.

**Names used in the detail sections.** The mechanisms behind the cells were named before the grid was drawn: "tier 0" is level 1 of both columns, "tier 1" is ingest level 2, "check A" is ingest level 3, "check C" is import level 1, "check B" is import level 2 and "check D" is import level 3.

---

## 2. What Exists Today

**Already protocol-neutral**

| Piece | Where |
|---|---|
| Adapter contract on the Worker side | `apps/ingest/src/adapters/types.ts` (`ProtocolAdapter`, `IngestRoute`, `AuxRoute`) |
| Stand-in for the stream bindings that makes rows observable locally | `apps/ingest/contract/capture/worker.ts` (43 lines) |
| Fault scenarios and SDK driver abstraction for Python | `apps/ingest/contract/sdk/harness.py` (`FaultCase`, `SdkDriver`, `run_fault`) |
| Scenarios as data | `harness/recorders/rn/scenarios/scenarios.json` |
| TS stager → Python loader parity for the import, offline | `packages/cli/test/import-posthog.test.ts` (skipped without a word when the PyIceberg environment is absent: `describe.skipIf(!hasPyIceberg)`) |

**Duplicated, hard-coded or missing**

| What | Where |
|---|---|
| Three recorders. Two can answer a planned status; the web one cannot, so there is no retry table for any web SDK | `apps/ingest/contract/run.ts` (499 lines); `harness/recorders/rn/recorder/` (1,353); `harness/recorders/web/record.mjs` (361) |
| Four fixture shapes (below) | `fixtures/`; web recordings now live under `fixtures/segment/web/` and `fixtures/posthog/web/` |
| Five replay test files with per-protocol expectations written by hand | `apps/ingest/test/adapters/{segment,posthog}/fixtures.test.ts`, `apps/ingest/test/shell/{fixtures-e2e,recorded-rn,recorded-web}.test.ts` (1,965 lines) |
| Protocol names in harness code | `SDK_SCRIPTS`, `WRITE_KEYS` in `contract/run.ts`; `Sdk`, `classifyPath`, `rewriteKeys`, `FAKE_KEYS` in `rn-recorder/recorder/lib.ts`; `sdks` in `scenarios.json`; both batches in `e2e/src/fixture.ts`, `stage-ingest.ts`, `stage-mcp.ts`, `stage-cleanup.ts` |
| Three maps from fake key to project ID that do not agree | `apps/ingest/test/write-keys.json` (`proj_segment_py`, …), `contract/run.ts` (`contract_segment`, …), `rn-recorder/recorder/upstream.ts` (`rn_segment`, …) |
| Fixed ports in the web recorder | `harness/recorders/web/record.mjs` (18765, 18766). Two agents cannot record at once |
| Fixtures no test replays | `fixtures/{segment,posthog}/python/*-contract/` |

The four fixture shapes:

| Shape | Body stored as | Wire bytes kept | Receive time |
|---|---|---|---|
| Segment Python (`fixtures/segment/python/`) | Parsed JSON | No. Gzip requests are re-compressed at replay | `receivedAt` |
| PostHog Python and constructed RN (`fixtures/posthog/`) | UTF-8 text | Only for gzip requests | None; the tests use a constant |
| RN recorded (`recorded-android/`, `recorded-ios/`) | Parsed JSON (Segment) or text (PostHog) | As above | Segment only |
| Web (`fixtures/segment/web/`, `fixtures/posthog/web/`) | One request per file (Format 2). The old multi-request files in the removed recorded-web directory were split | Yes | None |

---

## 3. Principles

1. **The wire bytes are the fixture.** Stored exactly as the SDK sent them.
2. **An expectation does not come from the code under test.** Rows generated by an adapter show that it changed, never that it is right. Checks that need no stored rows run first (§7.2).
3. **Recording does not need an adapter.** Mixpanel I12 precedes I13.
4. **Protocol knowledge lives in the manifest.** Shared code asks the manifest; it names no protocol, no vendor and no kind of sender, and has no list that a new service must be added to.
5. **A result says what it covered**, and separates a failed check from one that could not run.
6. **Every way to silence a failure is visible** to the reviewer without the agent's cooperation.
7. **An unknown request is a finding.** Recorded and reported, never dropped.
8. **Runs do not interfere.** Several agents in separate worktrees can run any local tier at once.
9. **Every service gets the same harness.** The same grid, module, command and roles. A cell that cannot run says why; none is absent (§1).
10. **Smallest thing that serves the goal.** The existing recorders are taught to read the manifest where they stand. Merging them into one is deferred until it pays.

---

## 4. How an Agent Uses It

### 4.1 Commands

| Command | Purpose |
|---|---|
| `pnpm harness verify <service> ingest\|import [--level 1\|2\|3]` | The one entry point, identical for every service: runs that cell of the grid (§1), or prints its state and reason when it cannot run. The commands below are the pieces it calls |
| `pnpm harness check [--protocol P] [--sender S] [--fixture F]` | Tier 0 for the selection: a thin wrapper that runs the replay suite in `apps/ingest` with a filter. With `--fixture` it prints that request's decoded body, the rows, the rejections with reason codes, and each failed expectation |
| `pnpm harness preflight` | What can run here and now, per tier: tools (`uv`, Docker, the PyIceberg environment, a browser engine), credentials, the state directory, request budget, approval on record. The first thing an agent runs |
| `pnpm harness inventory <protocol>` | What the corpus contains: every JSON key path by sender, with value types and examples; and the fill rate of every row column by sender. Input for writing a mapping, and where a column that is NULL for a whole sender shows |
| `pnpm harness rows update --expect <columns> --reason <text>` | Regenerates golden rows under the guard of §7.4 |
| `pnpm harness record <protocol> [sender] --mode payloads\|faults` | Tier 1 (§8) |
| `pnpm harness seed <service>` | Writes the day's slice to the service's seeded project. Run by hand for a new generator version or a new seeded day, not as a daily job (decision B4, §9.2) |

Which check belongs to which change is a static table in `AGENTS.md` (the content of §4.3), readable before the first edit. Deriving it from a diff was considered and dropped: a fresh branch has no diff, and path rules miss changes in shared code such as `packages/core`.

### 4.2 Verdicts

| Where | Exit codes | Why |
|---|---|---|
| Level 1 of both columns (`pnpm check`, `harness check`) | 0 `PASS`, 1 `FAIL` | It needs nothing external, so it can always run. It is vitest, which has no third code |
| Levels 2 and 3 (`record`, `verify`, the import run of `e2e/`) | 0 `PASS`, 1 `FAIL`, 2 `BLOCKED_ENV` / `BLOCKED_CREDENTIALS` / `BLOCKED_RATE_LIMIT` / `BLOCKED_STALE_SEED` / `BLOCKED_APPROVAL` / `BLOCKED_NEEDS_HUMAN` | A check that could not run says nothing about the change |

Every run writes `report.json` (tier 0 through a vitest reporter) with:

- `coverage`: per sender and tier, what ran, what was skipped and why, and what only a person can do. A test that skipped itself counts as skipped here, which today's silent `skipIf` on the import parity test does not.
- `waivers`: every escape hatch that differs from the merge base (§7.5).
- `failures`: grouped (§7.4), never one entry per fixture.

A blocked check is never reported as passed. In CI, exit 2 is a warning with the report attached, not a red build, except when the secrets for import verification or the nightly staging E2E are empty: those jobs exit non-zero and stay red until the secrets exist (maintainer decision 2026-12-09; this replaces the exit-2 warning for the empty-secrets case). A `BLOCKED_STALE_SEED` that lasts more than two days raises a separate alert.

CI computes `waivers` and the golden-row change summary against the pull request's base and publishes them in the job summary. The reviewing session reads them there, so they do not depend on the agent copying them into the description.

### 4.3 Tasks

| Task | Inner loop (seconds to a few minutes) | Before review | Needs a person |
|---|---|---|---|
| **Record a new protocol before its adapter exists** (Mixpanel I12) | Write the wire part of the manifest and a driver; `record --mode payloads` against the stub upstream; read the unknown-request list | `record --mode faults` | Native senders: the dev Mac (simulator or emulator), not a person |
| **Implement an adapter from recordings** (I13) | `inventory`; write the brief's mapping-table tests; `check` until layers 1 and 2 pass | First `rows update` (column distribution published by CI); `record` against the real Worker; `verify <service> ingest --level 3` | Mapping questions the brief does not answer |
| **Change a mapping rule** | Edit; `check` fails with a grouped summary; confirm the groups are the intended ones; `rows update --expect … --reason …` | `verify <service> ingest --level 3` if the rule touches what the service also decides (time, duplicates, identity) | — |
| **React to a new SDK version** | Bump the pin in the manifest; `record --mode payloads`; read the normalized difference (§11) | `record --mode faults`; commit the new fixture directory | The dev Mac: native senders |
| **Change the import** (`packages/cli/src/import/`, `apps/jobs`) | The existing local suites, the stager → loader parity test included, and `verify <service> import --level 1` | `verify <service> import --level 2`, then `--level 3` | Approval on record for level 3 |
| **Add a protocol** | The first two rows, in that order; `check` also runs the manifest conformance checks (§6.5) | — | The mapping decision |
| **Add a webhook source** | Manifest with a vendor sender; `render` from the vendor's published samples gives constructed fixtures; mapping-table tests; `check` | First `rows update` | Test-environment deliveries on a throwaway project (designated-approver approval within the project's cost ceiling) |

### 4.4 Across sessions

An agent starts every session knowing nothing of the last one, and runs the harness again. Nothing has to be set up or cleaned for that, because nothing the harness needs lives in a session.

| What persists | Where | Set up by |
|---|---|---|
| The vendor projects and what is in them | At the vendor | A person, once (H0) |
| Which project has which role; the request ledger; the cost approval | The state directory, `~/.local/state/hapsu-harness/` by default (§9.5): outside the repository, the same for every worktree | A person, once; the harness keeps the ledger |
| Credentials | `credentials.env` in that directory, mode `0600`, or the environment | A person, once |
| Fixtures, export fixtures, the seed generator | The repository | Tasks, by commit |

A session then does this:

1. `pnpm harness preflight` reads the state directory and says which cells can run. A new worktree needs no preparation: nothing the harness needs lives in it.
2. Levels 1 and 2 touch no vendor project. Most sessions end here.
3. Ingest level 3 writes a few dozen probes to the `scratch` project under a new `run_id`, reads back only what carries that `run_id`, and leaves them there. The next session uses another `run_id`. Nothing is deleted and nothing needs to be.
4. Import levels 2 and 3 write nothing to a vendor. They read the most recent readable days of the `seeded` project, which the scheduled seed job filled, and recompute what those days must contain from the generator in the repository. Every session on a given day reads the same days and expects the same contents.
5. Import level 3 does create something each time: a temporary Cloudflare instance, torn down at the end. Vendor projects are reused; the Hapsu instance never is.

What can interrupt this, and how it shows: a seed job that missed a day (`BLOCKED_STALE_SEED`), a vendor's request limit shared with other sessions (`BLOCKED_RATE_LIMIT`), and a project that outgrew its plan, which needs a person to create a new one and list it.

---

## 5. Architecture

```
 drivers                 recorders (existing, manifest-driven)        every commit
 ───────                 ────────────────────────────────────         ────────────
 python (uv)        ───▶ contract/run.ts     ┐
 web (Playwright)   ───▶ web-recorder        ├─▶ fixtures (format 2) ─▶ replay (vitest)
 rn (Expo app)      ───▶ rn-recorder         ┘        │                 layer 1 invariants
                           │ upstream: stub           │                 layer 2 call facts
                           │   or hapsu-ingest        │                 layer 3 golden rows
                           ▼                          │
                         shared library               ├─▶ oracle ─▶ real service ─▶ compare
                         (manifest, fixture writer,   └─▶ drift  ─▶ re-record ─▶ compare
                          key check, result schema)
```

The three recorders stay where they are in phase 1. What changes is that each asks the manifest for classification, decoding and keys, writes fixtures through one writer, and reports through one result schema. Adding a protocol then touches no recorder code. Folding the three proxies into one removes duplication but adds nothing an agent can use, so it is a phase 3 clean-up (§15).

---

## 6. Manifests

Three kinds of module, so that each kind of addition touches one of them and no shared code.

| Module | Answers | One per | Examples today |
|---|---|---|---|
| **Protocol manifest** | How does traffic for this adapter look, and who sends it? | Adapter: an SDK protocol or a webhook source | `segment`, `posthog`, `revenuecat`; `mixpanel` next |
| **Service module** | How do we talk to the vendor: its projects, its export, its import? | Service, without exception (§6.2) | `segment`, `posthog`, `mixpanel`, `revenuecat` |
| **Runtime** | How is one kind of sender installed, driven and version-checked? | Way of running a sender | Python (uv), browser (Playwright), RN (Expo app), vendor webhook |

A protocol and a service are different things even when they share a name. Segment the protocol is a wire format; Segment the service is a vendor with workspaces, sources and an archive. Another vendor whose SDKs speak the Segment protocol would be a second service, with senders in the Segment manifest and no new protocol.

### 6.1 Protocol manifest

The wire part is enough to record; the adapter is attached later.

```ts
export interface ProtocolHarness {
  /** A plain string: usable before the value exists in `source_protocol`. */
  readonly protocol: string;
  readonly wire: WireSpec;
  readonly senders: readonly Sender[];
  /** Absent until the adapter exists. Recording and fixture storage work without it. */
  readonly adapter?: ProtocolAdapter;
  /** Scenarios only this protocol has (Mixpanel profile operations, for example), beside the core journeys of §8. */
  readonly scenarios?: readonly Scenario[];
  /** Adapter routes and core journeys with no fixture yet, each with a reason. A waiver (§7.5). */
  readonly uncovered?: readonly Uncovered[];
}

export interface WireSpec {
  /** Ingest or aux, and which sender. May read the query and headers: two protocols can share a path. */
  classify(request: RawRequest): { kind: "ingest" | "aux" | "unknown"; sender?: string };
  /** What the stub upstream answers on each route. These are the responses the adapter must later give (§7.2). */
  readonly stubResponses: readonly StubResponse[];
  /** Wire bytes → JSON, through whatever the protocol stacks: gzip, form field, base64. */
  decode(request: RawRequest): DecodedRequest;
  /** The events in one decoded request: ID if the protocol has one, kind, name. */
  events(decoded: DecodedRequest): WireEvent[];
  /** Every credential value in a request, wherever it sits. */
  findKeys(decoded: DecodedRequest, request: RawRequest): string[];
  /** Fake keys per sender. The only key values a fixture may contain. */
  readonly fakeKeys: Record<string, string>;
  /** Calls in wire form, built without an SDK: the single place a request is written by hand (§6.4). Several calls make one batch request where the protocol batches. */
  render(calls: readonly Call[], ctx: RenderContext): RawRequest;
}

export interface RenderContext {
  readonly key: string;
  readonly now: Date;
  readonly eventIds: readonly string[];
  /** For a signed webhook delivery: the secret to sign with. */
  readonly signingSecret?: string;
}

export interface Sender {
  readonly id: string;                 // "python", "web", "rn-ios", "rn-android", "rn-js", "webhook"
  /** Who produces the traffic: an SDK we drive, or the vendor itself (a webhook). */
  readonly kind: "sdk" | "vendor";
  readonly class: "client" | "server"; // decides the geo expectation (§7.2)
  /** A registered runtime (§6.3), by ID. */
  readonly runtime: string;
  readonly package?: string;           // absent for a vendor sender
  readonly version: string;            // the pin; for a vendor sender, the vendor's API version
  /** The `sdk_name` values this sender's rows may carry, which are not the package name. For a vendor sender, the name its adapter writes (`revenuecat-webhook`). */
  readonly reportsAs: readonly string[];
  /** Default `expect` for this sender's fixtures (§7.1), stated once instead of in every fixture. */
  readonly expect?: Partial<Expect>;
  readonly automated: boolean;         // false = needs the dev Mac or a vendor test environment; a person need not be present
  readonly host: string;               // where the recording runs (brief amendment 15). Not in the code yet
  readonly transport: "http" | "https-required";
  readonly steps: readonly StepKind[]; // scenario steps this sender can perform
}
```

- **Why `classify` is a function.** Mixpanel and PostHog both call `GET /flags/definitions`, so method and path alone cannot attribute a request.
- **Why `decode` is per protocol.** Mixpanel web sends `data=<URL-encoded base64 of JSON>`, Android may gzip that whole form body, and iOS sends a raw JSON array. The existing `rewriteKeys` only understands a JSON object with a `batch` array.
- **Why `reportsAs`.** `@segment/analytics-next` reports itself as `analytics.js`, `posthog-js` as `web`, and Mixpanel RN as `swift` or `android` after `reset()`.
- **Keys fail closed.** Drivers are configured with fake keys, so nothing is rewritten. If `findKeys` returns a value that is not in `fakeKeys`, the recording stops and nothing is written.
- **One credentials file.** A single file holds every test credential in the two forms the Worker reads them: write keys mapped to project IDs (`INGEST_WRITE_KEYS`, the fault-injection keys included), and per webhook source its entries of project, token and optional signing secret (`INGEST_WEBHOOK_<SOURCE>`). `apps/ingest/vitest.config.ts` binds both, which it does not do for webhook sources today, and the recorders and the manifests read the same file.
- **One pin.** `Sender.version` is the pin. Drivers that must repeat it (a PEP 723 script header, the RN app's `package.json`) are checked against it in tier 0.
- **`automated` and `host` (brief amendment 15).** `automated: false` means the sender needs the dev Mac or a vendor test environment. It does not mean a person is present. Senders also have a `host` field naming where the recording runs. The field is decided here; the type does not have it yet, and adding it is a later contract change.

**Webhook sources.** A webhook source is a protocol whose sender is the vendor (`kind: "vendor"`). Everything from the fixture format to layers 1 and 3 applies unchanged. What differs:

| Topic | SDK sender | Vendor sender |
|---|---|---|
| Who triggers a recording | A driver running scenario steps | A driver (the local Mac agent) triggers deliveries in the vendor's test environment on a throwaway project. Start with the dashboard control that sends a test event; a sandbox purchase comes later. A tunnel is opened for that session only, and the webhook is deleted or rotated right after. `BLOCKED_NEEDS_HUMAN` is only for a step with no agent path. Creating the project, opening a tunnel, and vendor cost are approved by a designated approver while the hapsu total stays within the project's cost ceiling; above that, a maintainer approves first, and the check stays `BLOCKED_APPROVAL` until that approval is recorded. The RevenueCat account is believed to be on Pro; that has not been verified |
| Keys | A fake write key | The token is one Hapsu generates, so a fake one is used and listed in `fakeKeys`. The signing secret is the vendor's: a recorded delivery only verifies with the secret it was signed with, so that secret is committed in the credentials file. It must belong to a throwaway vendor project whose webhook was deleted or rotated right after the recording. It never travels in a request, so `findKeys` and the key-location check (§6.5) do not concern it. Replay fixes `Date` at `received_at`, so a time-limited signature still verifies |
| Call facts (layer 2) | Marked calls | The events the person triggered, matched by kind, name and user; a vendor's payload cannot carry a marker |
| Acceptance check against the service | Check A | None: the service is the sender |
| Drift | New package version | Not detected: a vendor's API version has no registry to poll. `coverage` says so |

### 6.2 Service module

```ts
export interface ServiceHarness {
  readonly service: string;
  /** The protocol its senders speak. */
  readonly protocol: string;
  /** How to reach the service: send to it, read back what it kept, the questions to put to it. Ingest level 3 and the seeding for import. */
  readonly oracle: OracleClient | NotAvailable;       // §9
  /** What the import checks need to know about this service's import. Import levels 1 to 3. */
  readonly import: ImportSpec | NotAvailable;         // §9.4
}

export interface NotAvailable {
  readonly state: "no tool" | "n/a" | "unverified";
  readonly reason: string;
}
```

Every service has a module, and every module has both members. A member that cannot work yet is a `NotAvailable` with its reason, which is what `verify` prints and `coverage` records for the cells that depend on it. Adding the capability later replaces that value; nothing else changes shape.

### 6.3 Runtimes

A runtime knows how to install a sender at its pinned version, run scenario steps with it, write call facts, and, where there is a registry, look up the latest version for the drift job. Runtimes are registered by ID, so adding one (a Node server SDK, Flutter, a native app without RN) is a new module beside the others. It changes neither the `Sender` type nor any existing runtime.

Scenario steps are open in the same way, in the types as well: a step is a core step or any string a manifest names, not a closed union that a new protocol would have to be added to. The core steps are the canonical `event_kind` values and the lifecycle verbs of §8, which every protocol maps to because the row schema does. A call only one protocol has is a custom step, named in that manifest's `scenarios` and implemented by its drivers; its fact is matched by marker alone.

### 6.4 One place where requests are written by hand

Four things need a request that no SDK produced: a constructed fixture, an acceptance probe, a seeded history event and the nightly smoke batch. Each used to be its own hand-built payload per protocol (`fixtures/*/construct.py`, `e2e/src/fixture.ts`, and two more this design would have added). They are all `render` now:

| Use | Built from |
|---|---|
| Constructed fixture | `render(calls)`, stored with `origin: "constructed"` and the calls as its facts |
| Probe (ingest level 3) | `render(calls)`, then one deliberate alteration (a time in another unit, the same ID twice in one batch, an unknown key) |
| Seeded history (import levels 1 to 3) | `render(calls)` over the day's slice, delivered by the import's own `seed` (§9.4); the slice itself is the expectation (§9.2) |
| Nightly smoke batch | `render(calls)` as one batch, with the temporary instance's key |

For a webhook source the calls are the vendor's event types, rendered from its published samples and signed with `signingSecret`.

A rendered request imitates an SDK. It never replaces a recording: fixtures made from it are `constructed`, and `coverage` counts them apart from recorded ones.

### 6.5 Manifest conformance

With three protocols a thin manifest is noticed. With ten it is not, and every check downstream quietly covers less. Tier 0 therefore checks each manifest against the corpus:

| Check | Catches |
|---|---|
| Every ingest and aux route of the adapter is hit by at least one fixture, or is listed in `uncovered` with a reason. A path with and without its trailing slash counts as one route | An adapter path nothing exercises |
| Every sender has every core journey it can perform, or the journey is listed in `uncovered` | A sender recorded once, partially |
| Exactly one manifest claims each fixture's request, and it is the fixture's own | Two protocols on one path. Today the RN recorder attributes `POST /track` and `/engage` to PostHog (`rn-recorder/recorder/lib.ts`), which the PostHog adapter does not serve and which are exactly Mixpanel's paths |
| Wherever a sender's fake key occurs in a fixture, `findKeys` reports it. The search is over the decoded request, and over the decoded form of a Basic authorization header, which carries the key in base64 | A key location `findKeys` does not know. The fail-closed rule is only as good as `findKeys`, and a real key in an unknown location would be committed |
| The stub has an answer for every route `classify` knows | An SDK left hanging during a recording |
| `render` output for each call a sender of the manifest can perform (its `steps`) decodes through the manifest's own `decode` and `events` | A renderer that drifted from the decoder |

---

## 7. Fixtures and Replay

### 7.1 Format 2

`fixtures/<protocol>/<sender>/<version>/<origin>/`, where `<origin>` is `recorded`, `recorded-<platform>` or `constructed`. One file per request, a sibling rows file once an adapter exists, one calls file per scenario, and — for browser recordings driven by `harness/recorders/web/record.mjs` — one sibling `<scenario>.meta.json` holding the independently observed browser DOM locations (`pages`) and per-sequence checkpoint names (`checkpoints`) consumed by `apps/ingest/test/shell/recorded-web.test.ts` (ignored as auxiliary metadata by the generic replay, inventory, and drift loaders).

```jsonc
// identity-journey-03.json
{
  "format": 2,
  "scenario": "identity-journey",
  "seq": 3,
  "origin": "recorded",                        // or "constructed"
  "upstream": "stub",                          // or "worker"
  "wire": "original",                          // optional; omitted when "original", "reencoded" only for migrated pre-Format-2 captures lacking wire bytes
  "sender": { "id": "rn-android", "package": "…", "version": "…", "device": "Android 16 emulator" },
  "received_at": "2026-12-05T01:02:03.456Z",
  "client_ip": "192.0.2.10",                   // replayed as cf-connecting-ip
  "request": {
    "method": "POST", "path": "/track/", "query": "",
    "headers": { "content-type": "…" },        // allowlist; never cookies
    "body_base64": "…",                        // the bytes on the wire, unchanged
    "body_text": "…"                           // decoded, for reading and diffs; checked against body_base64
  },
  "response": { "status": 200, "headers": { "access-control-allow-origin": "…" }, "body": 1 },
  "expect": { "rejected": [], "discarded": {}, "time_basis": ["client", "corrected"], "geo": true }  // sender defaults, overridden here when a fixture differs
}
// identity-journey-03.rows.json — written by `rows update` in the replay environment, never by a recorder
{ "events": [ … ], "identity_edges": [ … ] }
// identity-journey.calls.json — written by the driver: what it asked the SDK to do
{ "calls": [
    { "marker": "identity-journey#1", "kind": "track", "name": "Order Completed" },
    { "kind": "identify", "user": "u-1", "edge": true },
    { "marker": "identity-journey#3", "kind": "track", "name": "Plan Changed", "user": "u-1" }
] }
```

Recorded URLs keep the ephemeral port the recording used. Nothing in replay binds a port, so it needs no placeholder.

### 7.2 What replay asserts, in order

For every fixture, with `Date` fixed at `received_at`, `cf-connecting-ip` set to `client_ip`, a fixed `request.cf` (and a second one for the geo invariant), and the per-isolate caches (`observedEdgeCache`, `quarantineSampler`) cleared first.

**Layer 1 — invariants.** No per-protocol code, no stored rows.

| Invariant | Catches |
|---|---|
| Status and body equal the fixture's recorded `response`, on every method and on ingest and aux routes alike. CORS is checked for what a browser needs, not header by header: the request's origin is echoed, credentials are allowed, and a preflight's answer covers the method and headers it asked for | A response an SDK would not accept. For fixtures recorded against the stub, the recorded response is the stub's, which the real SDK accepted; comparing with the adapter's own `success()` would test it against itself. Exact header equality would fail for no reason: the web recorder's stub sends the allow-methods and allow-headers lists on every response, the Worker only on a preflight |
| Every row passes `eventsRowSchema` / `identityEdgesRowSchema` | Rows Pipelines would drop silently |
| Rejected and discarded events equal the fixture's `expect` exactly, which is empty unless declared | An adapter that quarantines what it cannot parse |
| Rows = input events − declared rejections and discards; where the protocol sends event IDs, the `event_id` set of the rows equals the IDs of those events | Lost and duplicated events |
| `time_basis` of every row is in the fixture's `expect.time_basis`, by default `client` or `corrected` | A wrong time unit. Seconds read as milliseconds land in 1970, which `resolveTime` turns into `invalid` with `occurred_at = received_at`, so a check on `occurred_at` alone would pass |
| `source_protocol` is the manifest's; `sdk_name` is in the sender's `reportsAs`, or NULL where the fixture declares it (a Mixpanel `/engage` update may carry no `mp_lib`) | Mis-attribution |
| Each fixture is replayed under two different `request.cf` locations and client IPs. For a `server` sender the rows are identical in both. For a `client` sender `country_code` is the location's country in each. A client fixture that declares `geo: false` (PostHog `$geoip_disable`, Mixpanel `/engage`) is held to the server rule instead, so an adapter that ignored the opt-out would fail it | Geo applied to server traffic. An earlier wording, "`country_code` is NULL for a server sender", was wrong for sources that carry a country of their own: RevenueCat rows take it from the storefront (`revenuecat/normalize.ts`). Independence from the request's location holds for every source and needs no knowledge of any |
| No key value appears in any row or in any log line | Credential leaks |
| Second pass with strict privacy settings: no IP, user agent or URL query from the input appears in any row or log line. Presence is confirmed per sender, not per fixture: every client sender's fixtures carry `client_ip`, and every web sender's corpus contains at least one user agent and one URL query | Privacy regressions. Without the presence check the pass is empty for a sender whose input never had the marker; demanding all three of every fixture would fail Python and RN fixtures, which have no URL |

The response, log and privacy checks exist today only in the hand-written `recorded-rn.test.ts` and `recorded-web.test.ts`. Draft 1 dropped them.

**Layer 2 — call facts.** `*.calls.json` lists what the driver asked the SDK to do. Each call that can carry a property is sent with a unique marker (`hapsu_step`), so matching a call to its row needs no knowledge of the protocol.

| Fact | Check on the scenario's rows, collapsed by `event_id` |
|---|---|
| A call with a marker | Exactly one row carries the marker in `properties` or `traits`; its `event_kind` equals the call's kind; for a track, its `event_name` equals the name |
| `user` on a call | That row's `distinct_id` or `user_id` equals the user |
| An identify or alias call (neither can carry a marker in every SDK) | A row of that `event_kind` whose `distinct_id` or `user_id` is the user |
| An event a person triggered at a vendor (its payload cannot carry a marker) | A row with the call's `event_kind` and `event_name` whose `distinct_id` or `user_id` is the user |
| `edge: true` (client senders) | An `identity_edges` row whose `to_id` is the user |

This layer is deliberately narrow. It is independent of the adapter and of the agent, and it catches lost calls, duplicated rows, wrong kinds and names, and identity that did not attach. It does not check how a column is mapped: draft 2 tried to (view names, moved properties, anonymous-ID chains, event time against the step time), and each of those turned out to differ legitimately between protocols, which would have made the facts a second copy of the brief's mapping table. Column mapping is covered by the brief-table tests, by the first-generation review (§7.4) and by check A.

Rows no call claims (SDK lifecycle events, for example) are allowed and counted as `unclaimed`.

**Layer 3 — golden rows.** The rows equal `*.rows.json`. A regression net across every recorded payload of every SDK.

The row-by-row tests of the brief's mapping tables (`test/adapters/<protocol>/`) stay hand-written and remain the Definition of Done.

### 7.3 Fixtures without an adapter

A fixture recorded against the stub has no rows file. Until the manifest has an adapter, tier 0 checks that it decodes and contains only fake keys, and reports `unadapted: <count>` in `coverage`. It is neither skipped silently nor a failure.

When the adapter arrives (I13), layers 1 and 2 apply at once, and the stub's recorded responses become what the Worker must answer. The faults only the real Worker produces (its own 401, 413 and 503) are then handled in two ways:

- **Automated senders** are recorded again against the Worker.
- **Native senders** are not. Tier 0 asserts that the Worker's response in each of those cases equals, byte for byte, the planned response the SDK was recorded against. Equal responses mean the recorded reaction still applies, without another device session.

### 7.4 Changing golden rows

`rows update` is the main way an agent could turn a failure green without fixing anything.

1. It refuses to write rows for a fixture whose layer 1 or layer 2 fails.
2. It takes the columns the change is meant to affect (`--expect`) and a reason (`--reason`). A difference in any other column fails the update. Columns and reason are written to a committed change note beside the rows.
3. The change is summarized by column, change pattern and sender: `view_name: NULL → "<title>"`, 37 rows, senders `rn-ios`, `rn-android`, sample `identity-journey-03`.
4. **First generation** (a new adapter) has no "before", and the guard of step 2 cannot apply. The summary is then the value distribution of every column per sender. This is the one place where an agent's rows are accepted on review alone, so CI publishes that table in the job summary and the reviewing session is expected to read it: a wrong `platform` or an always-NULL column shows there.

An agent can still list every failing column in `--expect`. The guard does not prevent that; it makes it visible, because CI prints the columns, the reason and the summary from the committed note and the diff.

`check` prints failures in the same grouped form: a mapping change that touches 120 fixtures produces a few lines.

### 7.5 Waivers

Anything that can make a failure disappear without a code fix is a waiver:

- golden rows changed (with the columns and reason of §7.4);
- a fixture's `expect` (declared rejections, discards, time bases, geo);
- a `*.calls.json` or a scenario changed or removed;
- a sender's unsupported step and its `n/a` reason;
- an entry in a manifest's `uncovered` list (§6.5);
- a row in an oracle comparison table (§9).

CI lists every one that differs from the pull request's base (which needs the full history, not the default shallow checkout). Adding a waiver is legitimate; adding one unseen is not.

### 7.6 Existing fixtures (migrated to Format 2)

> **Updated 2026-12-07:** All pre-existing Segment and PostHog fixtures (Python, React Native, `*-contract/`, and `recorded-web/`) were migrated on disk to Format 2 under `fixtures/<protocol>/<sender>/<version>/<origin>/`, with multi-request web golden rows split into per-request `*.rows.json` files. The legacy in-memory loaders, `legacy-sidecars.json`, `MultiRequestRowsFile`, and recorder legacy output modes have been removed; `loadFixtureFile` accepts Format 2 exclusively.
>
> Migrated `recorded` files whose pre-Format-2 captures did not store original wire bytes carry `"wire": "reencoded"` (omitted on native Format 2 captures and `constructed` fixtures). Those files stay replayed identically through Layer 1 and Layer 3, and lose `"wire": "reencoded"` + gain `*.calls.json` when their SDK is next recorded. Retention: only the latest recording per sender is kept, plus any pinned backward-compatibility sender (`segment/rn-legacy` 2.20.5). Brief amendment 15: the archived Python captures are replaced now by the `all-call-types` journey; the React Native ones are replaced when they are next recorded. `harness/reencoded-wire.json` is edited in that same pull request (the ratchet in `harness/test/reencoded-wire.test.ts` fails if the set grows or shrinks) and is not changed merely by this decision. If `segment/rn-legacy` 2.20.5 will not build, that pin is waived with a written reason. Fields a simulator cannot produce stay `constructed`, with a waiver. Session replay (the `misc` scenario) is waived.

---

## 8. Scenarios, Faults and Recording

| Kind | Values |
|---|---|
| Core steps | The canonical kinds `track`, `identify`, `page`, `screen`, `group`, `alias`; the lifecycle verbs `reset`, `flush`, `background`, `foreground`, `restart`, `wait` |
| Custom steps | Named by a manifest's own scenarios (§6.3): `set_profile` for Mixpanel's profile operations, for example |
| Journeys | every call type; anonymous → identify A → identify B → reset; a batch larger than the SDK's batch size; non-ASCII text and numeric IDs; app lifecycle |
| Faults | 400, 401, 413, 429, 429 with `Retry-After`, 503, dropped connection; each persistent and first-attempt-only |

**Drivers write call facts.** A driver adds the marker to each call and writes `*.calls.json`. Scenarios place profile updates after an identify, because Mixpanel's client SDKs hold them until the user is identified. New drivers (Mixpanel) do this from the start. The existing Python scripts and web page gain it when their SDK is next recorded; until then their fixtures are legacy (§7.6).

**Two modes.** The Python suite takes about 5 minutes today because the fault scenarios wait out real backoff, and one case may wait up to 420 s.

| Mode | Contents | Use |
|---|---|---|
| `payloads` | The journeys, no faults | Inner loop |
| `faults` | The fault matrix, with real waits | Before a version bump is committed; the drift job |

A run limited by a case filter is marked `partial_run` and its results cannot be committed, as today.

**TLS.** The Mixpanel Python SDK mounts its retry adapter only for `https` (from the Mixpanel plan's reading of the SDK source). Measured over plain HTTP it would show no retries, and that false table would be the evidence for a response-policy decision. A sender marked `https-required` is recorded through a proxy with a per-run self-signed certificate. Preflight ends in `BLOCKED_ENV` if such a sender is pointed at `http://`.

**No shared local state.** The Python and web recorders bind port 0. Recordings go to a scratch directory; moving them into `fixtures/` is a separate explicit step. The RN recorder stays one session per machine (it uses `adb reverse`). The Mac agent runs it.

**Unsupported steps.** A step a sender cannot perform is `n/a` with a reason (the Mixpanel Python SDK sends `alias()` to `api.mixpanel.com` regardless of configuration) and counts as a waiver.

**Results.** One schema for every sender, merging `contract/results/*.json` and `rn-recorder/results/*.json`: `happy_path`, `aux_calls`, `unknown_requests`, `retry_table`, `fault_scenarios`, `differences_from_responses_ts`, `coverage`, `verdict`.

---

## 9. Level 3 and the Import Checks

These are the cells that need the real service: ingest level 3 and import levels 1 to 3. They work through the service module's `oracle` (§6.2), which is the same interface for every service.

```ts
export interface OracleClient {
  /** Credentials present, project listed under the role this call needs, request budget left. */
  preflight(): Promise<OraclePreflight>;
  /** The questions put to the service, each a rendered call (§6.4) with one alteration: time unit, duplicate, unknown token, malformed body. */
  probes(args: { runId: string; now: Date }): Probe[];
  /** Deliver rendered requests to the service: its host, and the real token in place of the fake one. */
  send(requests: RawRequest[], role: "scratch" | "seeded"): Promise<SendResult[]>;
  /** What the service kept. An export API where the service has one (PostHog, Mixpanel); where it has none (Segment), a destination that forwards events to a store the harness reads. */
  export(window: TimeWindow, runId: string): AsyncIterable<StoredEvent>;
}
```

| Cell | Mechanism | What it does | Answers |
|---|---|---|---|
| Ingest 3 | **Check A**, acceptance differential | Sends the same requests to the service and to local Hapsu and compares responses, which events each side kept, and fields (name, IDs, time, duplicates) through a per-service comparison table | Mixpanel's undocumented seconds-versus-milliseconds rule; what a service answers to an unknown token (evidence for Decision 1 of the Mixpanel plan); how each service treats a repeated event ID |
| Import 1 | **Check C**, export fixtures | Export lines saved from import level 2, replayed every commit (§9.3) | Whether a change to the import's normalizer still handles what the service really exports |
| Import 2 | **Check B**, import round trip | Export of seeded days → the import's normalizer → compare with the expected slice, and with the rows the live path produces for the same events | Correctness of the normalization an import applies, and live-versus-import parity with the service's real enrichment |
| Import 3 | **Check D**, seeded import on a temporary instance | The real import command from the seeded project into a temporary instance; Basin SQL results compared with the expected slice (§9.4) | Whether the whole remote pipeline is complete and repeatable, against a known answer |

Every intended difference between the service and Hapsu is a row in the comparison table with a reason and a brief reference. A difference not in the table fails the run; a new row is a waiver.

Which of these cells can run for which service today is the table of §1.

### 9.1 Check A sends probes

Recorded fixtures cannot be replayed at a service: Mixpanel's `/track` takes only the last 5 days, and PostHog's export omits events whose timestamp is more than 7 days before arrival. Check A therefore sends probes: a few dozen requests per service, each a rendered call (§6.4) with the current time and one deliberate alteration, aimed at one question and tagged as harness traffic.

Earlier drafts tried two other sources and dropped both. Rebasing the times inside recorded requests needed a lossless re-encoder for every wire format. Running real SDKs against the service through a tee put a real token inside an unmodified SDK (and so within reach of its logs), sent events no driver could tag, and could not work for the browser recorder, which blocks external requests by design.

Check A has two modes, because the first use of it comes before the adapter it is meant to test:

| Mode | Sends probes to | Compares | Used |
|---|---|---|---|
| `observe` | The service only | Nothing. It records what the service answered and what it kept | Before an adapter exists. This is how the Mixpanel measurements for Decision 1 of the Mixpanel plan are taken (H5) |
| `diff` | The service and local Hapsu | Responses, kept events and fields, through the comparison table | Once the adapter exists (I13), and from then on |

### 9.2 Seeding

How history gets into a seeded project depends on the service and is stated in its `ImportSpec` (§9.4). The rules below the first two bullets hold for every service; the two bullets are PostHog's case, the only import that exists.

A PostHog import cannot read what was seeded a moment ago:

- It selects rows by PostHog's receive time (`created_at`), so back-dated timestamps do not create earlier days. A project gains one day of history per day it is seeded.
- It accepts only closed days: `latestClosedDay = (now − 48 h).date() − 1 day` (`packages/cli/src/import/window.ts`), about three days back.

So seeding is not a daily job (human decision 2026-12-06, B4, recorded in `harness/import/h0-report.md`): checks reuse the latest closed seeded day, and `pnpm harness seed <service>` is run by hand only for a new generator version or a new seeded day. Checking stays a separate command.

- **A slice is a list of calls, a function of `(generator version, seed, UTC day)`.** The generator is in the repository, so the expected contents of a day are computed locally and never derived from what the export returns. The calls are the same neutral calls scenarios use; `render` turns them into requests for whichever service is being seeded.
- **Seeding leaves a marker.** Each run also sends a marker event with the generator version and seed. A check requires the marker of every day it reads. A missing marker, or a version the checker cannot reproduce, ends in `BLOCKED_STALE_SEED`.
- **A generator version outlives its days.** Changing the generator does not change what was already seeded. The previous version stays in the repository until every day it seeded has left the window the checks read; removing it earlier would block the import checks until days of the new version become readable, about three days for PostHog.
- **Delivery belongs to the import.** `ImportSpec.seed` delivers the slice in the way that makes it readable history for that import (§9.4). For PostHog that is the ordinary capture endpoint with current timestamps, at a fixed time well away from UTC midnight so that one slice lands in one `created_at` day.
- **The slice is the expectation.** The import checks compare what was imported with the calls: their event IDs, kinds, names, users and edges, as layer 2 does for a recording. No expected rows are written by hand. For the live-path parity of check C, the same rendered requests are run through the local Worker.
- **The seeded project receives nothing else.** Probes go to a different project (§9.5). A probe with an old timestamp or a repeated ID on a seeded day would be omitted by PostHog's export and could push `--verify` past its 2% omission tolerance three days later, in a check that had nothing to do with it.
- **Every harness event is tagged.** Seeded events and probes carry a `hapsu_harness` property naming their kind and run.

After a new project's first three days a check can run at any time.

### 9.3 Check C fixtures

`fixtures/<protocol>/export/<generator version>/<day>.jsonl` holds export lines exactly as the service returned them, for seeded synthetic data only, with the seed parameters beside them. Level 1 runs the import's `normalizeStored` (§9.4) over them and applies layer 1, the expected slice, golden rows, and parity with the live path for the same seed events through the comparison table.

### 9.4 Check D in detail

What differs between imports is stated once, in the service module. The import checks call these members and contain no service's code or flags themselves.

```ts
export interface ImportSpec {
  /** Arguments of `hapsu` for one import over a day range, for its verify run, and for a repeat run that must add nothing. */
  readonly cli: {
    run(range: DayRange): string[];      // PostHog: ["import", "posthog", "--from", …, "--to", …]
    verify(): string[];                  // PostHog: ["import", "posthog", "--verify"]
    rerun(range: DayRange): string[];    // PostHog: run(range) plus "--no-watermark"
  };
  /** One record as the service exports it → rows, by the import's own normalizer. PostHog: `normalizeStoredPostHogEvent` in `apps/ingest/src/adapters/posthog/stored.ts`. */
  normalizeStored(record: unknown, ctx: StoredContext): Promise<NormalizeResult>;
  /** Deliver one day's rendered slice so that it becomes history this import can read. PostHog: the ordinary capture endpoint, at the current time. A service that takes old events through a separate endpoint uses that. */
  seed(slice: readonly RawRequest[], day: UtcDay): Promise<SeedReceipt>;
  /** The days an import can read at `now`. PostHog: closed days by receive time, about three days back. */
  readableDays(now: Date): DayRange;
  /** What the time columns of an imported row must satisfy; returns the violation, or null. PostHog: the rules of brief §6.9. */
  checkTimes(row: ImportedRow): string | null;
  /** Where the import stages objects, for the check that a repeat run leaves none. PostHog: `import/`. */
  readonly stagingPrefix: string;
}
```

One import exists, so this interface is drawn from one example. It is expected to grow when the second import is designed: a source that is a set of log files and not an export API, as Segment's is likely to be, may need a member that is not here. What is fixed is the direction. A new import changes its `ImportSpec`, and the spec's shape if it must; the checks in `harness/import/` do not learn about any service.

The check is the same for every service:

| Step | Pass criterion |
|---|---|
| `hapsu init --label <label> --single-token` | Instance `hapsu-<label>-<6chars>` created |
| Wait until both tables answer Basin SQL | As PoC 6 does; the import fails before Pipelines has created them |
| `hapsu` with `cli.run(range)` over the last readable seeded days (one export window) | Workflow completes |
| Compare `events` with the expected slice | The `event_id` set is equal: 0 missing, 0 extra. An extra row means something other than the seed job wrote to the project, which is itself a finding |
| Compare `identity_edges` | Every seeded identify edge is present |
| Time columns | `checkTimes` returns no violation for any row |
| `hapsu` with `cli.verify()` | Reports OK |
| `hapsu` with `cli.rerun(range)` | Adds 0 physical rows to both tables; no objects left under `stagingPrefix` |
| `hapsu teardown` (always, in `finally`) | 0 leftovers |

- **The import reads the whole project for the chosen days.** That is why the seeded project is kept for the seed job alone.
- **A separate entry of `e2e/`** (init → wait → import stage → teardown, without the MCP, TTL and GDPR stages) and its own workflow job. The nightly job's limits (24-minute step, 30-minute job) leave no room for two imports.
- **What stays in PoC 6:** scale, coexistence with live traffic, and the TTL, GDPR and compaction checks.
- **Cost and runtime** are not measured. `AGENTS.md` requires an estimate and a recorded approval with a ceiling, so preflight can end in `BLOCKED_APPROVAL` instead of asking each time (Decision 3). A designated approver approves that cost while the hapsu total stays within the project's cost ceiling; anything above that needs a maintainer first (brief amendment 15).

### 9.5 Safety and shared state

- Checks A to C use no Cloudflare account. Check D creates one temporary instance and always tears it down.
- Only synthetic data is sent to a vendor.
- **Project roles.** Every project the harness may touch is listed by a person under exactly one role, and preflight fails if a project appears under two. The roles are the same for every service:

  | Role | Written by | Read by |
  |---|---|---|
  | `scratch` | Probes | Ingest level 3 |
  | `seeded` | The seed job only | Import levels 1 to 3 |
  | `sample` (§9.6) | Nothing | Bounded exports for the shape inventory |

  | Service | `scratch` | `seeded` | `sample` |
  |---|---|---|---|
  | Segment | A source in a new workspace | A second source in the same workspace | None listed |
  | PostHog | A new project | A second new project | The production project |
  | Mixpanel | A new project | A second new project | The old project with real history |

  For Segment the unit is a source, not a project: Segment keeps traffic apart by source write key.

  **Why two written projects and not one.** Ingest level 3 works by sending deliberately awkward requests: old timestamps, repeated IDs, broken bodies. Import level 3 requires that what was imported equals the seeded set exactly. An import reads everything a project holds for the chosen days, so in a shared project the probes would arrive in the import and fail a check that had nothing to do with them, days later (§9.2). Some services could be made to share (Mixpanel can file seeded history under a reserved past date range), but that would be a rule per service. Two projects is one rule for all of them.

  All written projects are created in H0, also for the services whose import is `no tool`. Creating them takes minutes, shows early whether each free plan allows them, and makes every service look the same from the first day. Seeding a project starts with the task that builds that service's import.

  In every case a seeded project is written to by the harness's seed job, never by the import tool. The import only reads, and import level 3 runs it with a credential that can only read.
- **Projects are long-lived and shared; nothing is created or reset per run.** Vendor projects cannot be created by API, so every run on every machine uses the same few projects, and runs are kept apart inside them:

  | Project | Who writes | How a run finds its own data | What accumulates |
  |---|---|---|---|
  | `scratch` | Any run of check A, a few dozen probes each | Its `run_id` tag and its time window in the export | Old probes, which no later run reads |
  | `seeded` | The scheduled seed job only; agents never write | By day: every run reads the same most recent readable days and expects the same slice | One slice per day. Only recent days are read |
  | `sample` | Nothing | One bounded export, fetched when its inventory is built and deleted afterwards (§9.6) | Nothing |

  Runs therefore do not wait for each other, except on a vendor's request limit (below). A check never needs an empty project. Check D reads the shared seeded days into its own temporary Cloudflare instance, so several can run at once on the Hapsu side; whether PostHog allows several exports of one project at once is not verified (§16).
- **Where state and credentials live on a machine.** One directory outside the repository, the same for every worktree: `$XDG_STATE_HOME/hapsu-harness/`, which is `~/.local/state/hapsu-harness/` when that variable is unset. `HAPSU_HARNESS_STATE_DIR` overrides it. `.state/` cannot serve: it is git-ignored and therefore empty in every new worktree. The CLI's own local auth follows the same convention and keeps secrets out of `~/.config`, which tends to be synced with dotfiles.

  | File | Holds | Secret |
  |---|---|---|
  | `projects.json` | Vendor, host, project ID and role of every listed project | No |
  | `ledger/` | Requests made per project in the current hour, and a lock | No |
  | `approvals.json` | The cost approval for import level 3 and its ceiling | No |
  | `credentials.env` | Vendor credentials, as `NAME=value` lines. Mode `0600` | **Yes** |
  | `samples/` | A raw export from a `sample` project, only while its inventory is being built (§9.6) | Real user data |

  The directory is created with mode `0700`. A person writes `projects.json`, `approvals.json` and `credentials.env`; the harness writes the rest.
- **Credentials.** A credential is read from the environment variable of its name and, when that is unset, from `credentials.env`. The file is refused if its mode is wider than `0600`. A plaintext file was accepted by human decision (2026-12-05): a credential that exists only in one shell's environment does not reach the next worktree's session, and an OS keychain can stop an unattended agent at an access prompt. These are credentials of disposable vendor projects that hold synthetic data, and of an export-only credential for the sample project; the personal deploy credentials that `hapsu auth` stores are a different thing, are not read by the harness, and stay switched off for agents by `HAPSU_NO_STORED_AUTH=1`. No credential ever reaches the repository, a fixture, a report or a log.
- **When something is missing,** preflight ends in `BLOCKED_ENV` or `BLOCKED_CREDENTIALS` and prints the path it looked at and the layout it expects. It never guesses a project.
- **In CI** there is no disk that lasts. Credentials come from repository secrets, as the Cloudflare token does today. The project list, the approval, and the seed ledger also come from repository secrets (`HARNESS_PROJECTS_JSON`, `HARNESS_APPROVALS_JSON`, `HARNESS_SEED_LEDGER_JSON`), not repository variables (maintainer decision 2026-12-09). The job writes them into a temporary state directory when it starts. CI runs the real-service cells at a scheduled hour, apart from the hours agents work.
- **Request budget.** Mixpanel's Raw Event Export allows 60 queries per hour per project. A ledger and a lock in the state directory share it between the agents on one machine; preflight ends in `BLOCKED_RATE_LIMIT` when the run's budget is not available. The ledger does not span machines: CI uses the project at a scheduled hour.

### 9.6 Read-only sample projects

Seeded data is clean by construction. It cannot show what years of real use leave in a project: old SDK versions, odd property types, IDs from before a login flow changed. A real project supplies that, as a second role next to the disposable one.

| Service | Written projects | Sample project (read only) |
|---|---|---|
| Segment | `scratch` and `seeded` sources | None listed |
| PostHog | `scratch` and `seeded` projects | The production project already used for PoC 6 |
| Mixpanel | `scratch` and `seeded` projects | An existing project with real history that is no longer in use |

**What a sample is used for**

- A shape inventory of what the service stores: key paths, value types and fill rates, by SDK and SDK version. `harness inventory` reads it alongside the recorded corpus.
- Evidence for a future Mixpanel history import: the export format, the keys the service adds on its side, and how old the oldest usable data is.
- A check on the adapter's context-key table against the property keys real traffic carried, including SDK versions that are too old to record today.

It is not a source of truth for any check. Its contents are unknown, so nothing can be asserted against it; it informs design and review. It also says nothing about the wire format: an export is what the service stored, not what the SDK sent.

**Rules**

- **Never written to.** `send` takes a role and accepts only `scratch` and `seeded`, so it cannot be aimed at a `sample` project; only `export` accepts one. No ingestion token for a sample project is placed in the environment, so a write could not succeed even if the refusal failed.
- **Real personal data never enters the repository, and does not stay on disk.** Raw export lines are written to `samples/` in the state directory, outside every worktree, and are deleted as soon as the inventory has been built from them. A later need is met by fetching again, not by keeping the export; keeping one takes an explicit flag. They are not fixtures, are never committed, and never appear in a report or a log.
- **What may be committed** is the shape inventory, built from an allowlist, not by removing what looks sensitive:
  - Only keys the SDK defines are kept by name (`$`-prefixed keys, `mp_lib`, `utm_*`, click IDs, SDK event names such as `$mp_web_page_view`).
  - Every other event name and property, at any depth, is counted in a single `<custom>` bucket and not descended into. Real projects put emails, tenant names and feature names in the keys of nested objects, so renaming only the top level would leak them.
  - Values are never recorded, with one exception: the SDK name and version (`mp_lib`, `$lib_version`), which the inventory is grouped by, when they match the expected pattern.
  - Fill rates are percentages. Raw counts would publish a real product's traffic volume.
- **Bounded reads.** A sample export covers a stated window and row limit and counts against the request ledger of its own project. It is fetched when an inventory is built, which is rare, not on every run: what runs read is the committed inventory.
- **Least privilege.** The credential for a sample project is the least-privileged one that can export.

---

## 10. When Each Cell Runs

| Cell | Runs | Needs | Underlying command |
|---|---|---|---|
| Ingest 1, Import 1 | Every commit, in `pnpm check` | Nothing | `pnpm harness check` |
| Ingest 2 | Journeys only (`payloads`) in the inner loop; the fault matrix (`faults`) before a version bump and in the drift job; once per version for native senders | A local machine and registry access; for some senders the dev Mac (simulator or emulator) or a vendor test environment | `pnpm harness record <protocol> --mode payloads\|faults` |
| Ingest 3 | Before review; weekly | Vendor credentials, the state directory, the `scratch` project | `pnpm harness verify <service> ingest --level 3` |
| Import 2 | Before review; weekly | Vendor credentials, the state directory, readable seeded days | `pnpm harness verify <service> import --level 2` |
| Import 3 | Before review of import changes; nightly as its own job | The staging Cloudflare account, vendor credentials, Docker, cost approval on record | `pnpm --filter @hapsu/e2e e2e --only import` |

Two jobs sit beside the grid: seeding, which is manual under decision B4 (reuse the latest closed seeded day; `pnpm harness seed <service>` only for a new generator version or a new day, not a daily cron), and the existing nightly `e2e/` run on a temporary instance, which covers the deployed stack and is not per service.

Levels 1 and 2 of ingest are brief §6.2 common rule 6 as it stood. Ingest level 3 and the import column are new.

---

## 11. Detecting Change

**SDK side.** A scheduled job, per sender in every manifest:

1. Ask the sender's runtime for the latest version and compare it with the pin. A runtime with no registry behind it (a vendor's webhook) has none to give, and the sender is reported as not monitored.
2. For automated senders, record with the new version into a scratch directory and compare with the committed fixtures after normalization. Two recordings of the same version never match byte for byte, so raw comparison would flag every release.
   - Compared: paths, methods and unknown requests; headers; the set of JSON key paths per call type, with value types; canonical columns of the rows (`event_kind`, `platform`, `time_basis`, `distinct_id_kind`) and the key paths of `context`; retry outcomes per fault (attempt-count class, delivered or dropped, whether `Retry-After` was honoured).
   - Not compared: UUIDs, timestamps, version strings, session and anonymous IDs, and delays inside a tolerance band.
3. One verdict per sender: `NO_NEW_VERSION`, `COMPATIBLE`, `COMPATIBLE_WITH_ADDITIONS` (new key paths only, same rows otherwise), `NEEDS_REVIEW` or `BROKEN` (requests rejected or rows lost).
4. For native senders, compare a candidate recording when one is supplied from the Mac; otherwise report `NATIVE_UPDATE_DUE`. `NATIVE_UPDATE_DUE` opens the `sdk-drift` issue. That issue-opening change is a later pull request: the workflow today opens an issue only on `UPDATE_AVAILABLE`, `NEEDS_REVIEW`, and `BROKEN`. The Mac records the candidate when the weekly drift job reports a new version.

The job never commits fixtures or bumps a pin, and it opens no pull request. The Mac agent pushes a branch whose name starts with `rec/`, and the engineer bot opens the pull request.

**Service side.** The weekly run of ingest level 3. A service that starts answering or storing differently fails it.

---

## 12. Does the Harness Catch Anything

A green result is only worth something if a wrong adapter turns it red. Tier 0 includes a self-test of the checks themselves: the output of a real adapter for a recorded fixture is altered the way a known kind of bug would alter it, and the altered output must fail layer 1 or layer 2, with golden rows left out.

| Alteration | Must be caught by |
|---|---|
| Time rows as `resolveTime` returns them for seconds read as milliseconds (`time_basis = 'invalid'`, `occurred_at = received_at`) | Layer 1, time basis |
| All rows removed and listed as rejected | Layer 1, declared rejections |
| Identity edges removed | Layer 2, edge fact |
| A row's `event_name` or `event_kind` changed | Layer 2, call fact |
| A key copied into `properties` | Layer 1, key leak |
| A server sender's `country_code` made to follow `request.cf` | Layer 1, geo |
| A row duplicated under a new `event_id` | Layer 1, count |
| A URL query left in place under strict privacy | Layer 1, privacy pass |

An alteration that passes is a hole in the harness and fails `pnpm check`. The alterations are applied to the checks' input, not to adapter code, so the self-test needs no change in `apps/ingest/src/` (the Worker builds its routes once from a static adapter list).

Altering the output proves the checks reject bad rows. It does not prove the replay feeds them properly: a replay that forgot the fixed `request.cf`, or never switched the privacy settings, would make two checks pass on anything. So the self-test also asserts, on one real web fixture run through the Worker, that the fixed `request.cf` yields its country and that the strict pass removes a URL query that the first pass kept. For the import, check D must likewise catch a deliberately broken import.

---

## 13. Cost of Adding a Service

| Adding | What is written | What is not touched |
|---|---|---|
| **An SDK protocol** (Mixpanel) | A protocol manifest (`classify`, `decode`, `events`, `findKeys`, `render`, stub responses); a driver per sender that makes the calls and writes call facts; the brief's mapping table and its row-by-row tests | Recorders, replay tests, result schema, other manifests |
| **A webhook source** (a second one after RevenueCat) | A protocol manifest with one vendor sender; `render` from the vendor's published samples; real deliveries recorded by a person | The same |
| **A vendor on an existing protocol** | Senders in that protocol's manifest; a service module if we compare with it or import from it | The protocol's wire part, its adapter |
| **A new kind of sender** (Node, Flutter) | A runtime module | The `Sender` type, other runtimes |
| **Comparison with a vendor** (check A) | In the service module: how to send and export, the probes, the comparison table | Protocol manifests |
| **An import from a vendor** | In the service module: the `ImportSpec`; the seed slices come from `render` | The import checks themselves (§9.4) |

Before the harness, the first row meant a branch in each of three recorders, edits to `classifyPath`, `rewriteKeys` and the key tables, a hand-written replay test per sender family, and a new results schema.

What does not get cheaper: deciding the mapping (the brief's table), writing its row-by-row tests, and the hours a person spends on a device, an emulator or a vendor dashboard.

**A known limit.** The RN recorder app holds every SDK in one build (`harness/recorders/rn/app/src/sdks.ts`). Each SDK added raises the chance that one native dependency conflict stops every recording. Nothing is changed for it now; if the Mixpanel build check of H3 or a later SDK hits it, the app is split into one build per SDK.

---

## 14. Decisions (Confirmed 2026-12-05)

All five were confirmed by human decision on 2026-12-05 as recommended. Decision 3 was first settled as one new project per service and changed the same day to two, when the harness was required to be the same for every service.

### Decision 1 — Where the harness lives and who owns it

**Decided:** a new private workspace package `harness/` (`@hapsu/harness`) for the shared library, the manifests and the oracle. The replay suite stays in `apps/ingest/test/`, because it needs the Worker's vitest pool. The recorders and `fixtures/` stay where they are.

| Path | Writable by |
|---|---|
| `harness/core` (public interface) | Reviewed and merged by a maintainer, as are `packages/schema` and `packages/core` (brief amendment 15) |
| `harness/protocols/*`, `harness/runtimes/*` | Ingest |
| `harness/services/*` | Ingest for the acceptance parts (probes, comparison table); Deploy DX and Cleanup for the `ImportSpec` |
| `harness/import/` (the import checks and the seed job) and the import stage of `e2e/` | Deploy DX and Cleanup, who own the import code (`packages/cli`, `apps/jobs`) |
| `e2e/` otherwise | Deploy DX, whose task D4 built it. It was not listed in `AGENTS.md` before |

The 2026-12-05 row named the lead for `harness/core`. Brief amendment 15 gives the review and the merge to a maintainer, including changes to `packages/schema` and `packages/core`.

### Decision 2 — Golden rows and the existing replay tests

**Decided:** new protocols use the generic replay (§7.2) and write no per-fixture expectations by hand. The existing hand-written replay tests for Segment and PostHog stay until every check they make has an equivalent in layer 1 or 2 and the generic suite has run next to them through one SDK version bump.

### Decision 3 — The oracle tier and vendor accounts

A person creates the two written projects of every service (§9.5): two PostHog projects, two Mixpanel projects on the free plan, and a Segment workspace with two sources. Each is listed under its role in the state directory, and its credentials are placed in `credentials.env` there (§9.5). Brief §6.2 common rule 6 grows from two tiers to three, which is a brief amendment.

The existing Mixpanel project with real history is listed as a read-only sample, not as disposable (decided 2026-12-05; §9.6). It does not replace the new project: the harness never writes to a sample.

Check D runs on the staging Cloudflare account. It needs a cost estimate from a first measured run and then a standing approval with a ceiling. If it overlaps PoC 5's bill reconciliation, its usage has to be excluded there.

### Decision 4 — Shared state outside the repository

`AGENTS.md` puts instance names and credentials in `.state/`. The project lists, the request ledger and the approval record need a place every worktree on a machine can see. **Decided:** one directory outside the repository, `~/.local/state/hapsu-harness/` by default and overridable through `HAPSU_HARNESS_STATE_DIR`, with `AGENTS.md` amended to say so. Decided later the same day: vendor credentials may be kept there in a plaintext file of mode `0600`, and a raw sample export is deleted once its inventory is built (§9.5, §9.6).

### Decision 5 — What the drift job may do

**Decided, as amended 2026-12-09 (brief amendment 14, maintainer decision):** GitHub Actions on a weekly schedule, writing the report as an artifact and opening an issue on `UPDATE_AVAILABLE`, `NEEDS_REVIEW`, or `BROKEN`. Until scratch re-recording exists the schedule checks versions only, so a newer SDK is `UPDATE_AVAILABLE` and that opens the issue. It opens no pull requests.

**Amended again the same day (brief amendment 15, maintainer decision):** For a React Native sender the job compares a candidate recording when one is supplied, and otherwise the verdict is `NATIVE_UPDATE_DUE`, which opens the `sdk-drift` issue. The code that adds `NATIVE_UPDATE_DUE` to the issue verdicts is a later pull request; the workflow still opens an issue only on `UPDATE_AVAILABLE`, `NEEDS_REVIEW`, and `BROKEN`. The weekly CI schedule stays version-only (amendment 14). The Mac records a candidate when that weekly job reports a new version, and the comparison is a local run that passes the candidate directory. The Mac agent pushes the recording branch and the engineer bot opens the pull request. The job still opens no pull request and never commits fixtures.

---

## 15. Tasks

IDs are provisional (a new track `H`). Phase 1 is what the Mixpanel work needs. Phase 2 is everything that needs the real services (ingest level 3 and the import column) and starts with a probe that depends on no other task. Phase 3 waits until the Mixpanel adapter is merged.

**Phase 1 — replay and recording**

| ID | Task | Prereqs | Done when |
|---|---|---|---|
| H1a | The single credentials file, bound for write keys and webhook sources; the three kinds of module as types (§6), with the protocol manifests for Segment and PostHog (data and pure functions, without `render`; no recorder change) and the runtime registry; format 2 and the legacy loaders with their sidecars; layer 1; the level 1 report; the layer 1 rows and the wiring assertions of the self-test (§12) | Decisions 1, 2 | Every existing fixture, the `*-contract/` ones included, passes layer 1 through the generic suite; no existing fixture or test is changed; each layer 1 alteration is caught |
| H1c | `render` for Segment and PostHog, and manifest conformance (§6.5) | H1a | Both manifests pass conformance, with their gaps listed in `uncovered`; a rendered batch for each passes layer 1 |
| H1b | Layer 3: golden rows for the existing fixtures, the guarded `rows update`, grouped failure output, the CI summary of waivers and row changes | H1a | A deliberate mapping change shows as a grouped summary; an update outside `--expect` is refused |
| H2a | The Python recorder (`contract/run.ts`, `harness.py`) reads the manifest and writes format 2; stub upstream; TLS; `payloads` and `faults` modes; call facts and layer 2 with its self-test rows | H1a | The Python contract suite produces the same results apart from timestamps; two runs at once on one machine; neither file names a protocol |
| H2b | The web recorder: port 0, the manifest, stub responses from it, and planned statuses (it has none today, and the Mixpanel web retry table needs them). The RN recorder's `recorder/`: classification, decoding, key check and stub responses from the manifest, format 2 output. PoC 5's `postprocess.ts` report sections are left as they are | H1a | The 12 web fixtures re-record; the RN self-test passes; neither recorder names a protocol |
| H3 | Mixpanel recordings on the stub upstream: wire manifest, Python and web drivers with call facts, RN app actions and a build check for each native SDK. **This is I12 of the Mixpanel plan.** The agent runs the device sessions on the Mac (a simulator or emulator recording counts as a device recording, brief amendment 15); the checklist is that agent's runbook. `BLOCKED_NEEDS_HUMAN` remains only for a step with no agent path | H2a, H2b | The I12 deliverables as format 2 fixtures with call facts and generated retry tables; Python retries measured over TLS |
| H10 | `preflight`, with the resolution of the state directory and the loading of credentials (§9.5); `inventory`; the `AGENTS.md` table of §4.3, the steps for adding a service (§13) and what a pull request must show | H1a | An agent given only `AGENTS.md` and a task names the checks that apply and learns from `preflight` which of them it cannot run |
| H12 | RevenueCat on the harness: protocol manifest with a vendor sender; the published samples the adapter tests build inline today become constructed fixtures through `render`; the real deliveries task I10 is waiting for are recorded in format 2 | H1b, H1c | RevenueCat passes layers 1 and 3 and conformance; I10's deliveries need no test code of their own |

**Phase 2 — oracle**

| ID | Task | Prereqs | Done when |
|---|---|---|---|
| H0 | Vendor probe. A person creates the two written projects of each service (Decision 3) and lists each under its role, and lists the existing Mixpanel project as a read-only sample. For Segment the probe also finds out how to read back what a source kept (§16). A throwaway script then sends a few events to each disposable project (hand-written payloads; it writes nothing under `harness/protocols/`, so it cannot collide with H1a), tries each export (on the sample project too, read only), and records the answers to the vendor questions of §16. If PostHog's export is available, the first version of the seed generator (§9.2) and its daily job are written and started here, so the three-day wait begins | Decisions 3, 4 | Each vendor question has a measured answer in a short report; if the export is available, the first seeded day exists |
| H5 | The shared ingest level 3 runner (`observe` and `diff` modes); the Mixpanel service module with its probes; Mixpanel's `render` as its own file, which H3 later registers in the manifest. Runs in `observe` mode, since no adapter exists yet; `diff` is first run by I13 | H0, H1c | A report with the measurements Decision 1 of the Mixpanel plan is waiting for |
| H6a | PostHog's `ImportSpec` (its own file in the service module); the seed generator moved onto `render`; checks B and C on the seeded project, written against the spec and not against PostHog | H0, H1b, H1c | Seeded days round-trip with zero loss; export fixtures replay in `pnpm check`; a missing seed day ends in `BLOCKED_STALE_SEED`; nothing in `harness/import/` names PostHog |
| H9 | Check D as its own `e2e/` entry and workflow job, driven by the `ImportSpec`, with measured runtime and cost | H6a, cost approval | The steps of §9.4 pass with 0 leftovers; a deliberately broken import is caught |
| H6b | PostHog ingest level 3: the probes and comparison table of the PostHog service module (their own file, apart from H6a's), on its scratch project | H0, H5 | Probes compare clean or through the table |
| H13 | The Segment service module and ingest level 3: send to the scratch source, read back through the channel H0 found, probes and comparison table. If that channel needs more than a temporary `hapsu-` resource to receive what Segment forwards, a maintainer decides before this starts; until it is built the cell stays `unverified` | H0, H5 | Probes compare clean or through the table; the Segment module has both members, the import one `no tool` |
| H11 | Mixpanel sample (§9.6): the sample list and the write refusal; one bounded export, deleted once the inventory is built; the shape inventory with placeholders, readable by `inventory` | H0, H10 | The committed inventory holds no values and no project-specific names; a write aimed at the sample project is refused; no raw export is left in the state directory |

No oracle code is written before H0 answers whether the exports the design depends on are available on free plans.

**The imports that do not exist yet.** `hapsu import segment` is a planned product feature with no design. (`hapsu import mixpanel` was built under brief amendment 17 and [remote-mixpanel-import.md](./remote-mixpanel-import.md). Its `ImportSpec` added one optional member, `profiles`, which checks the `/engage` profile snapshot rows in Check C and Check D without naming Mixpanel inside `harness/import/`. Its live levels 2 and 3 are tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246).) There is no harness task for their cells, on purpose: the task that builds each import supplies its `ImportSpec` and starts seeding its project, and import levels 1 to 3 then run the checks H6a and H9 wrote. A new import may need a member `ImportSpec` does not have yet (§9.4); it should not need a service's name inside `harness/import/`.

**Phase 3 — after the Mixpanel adapter is merged**

| ID | Task | Prereqs |
|---|---|---|
| H7 | Drift job with normalized comparison, including a React Native candidate from the Mac (brief amendment 15; the weekly schedule stays version-only) | H2a, H2b, Decision 5 |
| H8 | `e2e/` ingest, MCP and cleanup stages built from each manifest's `render` | H1c |
| H4 | The three recorders folded into one | H2a, H2b |

**Cut from draft 2**

| Cut | Replaced by |
|---|---|
| `harness plan` (checks derived from the diff) | The static table in `AGENTS.md` and `preflight` |
| `harness explain` as a command | Output of `check --fixture` |
| Call facts about view names, moved properties, anonymous-ID chains and event time | Markers, kinds, names and users only (§7.2); the time-basis invariant in layer 1 |
| `WireSpec.encode` and time rebasing of recorded requests | Probes (§9.1) |
| A live tee of real SDK traffic to the service (draft 3) | Probes; the seeded project kept for the seed job alone |
| One PostHog project for every check, with a tag rule in check D (draft 3) | Project roles (§9.5) |
| Port placeholders in fixtures | The recorded port, kept as it was |
| Defective adapters as wrappers run through the Worker | Alterations applied to the checks' input (§12) |
| One recorder core as a prerequisite | Existing recorders reading the manifest; the merge deferred to H4 |

- **I13 follows H3.** It attaches the adapter to the manifest: layers 1 and 2 then apply to the stub-recorded fixtures, the first golden rows are generated, the Worker's own faults are handled as in §7.3, and check A runs in `diff` mode for the first time.
- The Mixpanel plan says I12 has no prerequisite. Under this design it follows H1a, H2a and H2b. If those stall, I12 falls back to adding Mixpanel branches to the existing recorders, so that the evidence for the Mixpanel decisions is not held up.
- H5 does not wait for the recordings. Its `observe` mode needs only the probes and a scratch project, so the Decision 1 measurements can be taken as soon as H0 and H1a are done.
- **Calendar time:** H0 starts the three-day wait before checks B and D can first run. It depends on none of the other tasks and its code is small (a probe script, and a seed generator that later versions may replace because slices are versioned), so it is worth doing first.
- Do not deploy any of this to the PoC 5 instance while its bill reconciliation is running. Only import level 3 uses a Cloudflare account, on its own temporary instance.

---

## 16. Not Verified

**Vendor questions, answered by H0**

- Whether Mixpanel's free plan allows the Raw Event Export API. The docs say only that the export limits are the same on every plan.
- How long after ingestion an event appears in Mixpanel's export.
- Whether a free PostHog project can use the export the import reads (File Download Batch Export). Without it, check B could read through the query API, but check D cannot run at all.
- Whether a PostHog organization on the free plan can hold two more projects next to the production one, and whether Mixpanel's free plan allows two new projects. If not, the written projects need a separate organization.
- For Segment: whether the free plan's two sources suffice; and how to read back what a source kept. Segment has no export API for stored events. The candidates are a destination that forwards each event to a receiver the harness controls, or a storage destination. Replay, Segment's own way to resend history, is for Business plans only, and a storage destination holds only what was sent after it was switched on.
- What a Segment import will read. It is most likely the raw logs a storage destination leaves, which decides how the seeded source is seeded. That belongs to the import's design.
- Whether PostHog's enrichment of seeded events matches that of real SDK traffic closely enough for check B to stand in for it.
- Whether PostHog allows more than one File Download Batch Export of a project at a time, which decides if two runs of check D can overlap.
- For the Mixpanel sample project: which plan it is on and whether that plan allows the export; how far back its events can still be exported; which ID-merge mode it uses; and whether Mixpanel offers a credential that can export without being able to write. An export that works there does not show that it works on a new free project, so the first question of this list is still answered on the new one.

**Others**

- The runtime and cost of check D.
- Whether the Mac agent can drive Mixpanel's RN JS mode. A step that cannot be code is an instruction for that agent (brief amendment 15); `automated: false` means the sender needs the Mac, not that a person is present.
- Whether the Mixpanel native SDKs build in the existing recorder app (Expo SDK 58, RN 0.88.1).
- Whether `createTestHarness()` works unchanged when started from a package other than `apps/ingest`.
- That the Mixpanel Python SDK skips its retry adapter over plain HTTP, and which variable makes it trust a local certificate (`REQUESTS_CA_BUNDLE` if it uses `requests`). Both come from reading, not from a run.
- Whether every SDK lets a marker property through unchanged on every call type the scenarios use. Layer 2 depends on it; a call that cannot carry one is matched by kind and user only.
- What the existing local import suites leave uncovered beyond the stager → loader parity test.
- Whether `ImportSpec` fits a second import. It is drawn from PostHog's alone.
- Whether `render` can stand in for each of its four uses without growing options for each. If a probe or a seed needs what a constructed fixture does not, the split comes back.
- Settled by brief amendment 15. RevenueCat live deliveries are in scope on a throwaway project. Start with the dashboard control that sends a test event; a sandbox purchase is later. A tunnel is for that session only, then the webhook is deleted or rotated. A designated approver approves creating the project, opening the tunnel, and vendor cost while the hapsu total stays within the project's cost ceiling; above that, a maintainer approves first. The account is believed to be on Pro; that is not verified. Task I10 has not recorded a delivery yet, and recorded deliveries stay unverified until that recording lands.

---

## 17. Out of Scope

- **A plugin system.** Manifests, service modules and runtimes are ordinary modules in this repository, imported by name.
- **Building the Segment import.** It is a planned product feature (human statement, 2026-12-05). It needs a brief amendment, since brief §5 lists backfills from anything but PostHog and Mixpanel as a non-goal, and its own design. The harness's import cells are ready for it. (The Mixpanel import was approved by brief amendment 17 on 2026-12-12; see [remote-mixpanel-import.md](./remote-mixpanel-import.md).)
- **Dual-sending a real app's traffic to Mixpanel** to collect organic data. It is an app release and a decision about sending user data to another processor, and the existing sample project (§9.6) covers most of the need: it lacks only traffic from current SDK versions, which the recordings supply.
- **Load, soak and cost measurements.** PoC 1, 2 and 5 cover them.

**No longer out of scope (brief amendment 15, maintainer decision, 2026-12-09).** Unattended recording on a recording Mac is in scope: iOS Simulator and Android Emulator, no physical device, no store account, and no real purchase. A local coding agent runs every step that can be code. Steps that cannot be code are written as instruction docs for that agent. Vendor deliveries are triggered on a throwaway project, starting with the dashboard control that sends a test event; a sandbox purchase is later. A tunnel is opened for that session only, and the webhook is deleted or rotated right after. A designated approver approves creating the throwaway project, opening a tunnel, and vendor cost while the hapsu total stays within the project's cost ceiling. Anything above the project's cost ceiling needs a maintainer's approval first. The RevenueCat account is believed to be on Pro; that is not verified.
