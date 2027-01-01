"""Tests for expired-event housekeeping, moderation, and coordination."""

import asyncio
import json
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from chaupal import migrations, registrations
from chaupal.app import _run_housekeeping_cycle, create_app
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.polls import POLL, VOTE
from chaupal.store import REACTION_KIND, REPORT_KIND, WORKSHOP_KIND, Store


class FakeClock:
    def __init__(self, start: float = 10_000.0):
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


@pytest.fixture
def clock():
    return FakeClock()


@pytest.fixture
def store(tmp_path, clock):
    db_path = str(tmp_path / "hk.db")
    migrate(db_path)
    s = Store(db_path, now=clock)
    yield s
    s.close()


def sweep(store):
    return asyncio.run(_run_housekeeping_cycle(store, Settings(housekeeping_interval=0)))


def test_deletes_expired_events_and_tags_only(store, clock, new_key):
    author = new_key()
    exact = sign_event(
        author, 1, "expires now", [["t", "gone"], ["expiration", str(int(clock.t))]], 100
    )
    past = sign_event(
        author, 1, "expired earlier", [["t", "gone"], ["expiration", str(int(clock.t) - 50)]], 101
    )
    future = sign_event(
        author, 1, "expires next", [["t", "stay"], ["expiration", str(int(clock.t) + 1)]], 102
    )
    permanent = sign_event(author, 1, "no expiry", [["t", "stay"]], 103)
    for ev in (exact, past, future, permanent):
        store.add_event(ev)

    clock.advance(30 * 86400 + 1)
    stats = sweep(store)
    assert stats is not None
    assert stats.expired_events == 2

    ids = {r[0] for r in store.db.execute("SELECT id FROM events")}
    assert ids == {future["id"], permanent["id"]}
    tag_event_ids = {r[0] for r in store.db.execute("SELECT event_id FROM event_tags")}
    assert tag_event_ids == {future["id"], permanent["id"]}


def test_hidden_posts_and_reasons_deleted_but_hidden_slots_kept(store, clock, new_key):
    author = new_key()
    exp_post = sign_event(
        author, 1, "exp hidden", [["expiration", str(int(clock.t) - 10)]], created_at=100
    )
    live_post = sign_event(author, 1, "live hidden", [], created_at=101)
    exp_notice = sign_event(
        author,
        30023,
        "exp notice",
        [["d", "notice-1"], ["expiration", str(int(clock.t) - 10)]],
        created_at=102,
    )
    for ev in (exp_post, live_post, exp_notice):
        store.add_event(ev)
    assert store.set_hidden(exp_post["id"], True, "bad expired post")
    assert store.set_hidden(live_post["id"], True, "bad live post")
    assert store.set_hidden(exp_notice["id"], True)

    clock.advance(30 * 86400 + 1)
    stats = sweep(store)
    assert stats is not None
    assert stats.hidden_posts == 1
    assert stats.hide_reasons == 1

    assert [r[0] for r in store.db.execute("SELECT id FROM hidden_posts")] == [live_post["id"]]
    assert [r[0] for r in store.db.execute("SELECT id FROM hide_reasons")] == [live_post["id"]]
    slots = [tuple(r) for r in store.db.execute("SELECT pubkey, kind, key FROM hidden_slots")]
    assert slots == [(public_key(author), 30023, "notice-1")]


def test_likes_follow_nip25_last_e_tag_and_replies_are_kept(store, clock, new_key):
    alice = new_key()
    bob = new_key()
    exp_post = sign_event(alice, 1, "old", [["expiration", str(int(clock.t) - 5)]], 100)
    live_post = sign_event(alice, 1, "live", [], 101)
    store.add_event(exp_post)
    store.add_event(live_post)

    like_expired = sign_event(
        bob, REACTION_KIND, "+", [["e", exp_post["id"]], ["p", public_key(alice)]], 102
    )
    # Earlier e tag points at expired post, but last e tag targets live post -> keep.
    like_live_last = sign_event(
        bob,
        REACTION_KIND,
        "+",
        [["e", exp_post["id"]], ["e", live_post["id"]], ["p", public_key(alice)]],
        103,
    )
    reply = sign_event(bob, 1, "reply context", [["e", exp_post["id"]]], 104)
    for ev in (like_expired, like_live_last, reply):
        store.add_event(ev)

    clock.advance(30 * 86400 + 1)
    stats = sweep(store)
    assert stats is not None
    assert stats.expired_events == 1
    assert stats.likes == 1

    ids = {r[0] for r in store.db.execute("SELECT id FROM events")}
    assert ids == {live_post["id"], like_live_last["id"], reply["id"]}


def test_votes_on_expired_polls_deleted_and_live_poll_votes_kept(store, clock, new_key):
    club = new_key()
    voter = new_key()
    exp_poll = sign_event(
        club,
        POLL,
        "Expired poll",
        [
            ["option", "a", "A"],
            ["option", "b", "B"],
            ["endsAt", str(int(clock.t) + 100)],
            ["expiration", str(int(clock.t) - 10)],
        ],
        100,
    )
    live_poll = sign_event(
        club,
        POLL,
        "Live poll",
        [["option", "a", "A"], ["option", "b", "B"], ["endsAt", str(int(clock.t) + 100)]],
        101,
    )
    store.add_event(exp_poll)
    store.add_event(live_poll)
    exp_vote = sign_event(voter, VOTE, "", [["e", exp_poll["id"]], ["response", "a"]], 102)
    live_vote = sign_event(voter, VOTE, "", [["e", live_poll["id"]], ["response", "a"]], 103)
    store.add_event(exp_vote)
    store.add_event(live_vote)

    clock.advance(30 * 86400 + 1)
    stats = sweep(store)
    assert stats is not None
    assert stats.expired_events == 1
    assert stats.votes == 1

    ids = {r[0] for r in store.db.execute("SELECT id FROM events")}
    assert ids == {live_poll["id"], live_vote["id"]}


def test_reports_follow_expired_posts_and_slots(store, clock, new_key):
    author = new_key()
    reporter = new_key()
    pub = public_key(author)

    exp_post = sign_event(author, 1, "exp", [["expiration", str(int(clock.t) - 5)]], 100)
    live_post = sign_event(author, 1, "live", [], 101)
    exp_notice = sign_event(
        author, 30023, "old notice", [["d", "exp-slot"], ["expiration", str(int(clock.t) - 5)]], 102
    )
    live_notice = sign_event(author, 30023, "live notice", [["d", "live-slot"]], 103)
    for ev in (exp_post, live_post, exp_notice, live_notice):
        store.add_event(ev)

    rep_exp_e = sign_event(
        reporter, REPORT_KIND, "", [["e", exp_post["id"], "spam"], ["p", pub]], 104
    )
    rep_live_e = sign_event(
        reporter, REPORT_KIND, "", [["e", live_post["id"], "spam"], ["p", pub]], 105
    )
    rep_exp_a = sign_event(
        reporter,
        REPORT_KIND,
        "",
        [["a", f"30023:{pub}:exp-slot", "spam"], ["p", pub]],
        106,
    )
    # Report has an old expired e tag, but its a tag resolves to a live slot -> keep.
    rep_live_a = sign_event(
        reporter,
        REPORT_KIND,
        "",
        [
            ["e", exp_post["id"], "spam"],
            ["a", f"30023:{pub}:live-slot", "spam"],
            ["p", pub],
        ],
        107,
    )
    rep_p_only = sign_event(reporter, REPORT_KIND, "", [["p", pub, "impersonation"]], 108)
    for ev in (rep_exp_e, rep_live_e, rep_exp_a, rep_live_a, rep_p_only):
        store.add_event(ev)

    assert sweep(store).expired_events == 0
    assert exp_post in [r["post"] for r in store.reported_posts()]
    assert store.dismiss_post(exp_post["id"])
    clock.advance(31 * 86400)
    stats = sweep(store)
    assert not store.db.execute("SELECT 1 FROM dismissed_reports").fetchone()
    assert stats.expired_events == 2
    assert stats.reports == 2

    ids = {r[0] for r in store.db.execute("SELECT id FROM events")}
    assert ids == {
        live_post["id"],
        live_notice["id"],
        rep_live_e["id"],
        rep_live_a["id"],
        rep_p_only["id"],
    }


def test_workshop_registrations_and_tickets_deleted_for_expired_event(store, clock, new_key):
    club = new_key()
    student = new_key()
    store.add_member(public_key(club), "quizclub", "club")
    store.add_member(public_key(student), "meera", "student")

    exp_ws = sign_event(
        club,
        WORKSHOP_KIND,
        "expired workshop",
        [["d", "old-ws"], ["capacity", "10"], ["expiration", str(int(clock.t) + 10)]],
        100,
    )
    live_ws = sign_event(
        club, WORKSHOP_KIND, "live workshop", [["d", "live-ws"], ["capacity", "10"]], 101
    )
    store.add_event(exp_ws)
    store.add_event(live_ws)

    exp_addr = f"{WORKSHOP_KIND}:{public_key(club)}:old-ws"
    live_addr = f"{WORKSHOP_KIND}:{public_key(club)}:live-ws"
    registrations.registration(store, public_key(student), exp_addr, "join", 0)
    registrations.registration(store, public_key(student), exp_addr, "ticket")
    registrations.registration(store, public_key(student), live_addr, "join", 0)
    registrations.registration(store, public_key(student), live_addr, "ticket")

    clock.advance(20)
    clock.advance(30 * 86400 + 1)
    stats = sweep(store)
    assert stats is not None
    assert stats.expired_events == 1
    assert stats.workshop_registrations == 1
    assert stats.signup_tickets == 1

    remaining_regs = [r[0] for r in store.db.execute("SELECT workshop FROM workshop_registrations")]
    remaining_tickets = [r[0] for r in store.db.execute("SELECT workshop FROM signup_tickets")]
    assert remaining_regs == [live_addr]
    assert remaining_tickets == [live_addr]


def test_batch_size_bounds_deletions_when_dependents_exceed_batch(store, clock, new_key):
    author = new_key()
    post = sign_event(author, 1, "popular", [["expiration", str(int(clock.t) - 5)]], 100)
    store.add_event(post)
    for i in range(12):
        liker = new_key()
        store.add_event(sign_event(liker, REACTION_KIND, "+", [["e", post["id"]]], 101 + i))

    clock.advance(31 * 86400)
    plan = store.start_housekeeping(store.db, 0)
    batches = []
    more = True
    while more:
        stats, more = store.housekeep_batch(store.db, plan, 5)
        batches.append(stats)
        assert stats.total_events <= 5

    assert len(batches) >= 3
    assert sum(b.likes for b in batches) == 12
    assert sum(b.expired_events for b in batches) == 1
    assert store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 0


def test_one_run_per_interval(store, clock):
    assert store.start_housekeeping(store.db, 300)
    assert store.start_housekeeping(store.db, 300) is None
    clock.advance(301)
    assert store.start_housekeeping(store.db, 300)


def test_hidden_notice_can_still_be_unhidden(store, clock, new_key):
    key = new_key()
    notice = sign_event(key, 30023, "old", [["d", "test"], ["expiration", "9999"]], 100)
    address = f"30023:{public_key(key)}:test"
    store.add_event(notice)
    plan = store.start_housekeeping(store.db, 0)
    store.add_event(
        sign_event(new_key(), REPORT_KIND, "", [["a", address, "spam"], ["p", public_key(key)]])
    )
    assert store.housekeep_batch(store.db, plan, 10)[0].total_events == 0
    store.set_hidden(notice["id"], True)
    clock.advance(31 * 86400)
    sweep(store)
    assert store.reported_posts()[0]["hidden"]
    edit = sign_event(key, 30023, "new", [["d", "test"]], 101)
    assert store.add_event(edit)
    assert store.reported_posts()[0]["post"] == edit
    assert store.set_hidden(edit["id"], False)
    assert not store.is_event_hidden(edit)


def test_legacy_auto_vacuum_none_db_still_cleans_rows(tmp_path, clock, new_key):
    db_path = tmp_path / "legacy.db"
    raw = sqlite3.connect(db_path)
    raw.execute("PRAGMA auto_vacuum = NONE")
    raw.execute("CREATE TABLE legacy_marker (x INTEGER)")
    raw.commit()
    raw.close()

    migrate(str(db_path))
    store = Store(str(db_path), now=clock)
    assert store.db.execute("PRAGMA auto_vacuum").fetchone()[0] == 0
    author = new_key()
    store.add_event(
        sign_event(author, 1, "old", [["expiration", str(int(clock.t) - 5)]], created_at=100)
    )
    clock.advance(30 * 86400 + 1)
    stats = sweep(store)
    assert stats is not None
    assert stats.expired_events == 1
    assert store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 0
    store.close()


def test_migration_adds_housekeeping_schema(tmp_path, clock):
    db_path = tmp_path / "v5.db"
    migrate(str(db_path))
    with sqlite3.connect(db_path) as db:
        assert migrations.version(db) == migrations.VERSION == 6
        db.execute("DROP TABLE expired_ids")
        db.execute("DROP TABLE expired_slots")
        db.execute("DROP INDEX IF EXISTS events_expires_at")
        db.execute("DELETE FROM relay_state WHERE key = 'housekeeping'")
        db.execute("PRAGMA user_version = 5")
        db.commit()

    assert migrate(str(db_path)) == 5
    reopened = Store(str(db_path), now=clock)
    try:
        assert migrations.version(reopened.db) == 6
        tables = {
            r[0] for r in reopened.db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        indexes = {
            r[0] for r in reopened.db.execute("SELECT name FROM sqlite_master WHERE type = 'index'")
        }
        assert {"expired_ids", "expired_slots"} <= tables
        assert {"expired_by_time", "events_expires_at"} <= indexes
        assert (
            reopened.db.execute(
                "SELECT value FROM relay_state WHERE key = 'housekeeping'"
            ).fetchone()[0]
            == "-1"
        )
    finally:
        reopened.close()


def test_housekeeping_batch_holds_lock_briefly(store, clock, new_key):
    author = new_key()
    other = new_key()
    expired_time = str(int(clock.t) - 10)
    expired_ids = []
    for i in range(500):
        post = sign_event(
            author,
            1,
            f"expired {i} " + ("x" * 120),
            [["t", f"old{i % 5}"], ["expiration", expired_time]],
            created_at=100 + i,
        )
        store.add_event(post)
        expired_ids.append(post["id"])
    for post_id in expired_ids[:50]:
        store.add_event(sign_event(other, REACTION_KIND, "+", [["e", post_id]], 200))
    for post_id in expired_ids[50:70]:
        store.set_hidden(post_id, True, "spam")
    for post_id in expired_ids[70:90]:
        store.add_event(
            sign_event(other, REPORT_KIND, "", [["e", post_id, "spam"], ["p", public_key(author)]])
        )
    poll = sign_event(
        author,
        POLL,
        "Old poll?",
        [["option", "a", "A"], ["option", "b", "B"], ["expiration", expired_time]],
        created_at=250,
    )
    store.add_event(poll)
    for _ in range(20):
        voter = new_key()
        store.add_event(sign_event(voter, VOTE, "", [["e", poll["id"]], ["response", "a"]], 260))
    club_post = sign_event(author, 1111, "club post", [["expiration", expired_time]], 270)
    store.add_event(club_post)
    store.add_event(sign_event(other, 4550, json.dumps(club_post), [["e", club_post["id"]]], 271))
    workshop = sign_event(
        author,
        WORKSHOP_KIND,
        "Old workshop",
        [["d", "ws-1"], ["start", "100"], ["expiration", expired_time]],
        created_at=280,
    )
    store.add_event(workshop)
    ws_address = f"{WORKSHOP_KIND}:{public_key(author)}:ws-1"
    store.db.execute(
        "INSERT INTO workshop_registrations (workshop, member, revision, active)"
        " VALUES (?, ?, 1, 1)",
        (ws_address, public_key(other)),
    )
    store.db.commit()

    clock.advance(31 * 86400)
    plan = store.start_housekeeping(store.db, 0)
    assert plan is not None
    durations = []
    while True:
        t0 = time.perf_counter()
        _stats, more = store.housekeep_batch(store.db, plan, 100)
        durations.append(time.perf_counter() - t0)
        if not more:
            break

    assert durations
    assert max(durations) < 0.1
    assert store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 0
    assert store.db.execute("SELECT COUNT(*) FROM hidden_posts").fetchone()[0] == 0
    assert store.db.execute("SELECT COUNT(*) FROM workshop_registrations").fetchone()[0] == 0


def test_lifespan_runs_background_housekeeping(tmp_path, new_key):
    db_path = tmp_path / "lifespan.db"
    migrate(str(db_path))
    settings = Settings(db_path=str(db_path), housekeeping_interval=1, housekeeping_batch_size=10)
    author = new_key()
    now = int(time.time())
    pre = Store(str(db_path))
    pre.add_event(
        sign_event(author, 1, "expired", [["expiration", str(now - 31 * 86400)]], now - 100)
    )
    pre.close()

    app = create_app(settings)
    with TestClient(app):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            count = app.state.store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
            if count == 0:
                break
            time.sleep(0.05)
        assert app.state.store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 0
    app.state.store.close()


def test_expired_notice_rejects_replay_but_accepts_new_edit(store, clock, new_key):
    author = new_key()
    tags = [["d", "notice"]]
    original = sign_event(author, 30023, "original", tags, 100)
    edit = sign_event(author, 30023, "edit", tags + [["expiration", str(int(clock()))]], 101)
    assert store.add_event(original)
    assert store.add_event(edit)
    clock.advance(31 * 86400)
    sweep(store)
    assert not store.has_event(edit["id"])
    assert not store.add_event(original)
    assert not store.add_event(edit)
    address = [["a", f"30023:{public_key(author)}:notice"]]
    report = sign_event(new_key(), REPORT_KIND, "", address, 102)
    assert not store.add_event(report)
    assert store.add_event(sign_event(author, 30023, "extended", tags, 103))
    assert store.add_event(report)


@pytest.mark.parametrize("message", ["database is locked", "database or disk is full"])
def test_housekeeping_logs_non_lock_errors(store, settings, monkeypatch, caplog, message):
    import asyncio

    from chaupal import app

    def fail(*args, **kwargs):
        raise sqlite3.OperationalError(message)

    monkeypatch.setattr(store, "start_housekeeping", fail)
    monkeypatch.setattr(app, "HOUSEKEEPING_BUSY_RETRIES", 1)
    asyncio.run(app._run_housekeeping_cycle(store, settings))
    assert (message in caplog.text) == (message != "database is locked")


def test_late_report_and_replay_window(store, clock, new_key):
    author = new_key()
    post = sign_event(author, 1, "abuse", [["expiration", "10300"]], 10000)
    store.add_event(post)
    clock.advance(360)
    assert sweep(store).expired_events == 0
    clock.advance(60)
    report = sign_event(
        new_key(), REPORT_KIND, "", [["e", post["id"], "spam"], ["p", public_key(author)]], 10420
    )
    assert store.add_event(report)
    assert store.reported_posts()[0]["post"] == post
    clock.advance(30 * 86400 - 120)
    assert sweep(store).expired_events == 0
    clock.advance(1)
    assert sweep(store).reports == 1
    assert not store.add_event(report)
    clock.advance(30 * 86400)
    sweep(store)
    assert not store.db.execute("SELECT 1 FROM expired_ids").fetchone()


def test_hidden_club_post_and_approval_removed_together(store, clock, new_key):
    post = sign_event(new_key(), 1111, "hidden", [["expiration", "9999"]], 100)
    approval = sign_event(new_key(), 4550, json.dumps(post), [["e", post["id"]]], 101)
    assert store.add_event(post)
    assert store.add_event(approval)
    assert store.set_hidden(post["id"], True)
    clock.advance(31 * 86400)
    stats, _ = store.housekeep_batch(store.db, store.start_housekeeping(store.db, 0), 1)
    assert stats.approvals == stats.hidden_posts == stats.expired_events == 1
    assert not store.has_event(approval["id"])
    assert not store.add_event(approval)


def test_dismissed_notice_edited_before_expiry(store, clock, new_key):
    key = new_key()
    address = f"30023:{public_key(key)}:test"
    tags = [["d", "test"]]
    store.add_event(sign_event(key, 30023, "old", tags, 100))
    store.add_event(
        sign_event(new_key(), REPORT_KIND, "", [["a", address, "spam"], ["p", public_key(key)]])
    )
    assert store.dismiss_slot(address)
    store.add_event(sign_event(key, 30023, "edit", tags + [["expiration", "9999"]], 101))
    clock.advance(31 * 86400)
    assert sweep(store).reports == 1
    assert not store.db.execute("SELECT 1 FROM dismissed_reports").fetchone()


def test_expired_slot_keeps_nostr_tie_break(store, clock, new_key):
    key = new_key()
    tags = [["d", "notice"], ["expiration", "9999"]]
    winner, swept, loser = sorted(
        (sign_event(key, 30023, str(i), tags, 100) for i in range(3)),
        key=lambda event: event["id"],
    )
    assert store.add_event(swept)
    clock.advance(31 * 86400)
    sweep(store)
    assert not store.add_event(loser)
    assert store.add_event(winner)
