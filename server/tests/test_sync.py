import socket
import sqlite3
import threading
import time
from contextlib import closing

import pytest
import uvicorn

from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.peer import encode
from chaupal.store import REPORT_KIND, Store
from chaupal.sync import Sync, authorization


@pytest.fixture
def peer(settings, new_key):
    secret = new_key()
    settings.sync_pubkey = public_key(secret)
    return secret


@pytest.fixture
def backup(tmp_path):
    with closing(Store(str(tmp_path / "backup.db"))) as store:
        yield store


@pytest.fixture
def primary(app, peer):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", loop="asyncio"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(0.025)
            assert server.started
            yield f"ws://127.0.0.1:{sock.getsockname()[1]}"
        finally:
            server.should_exit = True
            thread.join(timeout=5)


def test_peer_access_is_opt_in_and_signed(client, settings, new_key):
    url = "https://testserver/api/sync/snapshot"
    secret = new_key()
    header = {"Authorization": authorization(secret, url, "GET", None)}
    assert client.get(url, headers=header).status_code == 403
    settings.sync_pubkey = public_key(secret)
    insecure = "http://testserver/api/sync/snapshot"
    signed = {"Authorization": authorization(secret, insecure, "GET", None)}
    assert client.get(insecure, headers=signed).status_code == 403
    assert client.get(url).status_code == 403
    assert client.get(url + "?other", headers=header).status_code == 403
    assert (
        client.post("https://testserver/api/sync/events", headers=header, content=b"[]").status_code
        == 403
    )
    response = client.get(url, headers=header)
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    header["If-None-Match"] = response.headers["etag"]
    assert client.get(url, headers=header).status_code == 304


def test_upload_validates_body_membership_roles_and_individual_events(
    client, member_key, peer, store
):
    url = "https://testserver/api/sync/events"
    good = sign_event(member_key, 1, "good")
    events = [
        None,
        sign_event(peer, 1, "not a member"),
        sign_event(member_key, 31922, "student calendar"),
        sign_event(member_key, 20001, "ephemeral"),
        dict(good, sig="0" * 128),
        dict(good, content="changed"),
        sign_event(member_key, 1, "future", created_at=int(time.time()) + 3600),
        good,
    ]
    data = encode(events)
    header = {"Authorization": authorization(peer, url, "POST", data)}
    assert client.post(url, content=encode([good]), headers=header).status_code == 403
    response = client.post(url, content=data, headers=header)
    assert [ok for ok, _ in response.json()] == [False] * 7 + [True]
    assert store.query([{}], 100) == [good]


def test_expired_and_invalid_events_are_skipped_in_both_directions(
    client, store, backup, settings, member_key, peer
):
    expired = sign_event(member_key, 1, "expired", [["expiration", "1"]])
    invalid = sign_event(member_key, 1, "invalid", [["expiration", "later"]])
    valid = sign_event(member_key, 1, "valid")
    events = [expired, invalid, valid]
    url = "https://testserver/api/sync/events"
    data = encode(events)
    header = {"Authorization": authorization(peer, url, "POST", data)}
    response = client.post(url, content=data, headers=header)
    assert response.json() == [
        [False, "invalid: event has expired"],
        [False, "invalid: expiration must be a whole number"],
        [True, ""],
    ]
    sync = Sync(backup, settings, peer)
    for event in events:
        sync.save(event)
    assert (sync.received, sync.skipped) == (1, 2)
    for relay in (store, backup):
        assert not relay.has_event(expired["id"])
        assert not relay.has_event(invalid["id"])
        assert relay.has_event(valid["id"])


def test_expired_posts_and_reports_stay_out_of_sync(
    primary, backup, settings, store, member_key, peer
):
    tags = [["expiration", "1"]]
    post = sign_event(member_key, 1, "expired", tags)
    hidden = sign_event(member_key, 1, "hidden", tags)
    report = sign_event(member_key, REPORT_KIND, "", tags)
    for event in (post, hidden, report):
        store.add_event(event)
    store.set_hidden(hidden["id"], True)
    assert store.backup_snapshot(primary=True)["private"] == []
    sync = Sync(backup, settings, peer)
    sync.run(primary)
    assert (sync.received, sync.sent, sync.skipped) == (0, 0, 0)
    assert all(not backup.has_event(e["id"]) for e in (post, hidden, report))


def test_peer_upload_cannot_bypass_a_ban(client, store, peer, member_key):
    store.ban_member("meera")
    url = "https://testserver/api/sync/events"
    event = sign_event(member_key, 1, "backdated", created_at=1)
    data = encode([event])
    header = {"Authorization": authorization(peer, url, "POST", data)}
    response = client.post(url, content=data, headers=header)
    assert response.json() == [[False, "restricted: this key has been banned"]]
    assert not store.has_event(event["id"])


def test_bans_sync_with_members_and_keep_old_posts(
    primary, backup, settings, store, member_key, peer, new_key
):
    key = public_key(member_key)
    stranger = public_key(new_key())
    Sync(backup, settings, peer).run(primary)
    post = sign_event(member_key, 1, "before the ban")
    store.add_event(post)
    store.ban_member("meera")
    store.ban_key(stranger)
    Sync(backup, settings, peer).run(primary)
    assert backup.member(key) is None
    assert backup.banned() == store.banned()
    assert backup.has_event(post["id"])
    for banned in (key, stranger):
        with pytest.raises(ValueError, match="banned"):
            backup.add_member(banned, "another")

    store.unban_key(key)
    Sync(backup, settings, peer).run(primary)
    assert not backup.is_banned(key)
    assert backup.member(key) is None
    assert backup.is_banned(stranger)


def test_peer_limit_is_shared_and_independent_of_public_writes(client, store, peer, member_key):
    url = "https://testserver/api/sync/events"

    def upload(n):
        data = encode([None] * n)
        header = {"Authorization": authorization(peer, url, "POST", data)}
        return client.post(url, content=data, headers=header)

    assert upload(101).status_code == 400
    assert upload(100).status_code == 200
    assert upload(1).status_code == 429
    with closing(Store(store.path)) as other:
        assert not other.allow_import(1, 100)
    with client.websocket_connect("/") as ws:
        ws.send_json(["EVENT", sign_event(member_key, 1, "public")])
        assert ws.receive_json()[2] is True


def test_uploads_are_not_held_to_the_posting_limit(client, settings, peer, member_key):
    settings.max_events_per_minute = 2
    url = "https://testserver/api/sync/events"
    data = encode([sign_event(member_key, 1, f"saved {i}") for i in range(5)])
    header = {"Authorization": authorization(peer, url, "POST", data)}
    results = client.post(url, content=data, headers=header).json()
    assert [accepted for accepted, _ in results] == [True] * 5

    # They don't use up the key's own count either.
    with client.websocket_connect("/") as ws:
        for i, expected in enumerate([True, True, False]):
            ws.send_json(["EVENT", sign_event(member_key, 1, f"new {i}")])
            assert ws.receive_json()[2] is expected


def test_ties_small_req_limit_both_directions_and_repeat(
    primary, backup, settings, store, member_key, peer
):
    settings.max_limit = 2
    for i in range(7):
        store.add_event(sign_event(member_key, 1, str(i), created_at=10))
    backup.add_event(sign_event(member_key, 1, "only here", created_at=10))
    sync = Sync(backup, settings, peer)
    sync.run(primary)
    assert (sync.received, sync.sent, sync.skipped) == (7, 1, 0)
    assert set(store.negentropy_items({}, 100)) == set(backup.negentropy_items({}, 100))
    again = Sync(backup, settings, peer)
    again.run(primary)
    assert (again.received, again.sent, again.skipped) == (0, 0, 0)
    assert again.bytes < 200


def test_private_snapshot_hides_reports_unhides_and_removals(
    primary, backup, settings, store, member_key, peer
):
    post = sign_event(member_key, 1, "private")
    report = sign_event(member_key, REPORT_KIND, "", [["e", post["id"], "spam"]])
    store.add_event(post)
    store.add_event(report)
    store.reserve_handle("campus")
    store.set_hidden(post["id"], True)
    Sync(backup, settings, peer).run(primary)
    assert backup.members() == store.members()
    assert backup.reserved_handles() == ["campus"]
    assert backup.has_event(report["id"]) and backup.has_event(post["id"])
    assert backup.query([{}], 10) == []
    version = backup.visibility_version()
    store.remove_member("meera")
    store.set_hidden(post["id"], False)
    earlier = sign_event(member_key, 1, "old", created_at=1)
    store.add_event(earlier)
    Sync(backup, settings, peer).run(primary)
    assert not backup.members()
    assert backup.visibility_version() != version
    assert backup.query([{}], 10) == [post, earlier]
    store.set_hidden(post["id"], True)
    late = sign_event(member_key, 1, "backdated", created_at=2)
    backup.add_event(late)
    Sync(backup, settings, peer).run(primary)
    assert not store.has_event(late["id"])
    assert backup.is_hidden(post["id"])


@pytest.mark.parametrize("kind", [0, 31922, 31923])
def test_hide_and_restore_slot_after_first_sync(
    primary, backup, settings, store, new_key, peer, kind
):
    club = new_key()
    store.add_member(public_key(club), "quizclub", "club")
    key = "quiz:1" if kind else ""
    tags = [["d", key]] if kind else []
    address = f"{kind}:{public_key(club)}:{key}"
    original = sign_event(club, kind, "original", tags, created_at=1)
    store.add_event(original)
    Sync(backup, settings, peer).run(primary)
    assert backup.query([{}], 10) == [original]

    version = backup.visibility_version()
    assert store.set_hidden_address(address, True)
    Sync(backup, settings, peer).run(primary)
    assert backup.visibility_version() != version
    assert backup.query([{}], 10) == []
    assert backup.negentropy_items({}, 10) == []

    version = backup.visibility_version()
    edited = sign_event(club, kind, "edited", tags, created_at=2)
    store.add_event(edited)
    Sync(backup, settings, peer).run(primary)
    assert backup.has_event(edited["id"])
    assert backup.query([{}], 10) == []
    assert backup.visibility_version() == version

    assert store.set_hidden_address(address, False)
    Sync(backup, settings, peer).run(primary)
    assert backup.visibility_version() != version
    assert backup.query([{}], 10) == [edited]


def test_backup_report_upload_stays_private(primary, backup, settings, store, member_key, peer):
    post = sign_event(member_key, 1, "reported")
    report = sign_event(member_key, REPORT_KIND, "", [["e", post["id"], "spam"]])
    store.add_event(post)
    backup.add_event(report)
    sync = Sync(backup, settings, peer)
    sync.run(primary)
    assert (sync.received, sync.sent, sync.skipped) == (1, 1, 0)
    assert store.has_event(report["id"])
    for relay in (store, backup):
        assert relay.query([{}], 10) == [post]
        assert relay.negentropy_items({}, 10) == [(post["created_at"], bytes.fromhex(post["id"]))]
    again = Sync(backup, settings, peer)
    again.run(primary)
    assert (again.received, again.sent, again.skipped) == (0, 0, 0)
    assert again.bytes < 200


def test_bad_signature_does_not_stop_download(primary, backup, settings, store, member_key, peer):
    bad = sign_event(member_key, 1, "bad", created_at=100)
    bad["sig"] = "0" * 128
    good = sign_event(member_key, 1, "good", created_at=50)
    store.add_event(bad)
    store.add_event(good)
    sync = Sync(backup, settings, peer)
    sync.run(primary)
    assert sync.skipped == 1
    assert backup.query([{}], 10) == [good]


def test_restart_after_partial_download(
    primary, backup, settings, store, member_key, peer, monkeypatch
):
    for i in range(3):
        store.add_event(sign_event(member_key, 1, str(i)))
    sync = Sync(backup, settings, peer)
    save = sync.save

    def interrupt(event):
        save(event)
        raise ConnectionError

    monkeypatch.setattr(sync, "save", interrupt)
    with pytest.raises(ConnectionError):
        sync.run(primary)
    retry = Sync(backup, settings, peer)
    retry.run(primary)
    assert retry.received == 2
    assert len(backup.query([{}], 10)) == 3


def test_replacements_converge_and_kind_five_is_transferred(
    primary, backup, settings, store, member_key, peer
):
    edits = [sign_event(member_key, 0, str(i), created_at=10) for i in range(2)]
    winner, loser = sorted(edits, key=lambda e: e["id"])
    store.add_event(loser)
    backup.add_event(winner)
    request = sign_event(member_key, 5, "", [["e", "f" * 64]])
    store.add_event(request)
    Sync(backup, settings, peer).run(primary)
    assert store.query([{}], 10) == backup.query([{}], 10) == [request, winner]


@pytest.mark.skipif(not hasattr(Store, "is_deleted"), reason="Requires the deletion records in #5")
def test_deleted_post_does_not_come_back(primary, backup, settings, store, member_key, peer):
    post = sign_event(member_key, 1, "gone")
    backup.add_event(post)
    store.add_event(sign_event(member_key, 5, "", [["e", post["id"]]]))
    for _ in range(2):
        Sync(backup, settings, peer).run(primary)
        assert not store.has_event(post["id"])
        assert not backup.has_event(post["id"])


def test_large_upload_retries_after_peer_limit(primary, backup, settings, store, member_key, peer):
    for i in range(101):
        backup.add_event(sign_event(member_key, 1, str(i)))
    sync = Sync(backup, settings, peer)
    sync.run(primary)
    assert (sync.sent, sync.skipped) == (101, 0)
    assert set(store.negentropy_items({}, 200)) == set(backup.negentropy_items({}, 200))


def test_snapshot_rollback_and_reset_primary(store, backup, member_key):
    snapshot = store.backup_snapshot(primary=True)
    backup.apply_directory(snapshot)
    with pytest.raises(sqlite3.IntegrityError):
        backup.apply_directory(dict(snapshot, members=snapshot["members"] * 2))
    with closing(Store(":memory:")) as reset:
        with pytest.raises(ValueError, match="primary database changed"):
            backup.apply_directory(reset.backup_snapshot(primary=True))
    assert backup.members() == store.members()


def test_rejects_cleartext_remote(backup, peer):
    with pytest.raises(ValueError, match="wss"):
        Sync(backup, Settings(), peer).run("ws://relay.example")


def test_backup_cannot_restore_dependents_after_primary_cleanup(
    primary, backup, settings, store, member_key, peer
):
    from chaupal.polls import POLL, VOTE

    poll = sign_event(member_key, POLL, "Lunch?", [["expiration", "1"]])
    target = ["e", poll["id"]]
    dependents = [
        sign_event(member_key, 7, "+", [target]),
        sign_event(member_key, VOTE, "", [target, ["response", "a"]]),
        sign_event(member_key, REPORT_KIND, "", [target]),
    ]
    for relay in (store, backup):
        for event in [poll, *dependents]:
            assert relay.add_event(event)
    import asyncio

    from chaupal.app import _run_housekeeping_cycle

    asyncio.run(_run_housekeeping_cycle(store, Settings(housekeeping_interval=0)))
    assert all(backup.has_event(e["id"]) for e in dependents)
    sync = Sync(backup, settings, peer)
    sync.run(primary)
    assert sync.skipped == 3
    for event in dependents:
        assert not store.has_event(event["id"])
        assert not store.add_event(event)
    assert not store.add_event(sign_event(member_key, 7, "-", [target]))
    assert store.add_event(sign_event(member_key, 1, "reply", [target]))
