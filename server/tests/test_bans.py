"""Banning a key: it can't join or post, its old posts stay, and unbanning lets it back in."""

import base64
import json
import os
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

from chaupal.app import create_app
from chaupal.events import public_key, sign_event

JOIN_URL = "http://testserver/api/join"


@pytest.fixture
def run_members(settings):
    def run(*args):
        return subprocess.run(
            [sys.executable, "-m", "chaupal.members", *args],
            env={**os.environ, "CHAUPAL_DB": settings.db_path},
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )

    return run


def send(ws, *message):
    ws.send_text(json.dumps(list(message)))


def receive(ws):
    return json.loads(ws.receive_text())


def nip98(secret, url, method, *, exact=False):
    event = sign_event(secret, 27235, "", [["u", url], ["method", method]])
    return "Nostr " + base64.b64encode(json.dumps(event).encode()).decode()


def join(client, secret, handle):
    return client.post(
        "/api/join",
        headers={"Authorization": nip98(secret, JOIN_URL, "POST")},
        content=json.dumps({"handle": handle}),
    )


def test_banning_a_member_removes_them_and_refuses_their_posts(client, store, member_key):
    store.ban_member("meera")
    assert store.member(public_key(member_key)) is None
    assert store.is_banned(public_key(member_key))

    event = sign_event(member_key, 1, "hello again")
    with client.websocket_connect("/") as ws:
        send(ws, "EVENT", event)
        assert receive(ws) == ["OK", event["id"], False, "restricted: this key has been banned"]


def test_banned_key_cannot_join_again(client, store, member_key, new_key):
    store.ban_member("meera")
    response = join(client, member_key, "meera2")
    assert response.status_code == 409
    assert response.json() == {"error": "this key has been banned"}


def test_unbanning_lets_the_key_join_again(client, store, member_key):
    store.ban_member("meera")
    store.unban_handle("meera")
    assert not store.is_banned(public_key(member_key))
    assert join(client, member_key, "meera").status_code == 201


def test_old_posts_stay_after_a_ban(store, member_key):
    key = public_key(member_key)
    store.add_event(sign_event(member_key, 1, "posted before the ban"))
    store.ban_member("meera")
    assert [e["content"] for e in store.query([{"authors": [key], "kinds": [1]}], 10)] == [
        "posted before the ban"
    ]


def test_banning_or_unbanning_an_unknown_handle_fails(store):
    for action in (store.ban_member, store.unban_handle):
        try:
            action("nobody")
        except ValueError:
            continue
        raise AssertionError(f"{action.__name__} should refuse an unknown handle")


def test_members_cli_bans_and_unbans(store, run_members, member_key):
    result = run_members("ban", "meera")
    assert result.returncode == 0, result.stderr
    assert store.is_banned(public_key(member_key))

    listing = run_members("list").stdout
    assert "Banned (handle, pubkey):" in listing
    assert public_key(member_key) in listing

    assert run_members("unban", "meera").returncode == 0
    assert not store.is_banned(public_key(member_key))
    assert run_members("unban", "meera").returncode == 1


def test_admins_can_ban_and_unban_a_key(settings, new_key):
    admin_key = new_key()
    settings.admins = frozenset({public_key(admin_key)})
    app = create_app(settings)
    target = public_key(new_key())
    app.state.store.add_member(target, "sam")
    with TestClient(app) as client:
        ban_url = f"http://testserver/api/admin/bans/{target}"
        response = client.post(
            f"/api/admin/bans/{target}",
            headers={"Authorization": nip98(admin_key, ban_url, "POST")},
        )
        assert response.status_code == 200
        assert app.state.store.is_banned(target)
        assert app.state.store.member(target) is None

        listing = client.get(
            "/api/admin/bans",
            headers={"Authorization": nip98(admin_key, "http://testserver/api/admin/bans", "GET")},
        ).json()
        assert listing == [{"pubkey": target, "handle": "sam", "role": "student"}]

        response = client.delete(
            f"/api/admin/bans/{target}",
            headers={"Authorization": nip98(admin_key, ban_url, "DELETE")},
        )
        assert response.status_code == 200
        assert not app.state.store.is_banned(target)
    app.state.store.close()


def test_admin_bans_refuse_non_admins_and_bad_keys(settings, new_key):
    admin_key = new_key()
    settings.admins = frozenset({public_key(admin_key)})
    app = create_app(settings)
    with TestClient(app) as client:
        url = "http://testserver/api/admin/bans/" + "a" * 64
        stranger = client.post(
            "/api/admin/bans/" + "a" * 64,
            headers={"Authorization": nip98(new_key(), url, "POST")},
        )
        assert stranger.status_code == 403
        bad = client.post(
            "/api/admin/bans/not-a-key",
            headers={
                "Authorization": nip98(
                    admin_key, "http://testserver/api/admin/bans/not-a-key", "POST"
                )
            },
        )
        assert bad.status_code == 400
    app.state.store.close()


def test_unbanning_a_club_says_its_role_has_to_be_added_again(store, run_members, new_key):
    club = public_key(new_key())
    store.add_member(club, "quizclub", "club")
    assert run_members("ban", "quizclub").returncode == 0
    result = run_members("unban", "quizclub")
    assert result.returncode == 0
    assert "join again as a student" in result.stdout
    assert "--role club" in result.stdout
    assert store.member(club) is None


@pytest.mark.parametrize("command", ["ban", "remove"])
def test_an_official_handle_stays_reserved_after_a_ban_or_removal(
    client, store, run_members, new_key, command
):
    store.add_member(public_key(new_key()), "quizclub", "club")
    result = run_members(command, "quizclub")
    assert result.returncode == 0, result.stderr
    assert "quizclub is now reserved" in result.stdout
    assert store.reserved_handles() == ["quizclub"]

    for handle in ("quizclub", "quizc1ub"):
        refused = join(client, new_key(), handle)
        assert refused.status_code == 409
        assert "reserved" in refused.json()["error"]
    assert client.get("/.well-known/nostr.json?name=quizclub").json() == {"names": {}}

    # An admin can give the handle to the club's new key.
    key = public_key(new_key())
    added = run_members("add", "quizclub", "--role", "club", "--pubkey", key)
    assert added.returncode == 0, added.stderr
    assert client.get("/.well-known/nostr.json?name=quizclub").json() == {
        "names": {"quizclub": key}
    }


@pytest.mark.parametrize("command", ["ban", "remove"])
def test_a_student_handle_is_free_after_a_ban_or_removal(
    client, store, run_members, member_key, new_key, command
):
    result = run_members(command, "meera")
    assert result.returncode == 0, result.stderr
    assert "reserved" not in result.stdout
    assert store.reserved_handles() == []
    assert join(client, new_key(), "meera").status_code == 201


def test_banning_a_key_reserves_an_official_handle(store, new_key):
    # The admin page bans by key.
    bhawan, student, stranger = (public_key(new_key()) for _ in range(3))
    store.add_member(bhawan, "cautley", "bhawan")
    store.add_member(student, "sam")
    for key in (bhawan, student, stranger):
        store.ban_key(key)
    assert store.reserved_handles() == ["cautley"]
