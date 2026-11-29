"""The GDPR lease, the races it closes, self-healing compaction, preview and status."""

from __future__ import annotations

import json
from datetime import date

import pytest
from gdpr_support import (
    NOW,
    OTHER,
    OWNER,
    SHARED,
    SOLE,
    TARGET,
    TARGET_QUEUE,
    FakeClock,
    RecordingStore,
    snapshot_ids,
)
from support import all_rows, at, records
from test_gdpr import DELETED_EVENTS, EVENT_COLUMNS, event_ids, gdpr_data_files, run_units

from hapsu_cleanup import gdpr, ttl
from hapsu_cleanup.gdpr_lease import (
    DEFAULT_LEASE_SECONDS,
    HOLDER_MARGIN_SECONDS,
    LEASE_KEY,
    TAKEOVER_MARGIN_SECONDS,
    Lease,
    LeaseError,
    LeaseHeld,
    LeaseLost,
    read_lease,
)
from hapsu_cleanup.gdpr_queue import QUEUE_KEY
from hapsu_cleanup.maintenance import CompactionState
from hapsu_cleanup.store import LocalStore, PreconditionFailed

B = "wf-instance-b"  # a second Workflow instance (a manual trigger, a duplicate firing)
EXPIRE = DEFAULT_LEASE_SECONDS + TAKEOVER_MARGIN_SECONDS + 1
IDENTIFIERS = (TARGET, OTHER, SOLE, SHARED)


def no_missing_files(*tables) -> bool:
    """Every data file the tables reference exists."""
    for table in tables:
        table.refresh()
        snap = table.current_snapshot()
        if snap is None:
            continue
        for task in table.scan().plan_files():
            if not table.io.new_input(task.file.file_path).exists():
                return False
    return True


def holder(store, owner=OWNER, clock=None) -> Lease:
    return Lease(store, owner, monotonic=clock or (lambda: 0.0))


# ---------------------------------------------------------------- the lease itself


def test_start_continue_refuse_and_release(store):
    a = holder(store)
    a.acquire("start")
    assert read_lease(store).doc["state"] == "held" and a.generation == 1

    with pytest.raises(LeaseHeld, match=OWNER):
        holder(store, B).acquire("start")  # refused at once, not waited for
    with pytest.raises(LeaseLost):
        holder(store, B).acquire("continue")

    again = holder(store)  # a retried step of the same instance, in a new container
    again.acquire("continue")
    assert again.generation == 2
    with pytest.raises(LeaseLost):  # the older process of the same owner is fenced out
        a.fence()

    assert again.release() is True
    b = holder(store, B)
    b.acquire("start")  # released: taken at once, no expiry wait
    assert b.took_over == {"owner": OWNER, "generation": 2, "state": "released", "age_s": 0.0}


def test_continue_needs_an_existing_lease_of_the_same_batch(store):
    with pytest.raises(LeaseLost, match="there is none"):
        holder(store).acquire("continue")
    a = holder(store)
    a.acquire("start")
    a.bind("batch-1")
    with pytest.raises(LeaseLost, match="for batch batch-1"):
        holder(store).acquire("continue", "batch-2")
    holder(store).acquire("continue", "batch-1")


def test_expiry_is_judged_on_the_store_clock(store, clock):
    holder(store).acquire("start")
    clock.advance(DEFAULT_LEASE_SECONDS + TAKEOVER_MARGIN_SECONDS - 1)
    with pytest.raises(LeaseHeld):
        holder(store, B).acquire("start")
    clock.advance(2)
    b = holder(store, B)
    b.acquire("start")
    assert b.took_over["state"] == "expired" and b.took_over["owner"] == OWNER
    assert read_lease(store).doc["generation"] == 2


def test_a_taker_with_a_skewed_clock_cannot_take_early(tmp_path, clock):
    """Only the store's clock decides; a container whose clock runs an hour ahead (here: its
    monotonic clock, the only clock the lease reads in a process) changes nothing."""
    store = LocalStore(tmp_path / "s", clock=clock)
    holder(store).acquire("start")
    clock.advance(60)
    with pytest.raises(LeaseHeld):
        Lease(store, B, monotonic=lambda: 3600.0 + 1e6).acquire("start")


def test_the_holder_stops_trusting_its_lease_before_anyone_may_take_it(store):
    mono = FakeClock(now=0.0)
    a = holder(store, clock=mono)
    a.acquire("start")
    assert a.valid_until == DEFAULT_LEASE_SECONDS - HOLDER_MARGIN_SECONDS
    # the holder's deadline is HOLDER_MARGIN + TAKEOVER_MARGIN before the earliest takeover
    assert (DEFAULT_LEASE_SECONDS + TAKEOVER_MARGIN_SECONDS) - a.valid_until == HOLDER_MARGIN_SECONDS + TAKEOVER_MARGIN_SECONDS

    class Down:
        def __getattr__(self, name):
            return getattr(store, name)

        def put(self, *a, **kw):
            from hapsu_cleanup.store import StoreError

            raise StoreError("R2 unreachable")

    a.store = Down()
    mono.advance(DEFAULT_LEASE_SECONDS)  # renewals failed meanwhile
    with pytest.raises(LeaseError, match="could not confirm"):
        a.fence()


def test_a_lost_put_response_is_recognised_as_our_own_write(store):
    a = holder(store)
    a.acquire("start")

    class LosesResponse:
        """The PUT lands, but the response is lost; the client sees a 412 on its retry."""

        def __init__(self):
            self.fired = False

        def __getattr__(self, name):
            return getattr(store, name)

        def put(self, key, data, **kw):
            if not self.fired:
                self.fired = True
                store.put(key, data, **kw)
                raise PreconditionFailed("retried request after a lost response")
            return store.put(key, data, **kw)

    a.store = LosesResponse()
    a.fence()  # adopts the landed write instead of calling the lease lost
    assert a.lost is None and a.etag == read_lease(store).etag


def test_unknown_lease_format_is_refused(store):
    store.put(LEASE_KEY, b'{"owner": "x"}')
    with pytest.raises(LeaseError, match="unknown format"):
        holder(store).acquire("start")


# ---------------------------------------------------------------- two runs racing


def test_second_run_is_refused_at_every_destructive_moment(tables, make_ctx, catalog_env, fake):
    """While A holds the lease, B (a second instance) is refused at A's commit and at A's
    deletion of replacement files, and the table stays intact."""
    refusals = []

    def try_b(_table_name=None, _attempt=None, _table=None):
        b = make_ctx(owner=B)
        for unit in (lambda: gdpr.plan(b, now=NOW), lambda: gdpr.abort(b, batch_id),
                     lambda: gdpr.restore_compaction_unit(b), lambda: gdpr.run(b, now=NOW)):  # fmt: skip
            with pytest.raises(LeaseHeld):
                unit()
            refusals.append(1)
        # B's own rollback abort never touches A's batch
        assert gdpr.abort(b, batch_id, rollback=True)["status"] == "not_owner"

    a = make_ctx(gdpr.Hooks(before_commit=try_b))
    batch_id = run_units(a)
    written = gdpr_data_files(catalog_env)
    try_b()  # between phase 1 and phase 2: B must not delete A's replacement files
    assert gdpr_data_files(catalog_env) == written
    assert fake.state_of("events") == "disabled"  # B did not restore compaction under A

    gdpr.commit(a, batch_id, "events")  # B tries again right before the catalog commit
    gdpr.commit(a, batch_id, "identity_edges")
    assert gdpr.finalize(a, batch_id)["ok"] is True
    assert len(refusals) == 4 * 3
    assert not event_ids(tables["events"]) & DELETED_EVENTS
    assert no_missing_files(tables["events"], tables["identity_edges"])
    assert read_lease(a.store).doc["state"] == "released"


def test_takeover_right_before_the_commit_stops_the_old_holder(tables, make_ctx, clock, catalog_env):
    """A's lease expires right before its commit (A paused); B takes over and aborts. A's
    commit request is fenced and never sent; B's abort removes the files; nothing is lost."""
    snaps = {}

    def b_takes_over(table_name, attempt, _table):
        clock.advance(EXPIRE)  # the store's clock and A's own clock both jump: a pause
        b = make_ctx(owner=B)
        resumed = gdpr.plan(b, now=NOW)
        assert resumed["status"] == "resumed" and resumed["lease_taken_over_from"]["owner"] == OWNER
        snaps.update(snapshot_ids(tables))

    a = make_ctx(gdpr.Hooks(before_commit=b_takes_over), monotonic=clock)
    batch_id = run_units(a)
    rows_before = all_rows(tables["events"], EVENT_COLUMNS)

    with pytest.raises(LeaseLost):
        gdpr.commit(a, batch_id, "events")
    assert snapshot_ids(tables) == snaps  # nothing reached the catalog
    assert all_rows(tables["events"], EVENT_COLUMNS) == rows_before
    assert gdpr_data_files(catalog_env), "A did not clean up files that are B's now"

    b = make_ctx(owner=B)
    assert gdpr.abort(b, batch_id)["ok"] is True  # B's batch now: B may remove the files
    assert gdpr_data_files(catalog_env) == set()
    assert no_missing_files(tables["events"], tables["identity_edges"])


def test_a_paused_holder_resuming_after_takeover_commits_nothing(tables, make_ctx, clock, catalog_env, fake):
    """A rewrote, then stopped for longer than its lease. B took over and finished the batch.
    A wakes up: every further unit and every destructive step of A is refused."""
    a = make_ctx(monotonic=clock)
    batch_id = run_units(a)
    clock.advance(EXPIRE)

    b = make_ctx(owner=B)
    out = gdpr.run(b, now=NOW)  # resumes the batch A left, to the end
    assert out["ok"] is True and out["batch_id"] == batch_id, out
    snaps = snapshot_ids(tables)
    rows = all_rows(tables["events"], EVENT_COLUMNS)
    files = gdpr_data_files(catalog_env)

    for unit in (lambda: gdpr.commit(a, batch_id, "events"), lambda: gdpr.pause(a, batch_id),
                 lambda: gdpr.rewrite(a, batch_id, "events/2026-10-01"), lambda: gdpr.finalize(a, batch_id)):  # fmt: skip
        with pytest.raises(LeaseLost):
            unit()
    assert gdpr.abort(a, batch_id, rollback=True)["status"] == "not_owner"
    assert snapshot_ids(tables) == snaps and all_rows(tables["events"], EVENT_COLUMNS) == rows
    assert gdpr_data_files(catalog_env) == files
    assert not event_ids(tables["events"]) & DELETED_EVENTS
    assert no_missing_files(tables["events"], tables["identity_edges"])
    assert fake.state_of("events") == "enabled"


def test_a_holder_paused_mid_rewrite_cannot_touch_the_new_owners_files(tables, make_ctx, clock, catalog_env, monkeypatch):
    """A stops between two replacement writes; B takes over and rewrites the same partition.
    A's next write is refused (its own clock says the lease is stale, the renewal fails), and
    replacement paths carry the lease generation, so even a write that slipped through could
    not land on a file of B's."""
    a = make_ctx(monotonic=clock)
    planned = gdpr.plan(a, queue_file=TARGET_QUEUE, now=NOW)
    gdpr.pause(a, planned["batch_id"])
    unit = next(u for u in planned["units"] if u.startswith("events/"))
    real_write = gdpr._write_replacement
    state = {"paused": False}

    def write_then_pause(ctx, table, rows, path, source):
        if ctx.owner == OWNER and not state["paused"]:
            state["paused"] = True
            clock.advance(EXPIRE)
            b = make_ctx(owner=B)
            gdpr.plan(b, now=NOW)
            gdpr.pause(b, planned["batch_id"])
            gdpr.rewrite(b, planned["batch_id"], unit)
        return real_write(ctx, table, rows, path, source)

    monkeypatch.setattr(gdpr, "_write_replacement", write_then_pause)
    with pytest.raises(LeaseLost):
        gdpr.rewrite(a, planned["batch_id"], unit)
    b_state = gdpr.load_batch(make_ctx(owner=B), planned["batch_id"]).state["units"][unit]
    tag = lambda path: path.rsplit("/", 1)[1].split("-", 1)[0]  # noqa: E731 - "g<generation>"
    b_tags = {tag(r["path"]) for r in b_state["replacements"]}
    assert len(b_tags) == 1 and b_state["replacements"]
    assert {tag(p) for p in gdpr_data_files(catalog_env)} == b_tags  # not one file of A's


# ---------------------------------------------------------------- self-healing compaction


def abandon_after(make_ctx, point: str, clock) -> str:
    """Instance A dies (terminated without rollback, or abort retries exhausted) at `point`."""
    a = make_ctx()
    planned = gdpr.plan(a, queue_file=TARGET_QUEUE, now=NOW)
    batch_id = planned["batch_id"]
    if point == "mid_pause":
        a.maintenance.fail_on = {"get"}  # pause dies after saving events' setting and disabling it
        original = a.maintenance.get_compaction
        calls = {"n": 0}

        def flaky(ns, table):
            calls["n"] += 1
            if table == "identity_edges":
                raise RuntimeError("container killed")
            a.maintenance.fail_on = set()
            return original(ns, table)

        a.maintenance.get_compaction = flaky
        with pytest.raises(RuntimeError):
            gdpr.pause(a, batch_id)
        a.maintenance.get_compaction = original
    else:
        gdpr.pause(a, batch_id)
    if point in ("after_rewrite", "abort_exhausted"):
        for unit in planned["units"]:
            gdpr.rewrite(a, batch_id, unit)
    if point == "abort_exhausted":
        a.maintenance.fail_on = {"set-enabled"}
        assert gdpr.abort(a, batch_id, rollback=True)["ok"] is False  # lease kept, not released
        a.maintenance.fail_on = set()
    clock.advance(EXPIRE)
    return batch_id


@pytest.mark.parametrize("point", ["mid_pause", "after_pause", "after_rewrite", "abort_exhausted"])
def test_plan_restores_compaction_an_abandoned_batch_left_disabled(tables, make_ctx, fake, clock, point):
    batch_id = abandon_after(make_ctx, point, clock)
    assert fake.state_of("events") == "disabled"

    b = make_ctx(owner=B)
    planned = gdpr.plan(b, now=NOW)

    assert planned["status"] == "resumed" and planned["batch_id"] == batch_id
    assert planned["compaction_healed"]["events"] == {"before": "enabled", "after": "enabled", "action": "restored"}
    assert {t: fake.state_of(t) for t in fake.states} == dict.fromkeys(fake.states, "enabled")
    state = gdpr.load_batch(b, batch_id).state
    assert state["phase"] != "paused"  # rewrite and commit refuse until pause runs again
    with pytest.raises(gdpr.GdprError, match="run pause"):
        gdpr.rewrite(b, batch_id, planned["units"][0])
    # the resumed run finishes the batch correctly
    out = gdpr.run(b, now=NOW)
    assert out["ok"] is True and not event_ids(tables["events"]) & DELETED_EVENTS
    assert fake.state_of("events") == "enabled"


def test_plan_does_not_heal_while_the_run_is_alive(tables, make_ctx, fake, clock):
    batch_id = abandon_after(make_ctx, "after_pause", clock)
    a = make_ctx()
    gdpr.plan(a, now=NOW)  # A is back (a retried step): its lease again, compaction re-healed
    gdpr.pause(a, batch_id)
    with pytest.raises(LeaseHeld):
        gdpr.plan(make_ctx(owner=B), now=NOW)
    with pytest.raises(LeaseHeld):
        gdpr.restore_compaction_unit(make_ctx(owner=B))
    assert fake.state_of("events") == "disabled"


def test_heal_never_enables_a_table_an_operator_had_disabled(tables, make_ctx, fake, clock):
    fake.states["events"] = CompactionState("disabled", "128", "disabled")  # operator's choice
    batch_id = abandon_after(make_ctx, "after_pause", clock)
    planned = gdpr.plan(make_ctx(owner=B), now=NOW)
    assert planned["compaction_healed"]["events"]["action"] == "left_disabled"
    assert planned["compaction_healed"]["identity_edges"]["action"] == "restored"
    assert fake.state_of("events") == "disabled" and fake.state_of("identity_edges") == "enabled"
    assert ("set", "events", "enabled") not in fake.calls
    assert gdpr.load_batch(make_ctx(owner=B), batch_id).state["compaction"]["events"]["restored"] is True


def test_compaction_disabled_without_an_open_batch_is_left_alone(tables, make_ctx, fake):
    assert gdpr.run(make_ctx(), queue_file=TARGET_QUEUE, now=NOW)["ok"] is True
    fake.states["events"] = CompactionState("disabled", "128", "disabled")  # operator, later
    fake.calls.clear()
    gdpr.plan(make_ctx(owner=B), now=NOW)
    out = gdpr.restore_compaction_unit(make_ctx(owner=B))
    assert out["status"] == "noop" and fake.state_of("events") == "disabled"
    assert not [c for c in fake.calls if c[0] == "set"]


def test_restore_compaction_unit_is_idempotent(tables, make_ctx, fake, clock):
    batch_id = abandon_after(make_ctx, "after_rewrite", clock)
    first = gdpr.restore_compaction_unit(make_ctx(owner="operator"))
    assert first["status"] == "restored" and first["batch_id"] == batch_id
    assert first["lease_taken_over_from"]["owner"] == OWNER
    assert fake.state_of("events") == fake.state_of("identity_edges") == "enabled"
    sets = len([c for c in fake.calls if c[0] == "set"])
    second = gdpr.restore_compaction_unit(make_ctx(owner="operator"))
    assert second["status"] == "noop" and len([c for c in fake.calls if c[0] == "set"]) == sets
    assert read_lease(make_ctx().store).doc["state"] == "released"
    # A, the instance that died, cannot continue the batch any more
    with pytest.raises(LeaseLost):
        gdpr.commit(make_ctx(), batch_id, "events")


# ---------------------------------------------------------------- preview (plan --dry-run)


def test_preview_writes_nothing_and_reports_the_plan(tables, make_ctx, store, fake, catalog_env):
    store.put(QUEUE_KEY, TARGET_QUEUE)
    queue_etag = store.get(QUEUE_KEY).etag
    snaps = snapshot_ids(tables)
    metadata = {n: t.refresh().metadata_location for n, t in tables.items()}
    warehouse = gdpr_data_files(catalog_env)
    ctx = make_ctx()
    ctx.store = RecordingStore(store)

    out = gdpr.preview(ctx, now=NOW)

    assert ctx.store.writes == []
    assert store.get(QUEUE_KEY).etag == queue_etag and store.get(LEASE_KEY) is None
    assert store.get("index.json") is None
    assert snapshot_ids(tables) == snaps
    assert {n: t.refresh().metadata_location for n, t in tables.items()} == metadata
    assert gdpr_data_files(catalog_env) == warehouse
    assert not [c for c in fake.calls if c[0] == "set"]
    assert out["status"] == "would_plan" and out["dry_run"] is True
    assert out["requests_to_claim"] == ["req-1"] and out["targets"] == 1
    assert out["anonymous_ids"] == 1 and out["conflicts"] == 1
    assert out["unit_count"] == len(out["units"]) > 0
    assert out["bytes_to_read"] > 0 and 0 < out["bytes_to_rewrite_at_most"] <= out["bytes_to_read"]
    assert [(d["table"], d["day"]) for d in out["deferred_partitions"]] == [
        ("events", "2026-11-27"), ("events", "2026-11-29")]  # fmt: skip
    text = json.dumps(out)
    for identifier in IDENTIFIERS:
        assert identifier not in text

    real = gdpr.plan(make_ctx(), now=NOW)  # the preview matched what plan then does
    assert real["units"] == out["units"] and real["targets"] == out["targets"]


def test_preview_of_an_open_batch_and_under_a_live_lease_writes_nothing(tables, make_ctx, store, clock):
    abandon_after(make_ctx, "after_pause", clock)
    ctx = make_ctx(owner=B)
    ctx.store = RecordingStore(store)
    out = gdpr.preview(ctx, now=NOW)
    assert out["status"] == "would_resume" and out["refused_by_lease"] is False
    assert out["compaction"]["events"]["assessment"] == "abandoned_plan_restores"
    assert ctx.store.writes == []

    gdpr.plan(make_ctx(owner=B), now=NOW)  # B now holds a live lease
    ctx.store.writes.clear()
    out = gdpr.preview(ctx, now=NOW)
    assert out["refused_by_lease"] is True and out["lease"]["owner"] == B
    assert ctx.store.writes == []


# ---------------------------------------------------------------- status


def test_status_reports_without_identifiers(tables, make_ctx, store, fake, clock):
    store.put(QUEUE_KEY, TARGET_QUEUE)
    a = make_ctx()
    planned = gdpr.plan(a, now=NOW)
    gdpr.pause(a, planned["batch_id"])
    gdpr.rewrite(a, planned["batch_id"], planned["units"][0])
    ctx = make_ctx(owner=B)
    ctx.store = RecordingStore(store)

    live = gdpr.status(ctx, now=NOW)
    clock.advance(EXPIRE)
    abandoned = gdpr.status(ctx, now=NOW)

    assert ctx.store.writes == []
    assert live["open_batch"]["batch_id"] == planned["batch_id"] and live["open_batch"]["phase"] == "paused"
    assert live["open_batch"]["units_by_status"]["prepared"] + live["open_batch"]["units_by_status"].get("skipped", 0) == 1
    assert live["lease"]["state"] == "held" and live["lease"]["owner"] == OWNER
    assert live["lease"]["takeover_possible_in_s"] > 0
    assert live["compaction"]["events"] == {"now": "disabled", "saved_before_pause": "enabled", "restored": False,
                                            "assessment": "paused_by_running_batch"}  # fmt: skip
    assert abandoned["lease"]["state"] == "expired"
    assert abandoned["compaction"]["events"]["assessment"] == "abandoned_plan_restores"
    assert live["queue"] == {"requests": 0, "pending": 0}
    for out in (live, abandoned):
        text = json.dumps(out)
        for identifier in (*IDENTIFIERS, "req-1"):
            assert identifier not in text


# ---------------------------------------------------------------- operator TTL during a GDPR run


def test_an_operator_ttl_between_rewrite_and_commit(tables, make_ctx, catalog):
    """An operator-triggered TTL (it does not take the GDPR lease) commits between rewrite and
    commit. A TTL drops a prefix of days, so the earliest prepared partition is gone: commit
    reports it stale (structured), the rewrite finds nothing left there, and the second
    commit lands. A day between the first and last rewritten day that the TTL dropped would
    only be a retried conflict; nothing is lost or resurrected either way."""
    events = tables["events"]
    events.append(records(events, [{"__ingest_ts": at(date(2026, 10, 20), 1), "project_id": "p1",
                                    "event_id": "x-kept", "distinct_id": OTHER}]))  # fmt: skip
    ctx = make_ctx()
    batch_id = run_units(ctx)
    retention = (NOW.date() - date(2026, 10, 2)).days  # cutoff 2026-10-02: drops 2026-10-01
    settings = ctx.settings
    dropped = ttl.run(catalog, settings, as_of=NOW.date(), retention_days=retention, dry_run=False)
    assert dropped["ok"] is True, dropped

    with pytest.raises(gdpr.StalePrepare) as stale:
        gdpr.commit(ctx, batch_id, "events")
    assert stale.value.units == ["events/2026-10-01"]
    assert gdpr.rewrite(ctx, batch_id, "events/2026-10-01")["status"] == "skipped"
    assert gdpr.commit(ctx, batch_id, "events")["status"] == "committed"
    assert "x-kept" in event_ids(events) and not event_ids(events) & DELETED_EVENTS
    assert no_missing_files(events)
