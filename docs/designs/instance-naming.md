# Design: One Instance Name Form (`hapsu-<label>`)

> **Historical architecture design record:** Implemented and merged on `main` (task N1, [#57](https://github.com/kmsbernard/hapsu/issues/57)). For current CLI behavior, see [Getting Started](../guides/getting-started.md#instance-naming).

- **Status:** Implemented on `main` ([#57](https://github.com/kmsbernard/hapsu/issues/57)). Approved design (human, 2026-12-08); the live temporary-instance check of §6 step 2 passed on 2026-12-09 (§9), and the four choices of §7 were answered as proposed.
- **Decision being designed** (human, 2026-12-08; brief amendment 10): every instance is named `hapsu-<label>`. The 6-character random suffix goes. A disposable instance puts a random string in its label.
- **Goal:** change the name form without losing what the suffix guarantees today: a Hapsu command never deletes or overwrites something that is not the instance it was pointed at, and an automated run deletes only what it created.
- **Basis:** originally written from a reading of the code at `baf4689` and Cloudflare's API reference on 2026-12-08; the live check of §6 step 2 was run on 2026-12-09 (§9). The sections below are preserved as written during design review.

---

## 1. What the Suffix Does Today

The name form is `hapsu-<label>-<6 chars>`, with `<label>` 1–12 lowercase letters or digits. Four things rest on it.

| # | Job | Where |
|---|---|---|
| 1 | **Shape guard.** A command refuses any name of another shape, so it cannot be pointed at a production name, a hand-deployed Worker or someone's own resource | `INSTANCE_RE` and `checkInstanceName` in `packages/cli/src/cf/naming.ts` (every command); `PREFIX_RE` in `harness/tools/provision/provision.py`; `E2E_INSTANCE_RE` and `IMPORT_INSTANCE_RE` in `e2e/src/`; the fallback teardown steps of `nightly-e2e.yml` and `import-verify.yml`; the PoC 4 and PoC 6 harnesses (removed) |
| 2 | **Ownership by prefix.** A resource whose name Cloudflare or Wrangler generates (Durable Object namespaces, container applications, registry images) belongs to an instance when its name starts with `<instance>-` or `<instance with _>_` | `belongsTo` in `naming.ts`, used by `teardown.ts`, `instance.ts` and the leftover check of `e2e/src/clients.ts`; `leftovers()` in `provision.py` uses `startswith` for buckets, streams, sinks and pipelines |
| 3 | **Discovery.** Every bucket whose name matches the shape, and every Worker `<shape>-ingest\|mcp\|jobs`, is listed as an instance. `teardown` accepts any of them, a bucket with no Workers included, except the section 7 names, which it refuses (G-13) | `discovery.ts`; eligibility `any` for `teardown` in `commands/cf.ts`; `assertTeardownAllowed` in `packages/cli/src/cf/naming.ts` |
| 4 | **Uniqueness.** `init --label x` always makes a new name, so it never lands on an existing instance. `init --name <instance>` is the way to resume one | `newInstanceName`; `init.ts` skips every step whose resource already exists |

The suffix makes all four safe almost for free: a random 6-character tail is unlikely to match anything a person named, and no instance name is a prefix of another.

## 2. What Breaks With `hapsu-<label>`

1. **A new instance captures old ones by prefix.** `hapsu-p6` owns everything that starts with `hapsu-p6-`, which includes `hapsu-p6-q1upzm-ingest` and every other old-form instance with that label. On the shared account today that reaches the PoC 5 instance, the PoC 1 stack `hapsu-p2-wejnc9` (100M rows) and the standing Segment receiver Worker. The CLI's teardown deletes container applications and registry images by this rule; `provision.py` and the e2e leftover check list buckets and Pipelines resources by it.
2. **Fixed names become instance names.** The Workers' own configs are named `hapsu-ingest`, `hapsu-mcp`, `hapsu-jobs`, and their staging deployments `hapsu-<app>-staging`. With the label `ingest`, the instance `hapsu-ingest` would own `hapsu-ingest-staging` by prefix.
3. **A person's own resources match the shape.** Any bucket named `hapsu-<word>` (say `hapsu-backup`) is now listed as a partial instance, and `teardown` would empty and delete it. The shape no longer says anything about who made the resource.
4. **`init --label x` can land on an existing instance.** Since every step is skipped when its resource exists, a second `init --label prod` on the same account would silently continue into the first one's instance and redeploy its Workers with fresh credentials.
5. **A disposable instance and a production one look the same.** The comment in `naming.ts` ("teardown … can never reach production names") and the `AGENTS.md` rule "create and delete only resources named `hapsu-<label>-<6 chars>`" both stop meaning anything.

Two new-form instances cannot capture each other: a label has no hyphen, so `hapsu-a-` is never a prefix of `hapsu-ab-…`. That property is kept on purpose (§3.1).

## 3. Design

### 3.1 Name Grammar

```text
hapsu-<label>        <label> = 1–18 lowercase letters or digits, no hyphen, no underscore
```

- **No hyphen in a label, ever.** It is what keeps one new-form instance from being a prefix of another.
- **Length 18**: today's longest variable part is 12 + `-` + 6 = 19 characters, so no derived name (Workers, Workflows, streams, sinks, pipelines, the rate-limit namespaces) becomes longer than one that is deployed and verified today.
- **Reserved labels**: `ingest`, `mcp`, `jobs` (§2 item 2). `init` refuses them.
- **No default label.** The guided `init` asks for it; a non-interactive `init` without `--label` or `--name` is a usage error.
- The old and the new form cannot be confused: an old name has a second hyphen, a new one has none.

### 3.2 Ownership by Exact Name

Prefix matching goes. A resource belongs to an instance only if:

- its name is one of the names `instanceNames()` derives (bucket, streams, sinks, pipelines, Workers, Workflows), compared exactly, as teardown already does for these; or
- it is tied to one of the instance's Workers by ID (a Durable Object namespace by its `script`, a container application by its namespace ID), as `instance.ts` already does first; or
- for a generated name with no such tie (a namespace or application whose Worker is already gone, a registry image): the name is `<instance>-<app>` followed by nothing or by `-`/`_` and more, where `<app>` is `ingest`, `mcp` or `jobs`.

The third rule replaces `belongsTo`. `hapsu-p6-q1upzm-ingest_WriteKeyQuota` does not match instance `hapsu-p6`, because `q1upzm` is not an app name. `provision.py` and `e2e/src/clients.ts` get the same rule.

### 3.3 An Instance Marker Instead of the Shape

The shape can no longer prove that a resource is a Hapsu instance, so the instance has to say so itself.

**What Cloudflare offers** (API reference, read 2026-12-08): R2 buckets and Pipelines streams, sinks and pipelines have no tags, labels or description. Workers scripts have `tags`, returned by the list call and usable as a filter, but Wrangler's configuration has no key for them and the docs do not say whether `wrangler deploy` keeps tags set through the API. So there is no marker that covers every resource, and Worker tags are not relied on.

**Two markers, each on the resource it protects.**

| Marker | Written | Read with | Protects |
|---|---|---|---|
| **Bucket marker**: one object `_hapsu/instance.json` in the instance's bucket | By `init`, as the step right after the bucket is created. Deleted by `teardown` as the last object, just before the bucket | The data token (S3 API), which `init` and `teardown` already hold | The data. `teardown` empties and deletes a bucket only if the marker is there, or the bucket is already empty |
| **Worker marker**: a plain-text var `HAPSU_INSTANCE=<instance>` on each of the three Workers | By every deploy (`init`, `upgrade`) | The deploy token, through the Worker's settings, as `instance.ts` already reads `ACCESS_AUD` | The Workers. `upgrade`, `webhook add`, `import` and `teardown` touch a Worker only if it carries the marker with the instance's own name |

The bucket is the first resource `init` creates and the last one `teardown` deletes, so the bucket marker brackets the whole life of an instance, including a half-finished `init` and a stack with no Workers.

Marker content:

```json
{ "hapsu": 1, "instance": "hapsu-prod", "disposable": false, "created_at": "2026-12-08T00:00:00Z" }
```

Rules that follow:

- **Discovery** lists a name as an instance only when a Worker with the marker exists, or a bucket of that name exists. A bucket-only candidate is shown as "unverified" until a command with the data token reads its marker.
- **A resource with the right name and no marker is never changed or deleted.** The command stops and prints what it found and why it refused. There is no flag to override this: a person who wants such a resource gone deletes it in the dashboard.
- **An interrupted teardown stays resumable**: the marker object is deleted last, and an empty bucket may always be deleted.
- **Instances created before N1** have no marker and old-form names, so the new CLI cannot address them. They are torn down from a pre-N1 checkout, as decided for the `-cleanup` rename on 2026-12-04. There is no compatibility branch.

### 3.4 `init` on a Label That Is Taken

`--label` means "create", `--name` means "continue", as today, and the difference is now enforced:

- `init --label x`: if any resource of `hapsu-x` exists, stop before changing anything: "the label is taken; choose another, or run `hapsu init --name hapsu-x` to continue that instance". When `hapsu-x` is already complete there is nothing to continue, so the message says it is already set up and points to `hapsu status --name hapsu-x` instead.
- `init --name hapsu-x`: continues only an instance that carries the marker (or has nothing but an empty bucket). This is the existing resume path.
- The guided `init` checks the label when it is entered and asks again if it is taken.

### 3.5 Disposable Instances and Automated Runs

- **`hapsu init --disposable --label <tag>`** names the instance `hapsu-<tag><6 random characters>` (tag 1–12, so the label stays within 18) and writes `"disposable": true` into the marker. `e2e` becomes `hapsu-e2ek3x9qa`.
- **`hapsu teardown` without a terminal refuses an instance whose marker is not disposable**, unless `--allow-non-disposable` is passed. In a terminal it asks the person to type the instance name, for a non-disposable instance only. This restores, with a recorded fact instead of a name shape, the property that an automated run cannot remove a production instance by mistake.
- **An automated run tears down only the instance named in its own state file**, which is what `e2e/`, the two workflows, and the PoC 5 and PoC 6 harnesses (removed) already do. Their shape checks narrow to their own tag (`^hapsu-e2e[a-z0-9]{6}$`), which stays a useful second check on a state file's content.
- **`provision.py`** creates new stacks in the new form with a disposable marker. It keeps accepting an old-form name only when its own state file for exactly that name exists, so the PoC 1 stack can still be taken down by the tool that made it.

Proposed replacement for the first bullet of "Cloudflare Account Safety" in `AGENTS.md`:

> Create instances only with `hapsu init --disposable` (or `provision.py`), and delete only the instance your own run created, by the name in its state file. Never pass `--allow-non-disposable`. Everything else in the account belongs to someone else's run; `HAPSU_PROTECTED_INSTANCES` and `protected-instances.json` in the Hapsu config directory list what is protected.

## 4. What Changes

| Area | Change |
|---|---|
| `packages/cli/src/cf/naming.ts` | New `INSTANCE_RE`, `LABEL_RE` (18), reserved labels, `NAMING_RULE`; `belongsTo` replaced by the rule of §3.2; `newInstanceName` only for `--disposable` |
| `packages/cli/src/cf/init.ts`, `init-args.ts`, `init-wizard.ts` | Bucket-marker step after `bucket`; the taken-label check; `--disposable`; `HAPSU_INSTANCE` in every deploy |
| `packages/cli/src/cf/teardown.ts`, `instance.ts`, `discovery.ts`, `upgrade.ts`, `webhook.ts`, `commands/import.ts`, `commands/cf.ts` | Marker checks before any change; the non-disposable guard; marker object deleted last; help texts |
| `apps/*/wrangler.jsonc` | `HAPSU_INSTANCE` var (empty in the checked-in config, set at deploy) |
| `harness/tools/provision/provision.py` | New form, exact-name `leftovers()`, the state-file rule for old names |
| `e2e/src/`, `.github/workflows/nightly-e2e.yml`, `import-verify.yml`, PoC 5 and PoC 6 harnesses | `--disposable`, narrowed shape checks |
| Docs | `AGENTS.md` (the bullet above and "Production resource names exist only after G2"), spec 6.6, `docs/guides/getting-started.md`, `docs/release-runbook.md` and GitHub issues |

No stream schema, table file or public interface of `packages/core` changes. Stream *names* are part of what G2 freezes for a production instance, so N1 has to land before the first production `init`.

## 5. Tests

Every rule above gets a test (`AGENTS.md`). By rule:

| Rule | Test |
|---|---|
| Grammar, reserved labels, old form refused, no default label | Table test on `checkInstanceName` and `checkLabel`; `init` without a label fails when there is no terminal |
| §3.2 ownership | Table test with an account listing that holds `hapsu-p6`, `hapsu-p6-q1upzm`, `hapsu-ingest-staging`, `hapsu-p6x`: each resource is owned by exactly the expected instance or by none |
| §3.3 marker | For each of `upgrade`, `webhook add`, `import`, `teardown`: a Worker or bucket with the right name and no marker, or another instance's marker, is left untouched and the command fails; an empty unmarked bucket may be deleted; an interrupted teardown resumes |
| §3.4 taken label | `init --label` on an existing name changes nothing; `init --name` resumes a marked instance and refuses an unmarked one |
| §3.5 disposable | Marker content; non-terminal teardown refuses a non-disposable instance and accepts it with the flag |
| End to end | The nightly E2E and Check D run with `--disposable` and finish with 0 leftovers |

## 6. Order

1. ~~Answer §7.~~ Done 2026-12-08.
2. Check on a temporary instance that an object under `_hapsu/` in the bucket does not disturb the Data Catalog, compaction, snapshot expiration, the TTL job or the GDPR rewrite (§8). Estimated at a few cents. Approved by the human on 2026-12-08, to run after the PoC 5 week ends (2026-12-09 01:45 UTC). **Done 2026-12-09: passed, see §9.**
3. Tear down every old-form disposable instance that is no longer needed, PoC 5's after its week ends.
4. Implement, with the lead reviewing `naming.ts` first since everything else follows from it.
5. Change `AGENTS.md`, the spec and the guides in the same change, so the rule and the code never disagree.

## 7. Choices Made (Human, 2026-12-08)

| # | Choice | Answer | Alternative not taken |
|---|---|---|---|
| 1 | The marker (§3.3) | Bucket object plus Worker var | Worker var only: simpler, but a half-finished `init` and a `provision.py` stack could not be torn down by the CLI. It remains the fallback if the check of §6 step 2 fails (it passed on 2026-12-09, §9) |
| 2 | The non-disposable guard (§3.5) | A teardown without a terminal needs `--allow-non-disposable` for an instance that is not disposable | `--yes` alone, leaving only the state-file discipline to protect production |
| 3 | Label length (§3.1) | 18 | 12, or longer after checking each Cloudflare name limit |
| 4 | The default label | None. The guided `init` asks for the label and checks it; a non-interactive `init` requires `--label` | `main`, or keeping `cf` |

## 8. Not Checked

- ~~Whether the R2 Data Catalog, compaction and the jobs tolerate an object outside the table paths in the warehouse bucket.~~ Checked live on 2026-12-09 (§9): they do. Snapshot expiration ran with the marker present, but nothing was old enough to expire in a 1.5-hour run, so an actual expiration with the marker present remains unobserved.
- The name limits Cloudflare enforces for each resource kind. The design avoids the question by not exceeding today's longest name.
- Whether `wrangler deploy` keeps Worker tags set through the API; the design does not use tags.
- The API reference pages for Workflows and Durable Object namespaces could not be loaded, so "no tags there" is unverified.
- The PoC 5 harness on its branch (`task/P6-poc5-harness`) and the PoC 4 harness were read only for how they name instances.

## 9. Live Check of §6 Step 2 (2026-12-09)

Run on 2026-12-09 from 17:09 to 18:48 UTC with the PR #158 CLI built from the branch (merged with `origin/main` at `677de05`), on one disposable instance created with `hapsu init --disposable --label n1check` (separate deploy, data and SQL tokens). The generated name was `hapsu-n1checkxmbwam`. Cost: a few cents (one instance for about 1.6 hours).

| Check | Result |
|---|---|
| `init` | `ok: true` in 155 s. The `write bucket marker` step ran right after `create R2 bucket` and before the Basin Catalog was enabled |
| Bucket marker | `_hapsu/instance.json` = `{"hapsu":1,"instance":"hapsu-n1checkxmbwam","disposable":true,"created_at":"2026-12-09T17:10:04.321Z"}`, read through the S3 API with the data token |
| Worker marker | `HAPSU_INSTANCE=hapsu-n1checkxmbwam` (plain text) on `-ingest`, `-mcp` and `-jobs`, read from each Worker's settings |
| `status` with the data token | `complete: true`, `bucket_marker: "verified"`, `disposable: true`, `workers_verified: true` |
| `status` without the data token | `complete: true`, `bucket_marker: "unverified"`, `workers_verified: true` |
| Data Catalog and Pipelines | A Segment batch, a PostHog batch and a Segment track plus identify every 20 s through `-ingest` (all 200). Both tables were created next to the marker, and Basin SQL through the MCP Worker returned every event name and the identity edges. At the end: 512 events and 256 edges in the last 3 h |
| TTL drop (`apps/jobs/container/live/verify_ttl.py`, the job run as the container runs it, on the instance's catalog) | 8/8 checks: backdated partitions older than 365 days dropped on both tables (metadata-only `delete` snapshots), the cutoff day and recent rows kept, second run `noop` |
| GDPR rewrite (`apps/jobs/container/live/verify_gdpr.py`, on the instance's catalog and bucket) | 16/16 checks: plan claimed the queue object in the same bucket, compaction paused and restored on the service, rewrites and commits with `snap_changed=true`, target rows gone, other rows kept, second plan a no-op, and an aborted batch restored compaction and removed its files |
| Deployed `hapsu-jobs` Workflows | `-jobs-ttl` `complete` (container exit 0, both tables `noop` after the drop above). `-jobs-gdpr` `complete`: plan, pause, 8 rewrite units, commit, `finalize` `finalized` with 1 row deleted and 1 file rewritten in `events` |
| Catalog compaction | Enabled with a 1 h interval. The scheduled pass at 18:43–18:44 UTC wrote one `replace` snapshot per table, compacting 69 files into 1, with the marker in the bucket |
| Snapshot expiration | Enabled (`max_snapshot_age` 1 d, keep 5). Its schedule moved from 18:11 to 19:43 UTC with compaction, so the pass ran. No snapshot was older than a day, so none was expired (see §8) |
| Marker after all of the above | Present, unchanged (same ETag). The bucket held only `__r2_data_catalog/`, `_hapsu/` and `hapsu-jobs/`, and `_hapsu/` held only `instance.json` |
| `teardown --name hapsu-n1checkxmbwam --yes` | `ok: true`, `leftovers: []`, in 49 s, without `--allow-non-disposable` |
| Leftovers, checked separately | The account's R2 buckets, Workers, Pipelines streams, sinks and pipelines, Workflows, Durable Object namespaces and container applications matched the listing taken before `init`, and no `hapsu-n1checkxmbwam` registry image remained. The protected bucket `hapsu-p2-wejnc9` and the protected Segment receiver Worker (and its Durable Object namespace) were untouched |

The live verifiers expect a `provision.py` stack with the stream HTTP endpoints on. The CLI instance keeps them off, so a wrapper pointed the verifiers' own stream sends at a local stub returning 200, and the real Pipelines traffic came from the 20-second heartbeat through `-ingest`. A GDPR request queued with `queue-delete-user` just before the deployed GDPR Workflow ran was still queued at teardown, because that run first resumed the batch the verifier had left. This does not affect the marker result.
