import base64
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier

import pytest
from starlette.websockets import WebSocketDisconnect

from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.registrations import registration
from chaupal.store import Store

PATH = "/api/registrations"


@pytest.fixture
def workshop(store, new_key):
    club = new_key()
    author = public_key(club)
    store.add_member(author, "makers", "club")
    users = [new_key() for _ in range(3)]
    for secret, name in zip(users, ["tara", "mira", "lina"], strict=True):
        store.add_member(public_key(secret), name)
    store.add_event(event(club, "1", 0))
    return club, users, f"31923:{author}:lab"


def event(club, limit, offset):
    tags = [["d", "lab"], ["title", "Lab"], ["start", "2000000000"]]
    if limit:
        tags.append(["capacity", limit])
    return sign_event(club, 31923, "", tags, int(time.time()) - 10 + offset)


def signed(secret, address, action="status", revision=0, origin="http://testserver", **extra):
    body = json.dumps(dict(workshop=address, action=action, revision=revision, **extra)).encode()
    auth = sign_event(
        secret,
        27235,
        "",
        [
            ["u", origin + PATH],
            ["method", "POST"],
            ["payload", hashlib.sha256(body).hexdigest()],
        ],
    )
    token = base64.b64encode(json.dumps(auth).encode()).decode()
    return dict(content=body, headers={"Authorization": "Nostr " + token})


def test_legacy_workshop_queue_survives_feedback_setup(settings, new_key):
    from chaupal.app import create_app

    with closing(Store(settings.db_path)) as store:
        club, first, second = [new_key() for _ in range(3)]
        author = public_key(club)
        address = f"31923:{author}:lab"
        store.add_member(author, "makers", "club")
        store.add_event(event(club, "1", 0))
        for key, name in [(first, "tara"), (second, "mira")]:
            store.add_member(public_key(key), name)
            registration(store, public_key(key), address, "join", 0)
        store.db.execute("DROP INDEX registrations_member")
        store.db.execute("ALTER TABLE workshop_registrations DROP COLUMN seen")
        store.db.execute("DROP TABLE registrations")
        store.db.execute("ALTER TABLE workshop_registrations RENAME TO registrations")
        store.db.execute("PRAGMA user_version = 4")

    migrate(settings.db_path)

    with closing(create_app(settings).state.store) as store:
        assert registration(store, public_key(first), address)["seated"]
        assert registration(store, public_key(second), address)["position"] == 1
        store.db.execute("SELECT pubkey, commitment, event FROM registrations")

    with closing(Store(settings.db_path)) as store:
        assert registration(store, public_key(second), address)["revision"] == 1
        store.db.execute("SELECT pubkey, commitment, event FROM registrations")


def test_last_seat_across_connections(workshop, settings):
    _, users, address = workshop
    start = Barrier(2, timeout=10)

    def join(member):
        with closing(Store(settings.db_path)) as connection:
            start.wait()
            return registration(connection, member, address, "join", 0)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(join, [public_key(key) for key in users[:2]]))
    assert sorted((r["seated"], r["position"]) for r in results) == [(False, 1), (True, 0)]


def test_lost_reply_restart_and_replay(client, workshop, settings):
    club, users, address = workshop

    def post(key):
        return client.post(PATH, **signed(key, address, "join")).json()

    winner, second = users[:2]
    post(winner)  # The member never receives this reply.
    assert post(second)["position"] == 1
    assert post(winner)["revision"] == 1
    assert post(users[2])["position"] == 2
    counts = client.post(PATH, **signed(club, address)).json()
    assert (counts["taken"], counts["waiting"]) == (1, 2)
    reopened = Store(settings.db_path)
    try:
        assert registration(reopened, public_key(second), address)["position"] == 1
        assert registration(reopened, public_key(winner), address)["seated"]
    finally:
        reopened.close()
    old = signed(second, address, "join")
    client.post(PATH, **signed(second, address, "leave", 1))
    assert client.post(PATH, **old).status_code == 409
    assert client.post(PATH, **signed(second, address, "join", 2)).json()["position"] == 2
    client.post(PATH, **signed(winner, address, "leave", 1))
    assert client.post(PATH, **signed(users[2], address)).json()["seated"]
    old["content"] += b" "
    assert client.post(PATH, **old).status_code == 401


@pytest.mark.parametrize("operation", ["remove_member", "ban_member", "ban_key"])
def test_moderation_and_private_socket(client, workshop, store, operation):
    _, users, address = workshop
    for user in users:
        client.post(PATH, **signed(user, address, "join"))
    ticket = client.post(PATH, **signed(users[1], address, "ticket")).json()["ticket"]
    with client.websocket_connect(PATH + "/live") as ws:
        ws.send_text(ticket)
        initial = ws.receive_json()
        assert initial["position"] == 1 and "waiting" not in initial
        getattr(store, operation)(public_key(users[0]) if operation == "ban_key" else "tara")
        assert ws.receive_json()["seated"]
    with client.websocket_connect(PATH + "/live") as ws:
        ws.send_text(ticket)
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_external_replacement(client, store, new_key):
    club = new_key()
    store.add_member(public_key(club), "makers", "club")
    store.add_event(event(club, "30", 0))
    with client.websocket_connect("/") as ws:
        for offset, limit in enumerate(["25", None, "30"], 1):
            edit = event(club, limit, offset)
            ws.send_json(["EVENT", edit])
            _, _, accepted, message = ws.receive_json()
            assert accepted == (limit == "30")
            if not accepted:
                assert "fixed" in message
