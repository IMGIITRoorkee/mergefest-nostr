"""Sign-in with the institute's account, end to end against the fake provider in-process."""

import base64
import json
import os
import sqlite3
import subprocess
import sys
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient

from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.fake_provider import CLIENT_ID, CLIENT_SECRET, create_provider
from chaupal.migrations import migrate
from chaupal.signin import account_id

SECRET = "s" * 64
JOIN_URL = "http://testserver/api/join"
PROVIDER = "http://provider.test"
# The address the server asks the provider to send people back to.
CALLBACK = "http://testserver/api/auth/callback"


def auth_header(secret, url=JOIN_URL, method="POST"):
    event = sign_event(secret, 27235, "", [["u", url], ["method", method]])
    return "Nostr " + base64.b64encode(json.dumps(event).encode()).decode()


@pytest.fixture
def provider_app():
    return create_provider(registered_redirect=CALLBACK)


@pytest.fixture
def signin_settings(tmp_path):
    migrate(str(tmp_path / "signin.db"))
    return Settings(
        db_path=str(tmp_path / "signin.db"),
        open_join=False,
        oauth_authorize_url=f"{PROVIDER}/authorize",
        oauth_token_url=f"{PROVIDER}/token",
        oauth_userinfo_url=f"{PROVIDER}/userinfo",
        oauth_client_id=CLIENT_ID,
        oauth_client_secret=CLIENT_SECRET,
        oauth_redirect_uri=CALLBACK,
        secret=SECRET,
    )


@pytest.fixture
def world(signin_settings, provider_app):
    """The server and the provider, sharing one provider so codes and tokens line up."""
    app = create_app(signin_settings, oauth_transport=httpx.ASGITransport(app=provider_app))
    with TestClient(app) as client, TestClient(provider_app) as provider:
        yield client, provider, app
    app.state.store.close()


def sign_in(client, provider, account="fake-0001"):
    """Click through the sign-in in the browser. Leaves the sign-in cookie in `client`."""
    start = client.get("/api/auth/login", follow_redirects=False)
    assert start.status_code == 303
    authorize = parse_qs(urlsplit(start.headers["location"]).query)
    login = provider.get(
        "/login-as",
        params={
            "client_id": CLIENT_ID,
            "redirect_uri": CALLBACK,
            "state": authorize["state"][0],
            "code_challenge": authorize["code_challenge"][0],
            "account": account,
        },
        follow_redirects=False,
    )
    back = client.get(login.headers["location"], follow_redirects=False)
    return back


def join(client, secret, handle):
    return client.post(
        "/api/join",
        headers={"Authorization": auth_header(secret), "Content-Type": "application/json"},
        content=json.dumps({"handle": handle}),
    )


def test_status_says_sign_in_is_required(world):
    client, _, _ = world
    assert client.get("/api/auth/status").json() == {"sign_in_required": True, "signed_in": False}


def test_full_sign_in_then_join_links_the_account(world, new_key):
    client, provider, app = world
    back = sign_in(client, provider)
    assert back.status_code == 303
    assert back.headers["location"] == "/"
    assert "chaupal_signin=" in back.headers["set-cookie"]
    assert "HttpOnly" in back.headers["set-cookie"]

    key = new_key()
    response = join(client, key, "meera")
    assert response.status_code == 201
    assert response.json()["handle"] == "meera"
    assert response.json()["role"] == "student"
    assert client.cookies.get("chaupal_signin") is None  # the join used it up


def test_joining_without_signing_in_is_refused(world, new_key):
    client, _, _ = world
    response = join(client, new_key(), "meera")
    assert response.status_code == 401
    assert response.json() == {"error": "sign in with your institute account first"}


def test_the_sign_in_cannot_be_used_twice(world, new_key):
    client, provider, _ = world
    sign_in(client, provider)
    assert join(client, new_key(), "meera").status_code == 201
    # The cookie was used up by that join, so a second join with it is refused.
    response = join(client, new_key(), "second")
    assert response.status_code == 401


def test_one_account_links_to_one_key(world, new_key):
    client, provider, _ = world
    first = new_key()
    sign_in(client, provider)
    assert join(client, first, "meera").status_code == 201

    sign_in(client, provider)  # the same institute account again
    response = join(client, new_key(), "other")
    assert response.status_code == 409
    assert response.json() == {"error": "this institute account already has a key"}


def test_one_key_links_to_one_account(world, new_key):
    client, provider, _ = world
    key = new_key()
    sign_in(client, provider, "fake-0001")
    assert join(client, key, "meera").status_code == 201

    sign_in(client, provider, "fake-0002")
    response = join(client, key, "other")
    assert response.status_code == 409
    assert response.json() == {"error": "this key is already linked to another institute account"}


def test_a_refused_join_keeps_the_sign_in_for_another_try(world, new_key):
    client, provider, app = world
    sign_in(client, provider)
    # A handle that's taken makes the join fail; the sign-in must survive it.
    app.state.store.add_member(public_key(new_key()), "taken")
    assert join(client, new_key(), "taken").status_code == 409
    assert join(client, new_key(), "free").status_code == 201


def test_a_state_that_was_never_issued_is_refused(world):
    client, _, _ = world
    response = client.get(
        "/api/auth/callback", params={"code": "x", "state": "never-issued"}, follow_redirects=False
    )
    assert response.status_code == 400
    assert "expired" in response.text


def test_a_sign_in_can_only_finish_once(world):
    client, provider, _ = world
    start = client.get("/api/auth/login", follow_redirects=False)
    authorize = parse_qs(urlsplit(start.headers["location"]).query)
    login = provider.get(
        "/login-as",
        params={
            "client_id": CLIENT_ID,
            "redirect_uri": CALLBACK,
            "state": authorize["state"][0],
            "code_challenge": authorize["code_challenge"][0],
            "account": "fake-0001",
        },
        follow_redirects=False,
    )
    callback = login.headers["location"]
    assert client.get(callback, follow_redirects=False).status_code == 303
    assert client.get(callback, follow_redirects=False).status_code == 400


def test_an_expired_sign_in_is_refused(world, new_key):
    client, provider, app = world
    sign_in(client, provider)
    with sqlite3.connect(app.state.settings.db_path) as db:
        db.execute("UPDATE sign_ins SET created_at = 0")
    assert join(client, new_key(), "meera").status_code == 401


def test_a_wrong_pkce_verifier_is_refused_by_the_provider(provider_app):
    provider = TestClient(provider_app)
    response = provider.post(
        "/token",
        data={
            "grant_type": "authorization_code",
            "code": "nope",
            "redirect_uri": CALLBACK,
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
            "code_verifier": "wrong",
        },
    )
    assert response.status_code == 400


def test_nothing_identifying_is_stored_or_published(world, new_key):
    client, provider, app = world
    sign_in(client, provider, "fake-0001")
    assert join(client, new_key(), "meera").status_code == 201

    assert "fake-0001" not in client.get("/.well-known/nostr.json").text
    assert "fake-0001" not in client.get("/api/members").text
    with sqlite3.connect(app.state.settings.db_path) as db:
        dump = "\n".join(db.iterdump())
    assert "fake-0001" not in dump
    assert account_id(SECRET, "fake-0001") in dump


def test_sign_in_needs_the_secret_when_it_is_configured(signin_settings):
    signin_settings.secret = ""
    with pytest.raises(SystemExit, match="CHAUPAL_SECRET"):
        create_app(signin_settings)
    signin_settings.secret = "short"
    with pytest.raises(SystemExit, match="CHAUPAL_SECRET"):
        create_app(signin_settings)


def test_without_sign_in_configured_the_secret_is_not_needed(tmp_path):
    migrate(str(tmp_path / "plain.db"))
    app = create_app(Settings(db_path=str(tmp_path / "plain.db"), open_join=False))
    with TestClient(app) as client:
        assert client.get("/api/auth/status").json() == {
            "sign_in_required": False,
            "signed_in": False,
        }
        assert join(client, "1" * 64, "meera").status_code == 403
    app.state.store.close()


def test_open_joining_still_works_without_sign_in(tmp_path, new_key):
    migrate(str(tmp_path / "open.db"))
    app = create_app(Settings(db_path=str(tmp_path / "open.db")))
    with TestClient(app) as client:
        assert join(client, new_key(), "meera").status_code == 201
    app.state.store.close()


def callback_url_for(client, provider, account="fake-0001"):
    """Start a sign-in in this browser, pick an account, and return the callback address."""
    start = client.get("/api/auth/login", follow_redirects=False)
    authorize = parse_qs(urlsplit(start.headers["location"]).query)
    login = provider.get(
        "/login-as",
        params={
            "client_id": CLIENT_ID,
            "redirect_uri": CALLBACK,
            "state": authorize["state"][0],
            "code_challenge": authorize["code_challenge"][0],
            "account": account,
        },
        follow_redirects=False,
    )
    return login.headers["location"]


def test_a_callback_opened_in_another_browser_is_refused(world, new_key):
    client, provider, app = world
    callback = callback_url_for(client, provider)
    # Someone else's browser has no login cookie, so it can't finish this sign-in.
    stranger = TestClient(app)
    response = stranger.get(callback, follow_redirects=False)
    assert response.status_code == 400
    assert "same browser" in response.text
    assert "chaupal_signin" not in response.headers.get("set-cookie", "")
    stranger.close()


def test_the_refused_callback_does_not_stop_the_real_sign_in(world, new_key):
    client, provider, app = world
    callback = callback_url_for(client, provider)
    TestClient(app).get(callback, follow_redirects=False)  # the wrong browser tries first
    # The browser that started the sign-in can still finish it.
    assert client.get(callback, follow_redirects=False).status_code == 303
    assert join(client, new_key(), "meera").status_code == 201


def test_a_callback_without_the_login_cookie_is_refused(world):
    client, provider, app = world
    callback = callback_url_for(client, provider)
    client.cookies.clear()
    assert client.get(callback, follow_redirects=False).status_code == 400


def test_status_says_when_this_browser_is_signed_in(world, new_key):
    client, provider, _ = world
    assert client.get("/api/auth/status").json()["signed_in"] is False
    sign_in(client, provider)
    assert client.get("/api/auth/status").json()["signed_in"] is True
    assert join(client, new_key(), "meera").status_code == 201
    assert client.get("/api/auth/status").json()["signed_in"] is False


def test_a_member_who_joined_before_sign_in_links_their_key_without_a_second_member(world, new_key):
    client, provider, app = world
    key = new_key()
    # Joined back when anyone could join: a member with no linked institute account.
    app.state.store.add_member(public_key(key), "meera")
    members_before = [m["pubkey"] for m in app.state.store.members()]

    sign_in(client, provider, "fake-0001")
    response = join(client, key, "meera")
    assert response.status_code == 201
    assert [m["pubkey"] for m in app.state.store.members()] == members_before
    assert app.state.store.member(public_key(key))["handle"] == "meera"


def test_a_linked_member_cannot_join_again_with_a_second_key(world, new_key):
    client, provider, app = world
    key = new_key()
    app.state.store.add_member(public_key(key), "meera")
    sign_in(client, provider, "fake-0001")
    assert join(client, key, "meera").status_code == 201

    # The same institute login with a brand-new key is refused: the account already has a key.
    sign_in(client, provider, "fake-0001")
    response = join(client, new_key(), "second")
    assert response.status_code == 409
    assert response.json() == {"error": "this institute account already has a key"}
    assert len(app.state.store.members()) == 1


def test_a_member_with_no_link_still_cannot_join_with_a_new_key_under_another_login(world, new_key):
    client, provider, app = world
    key = new_key()
    app.state.store.add_member(public_key(key), "meera")
    sign_in(client, provider, "fake-0002")
    # Linking a different login to this key is allowed once; a second key for it is not.
    assert join(client, key, "meera").status_code == 201
    sign_in(client, provider, "fake-0002")
    assert join(client, new_key(), "second").status_code == 409


@pytest.mark.parametrize("role", ["club", "bhawan", "department"])
def test_a_sign_in_is_never_linked_to_the_key_of_a_club_bhawan_or_department(world, new_key, role):
    client, provider, app = world
    store = app.state.store
    shared, own = new_key(), new_key()
    store.add_member(public_key(shared), "quizclub", role)

    # The secretary goes through the sign-in while the app is using the club's key.
    sign_in(client, provider)
    refused = join(client, shared, "quizclub")
    assert refused.status_code == 409
    assert refused.json() == {"error": f"sign in from your own account, not the {role}'s"}
    assert store.db.execute("SELECT COUNT(*) FROM linked_accounts").fetchone()[0] == 0
    assert store.member(public_key(shared))["role"] == role

    # The sign-in wasn't used up, so they can join with their own key straight away.
    assert client.get("/api/auth/status").json()["signed_in"] is True
    assert join(client, own, "meera").status_code == 201
    linked = store.db.execute("SELECT pubkey FROM linked_accounts").fetchall()
    assert [row["pubkey"] for row in linked] == [public_key(own)]


def test_a_banned_key_cannot_join_with_a_sign_in(world, new_key):
    client, provider, app = world
    key = new_key()
    app.state.store.add_member(public_key(key), "meera")
    app.state.store.ban_member("meera")

    sign_in(client, provider, "fake-0001")
    response = join(client, key, "meera")
    assert response.status_code == 409
    assert response.json() == {"error": "this key has been banned"}
    assert app.state.store.member(public_key(key)) is None


def test_a_banned_member_cannot_come_back_with_a_new_key_through_the_same_login(world, new_key):
    client, provider, app = world
    key = new_key()
    sign_in(client, provider, "fake-0001")
    assert join(client, key, "meera").status_code == 201
    app.state.store.ban_member("meera")

    # Same institute login, brand-new key: the login is still linked to the banned key.
    sign_in(client, provider, "fake-0001")
    response = join(client, new_key(), "meera2")
    assert response.status_code == 409
    assert response.json() == {"error": "this institute account already has a key"}


def test_unlink_lets_someone_who_lost_their_key_join_again(world, new_key):
    client, provider, app = world
    sign_in(client, provider)
    assert join(client, new_key(), "meera").status_code == 201

    # Browser data cleared: a new key, and the account is still tied to the old one.
    new = new_key()
    sign_in(client, provider)
    assert join(client, new, "meera2").status_code == 409

    app.state.store.unlink_handle("meera")
    sign_in(client, provider)
    assert join(client, new, "meera2").status_code == 201


def test_unlink_is_refused_for_a_banned_key(world, new_key):
    client, provider, app = world
    sign_in(client, provider)
    assert join(client, new_key(), "meera").status_code == 201
    app.state.store.ban_member("meera")

    with pytest.raises(ValueError, match="banned"):
        app.state.store.unlink_handle("meera")
    # Still linked, so the banned person can't come back with a new key either.
    sign_in(client, provider)
    response = join(client, new_key(), "meera2")
    assert response.status_code == 409
    assert response.json() == {"error": "this institute account already has a key"}


def test_after_an_unban_the_old_key_can_be_unlinked_by_its_public_key(world, new_key):
    client, provider, app = world
    old = new_key()
    sign_in(client, provider)
    assert join(client, old, "meera").status_code == 201
    app.state.store.ban_member("meera")
    app.state.store.unban_handle("meera")  # the member row is gone, so use the key

    app.state.store.unlink_key(public_key(old))
    sign_in(client, provider)
    assert join(client, new_key(), "meera").status_code == 201


def test_unlink_needs_a_member_with_a_linked_account(world, new_key):
    _, _, app = world
    with pytest.raises(ValueError, match="no member"):
        app.state.store.unlink_handle("nobody")
    app.state.store.add_member(public_key(new_key()), "notlinked")
    with pytest.raises(ValueError, match="no institute account"):
        app.state.store.unlink_handle("notlinked")


def test_members_unlink_command(world, new_key):
    client, provider, app = world
    sign_in(client, provider)
    assert join(client, new_key(), "meera").status_code == 201

    env = {**os.environ, "CHAUPAL_DB": app.state.settings.db_path}
    run = lambda *args: subprocess.run(  # noqa: E731
        [sys.executable, "-m", "chaupal.members", *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
    )
    result = run("unlink", "meera")
    assert result.returncode == 0, result.stderr
    assert "join again with a new key" in result.stdout
    # A second unlink has nothing to free.
    assert run("unlink", "meera").returncode == 1
