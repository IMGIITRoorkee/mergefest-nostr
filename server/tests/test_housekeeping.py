"""Tests for expired-event housekeeping, lease coordination, and disk reclamation."""

import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from chaupal import registrations
from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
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
    s = Store(str(tmp_path / "hk.db"), now=clock)
    yield s
    s.close()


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

    stats = store.housekeep()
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

    stats = store.housekeep()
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

    stats = store.housekeep()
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

    stats = store.housekeep()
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

    stats = store.housekeep()
    assert stats is not None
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
    stats = store.housekeep()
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

    assert store.claim_housekeeping_lease("worker-a", interval=0)
    batches = []
    more = True
    while more:
        stats, more = store.housekeep_batch("worker-a", batch_size=5)
        batches.append(stats)
        assert stats.total_events <= 5
    store.finish_housekeeping_lease("worker-a", completed=True)

    assert len(batches) >= 3
    assert sum(b.likes for b in batches) == 12
    assert sum(b.expired_events for b in batches) == 1
    assert store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 0


def test_lease_mutual_exclusion_interval_and_takeover(store, clock):
    assert store.claim_housekeeping_lease("w1", interval=300, lease_seconds=30)
    assert not store.claim_housekeeping_lease("w2", interval=300, lease_seconds=30)

    # Active lease expired (crash recovery) -> w2 can take over.
    clock.advance(31)
    assert store.claim_housekeeping_lease("w2", interval=300, lease_seconds=30)
    # Former owner cannot release or write batches after losing the lease.
    stats, more = store.housekeep_batch("w1")
    assert stats.total_events == 0 and not more
    store.finish_housekeeping_lease("w1", completed=True)
    # w2 finishes; interval prevents immediate re-run.
    store.finish_housekeeping_lease("w2", completed=True)
    assert not store.claim_housekeeping_lease("w1", interval=300, lease_seconds=30)

    clock.advance(301)
    assert store.claim_housekeeping_lease("w1", interval=300, lease_seconds=30)


def test_new_db_shrinks_after_housekeeping_and_passes_integrity_check(tmp_path, clock, new_key):
    db_path = tmp_path / "shrink.db"
    store = Store(str(db_path), now=clock)
    assert store.db.execute("PRAGMA auto_vacuum").fetchone()[0] == 2

    author = new_key()
    for i in range(400):
        store.add_event(
            sign_event(
                author,
                1,
                f"post {i} " + ("a" * 500),
                [["t", "bulk"], ["expiration", str(int(clock.t) - 1)]],
                created_at=100 + i,
            )
        )
    keep = sign_event(author, 1, "stay", [], created_at=900)
    store.add_event(keep)
    store.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    before_bytes = db_path.stat().st_size

    stats = store.housekeep(batch_size=50, vacuum_pages=100)
    assert stats is not None
    assert stats.expired_events == 400
    assert store.db.execute("PRAGMA freelist_count").fetchone()[0] == 0
    assert store.db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    store.close()

    after_bytes = db_path.stat().st_size
    assert after_bytes < before_bytes


def test_legacy_auto_vacuum_none_db_still_cleans_rows(tmp_path, clock, new_key):
    db_path = tmp_path / "legacy.db"
    raw = sqlite3.connect(db_path)
    raw.execute("PRAGMA auto_vacuum = NONE")
    raw.execute("CREATE TABLE legacy_marker (x INTEGER)")
    raw.commit()
    raw.close()

    store = Store(str(db_path), now=clock)
    assert store.db.execute("PRAGMA auto_vacuum").fetchone()[0] == 0
    author = new_key()
    store.add_event(
        sign_event(author, 1, "old", [["expiration", str(int(clock.t) - 5)]], created_at=100)
    )
    stats = store.housekeep()
    assert stats is not None
    assert stats.expired_events == 1
    assert store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 0
    store.close()


def test_user_version_4_migrates_to_5_with_expires_index(tmp_path, clock):
    db_path = tmp_path / "v4.db"
    store = Store(str(db_path), now=clock)
    assert store.db.execute("PRAGMA user_version").fetchone()[0] == 5
    store.db.execute("DROP INDEX IF EXISTS events_expires_at")
    store.db.execute("PRAGMA user_version = 4")
    store.db.commit()
    store.close()

    reopened = Store(str(db_path), now=clock)
    try:
        assert reopened.db.execute("PRAGMA user_version").fetchone()[0] == 5
        indexes = {
            r[0] for r in reopened.db.execute("SELECT name FROM sqlite_master WHERE type = 'index'")
        }
        assert "events_expires_at" in indexes
    finally:
        reopened.close()


def test_lifespan_runs_background_housekeeping(tmp_path, new_key):
    db_path = tmp_path / "lifespan.db"
    settings = Settings(db_path=str(db_path), housekeeping_interval=1, housekeeping_batch_size=10)
    author = new_key()
    now = int(time.time())
    pre = Store(str(db_path))
    pre.add_event(sign_event(author, 1, "expired", [["expiration", str(now - 60)]], now - 100))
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
    store.housekeep()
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

    monkeypatch.setattr(store, "claim_housekeeping_lease", fail)
    monkeypatch.setattr(app, "HOUSEKEEPING_BUSY_RETRIES", 1)
    asyncio.run(app._run_housekeeping_cycle(store, settings, "worker"))
    assert (message in caplog.text) == (message != "database is locked")
