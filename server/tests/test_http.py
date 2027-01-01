import base64
import json
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event

import pytest

from chaupal.events import public_key, sign_event

JOIN_URL = "http://testserver/api/join"


def auth_header(secret, url=JOIN_URL, method="POST", created_at=None):
    """The header a Nostr app sends to prove it holds `secret` (NIP-98)."""
    event = sign_event(secret, 27235, "", [["u", url], ["method", method]], created_at)
    return "Nostr " + base64.b64encode(json.dumps(event).encode()).decode()


def test_relay_info(client):
    response = client.get("/", headers={"Accept": "application/nostr+json"})
    assert response.status_code == 200
    info = response.json()
    assert info["name"] == "Chaupal"
    assert {1, 40, 77, 88} <= set(info["supported_nips"])
    assert info["limitation"]["restricted_writes"] is True


def test_relay_info_lets_other_sites_read_the_date(client):
    # The web app is on another origin and reads Date to check the computer's clock.
    response = client.get(
        "/", headers={"Accept": "application/nostr+json", "Origin": "http://localhost:5173"}
    )
    assert response.headers["access-control-allow-origin"] == "*"
    assert response.headers["access-control-expose-headers"] == "Date"


def test_home_page_without_the_nostr_header(client):
    assert "Nostr relay" in client.get("/").text


def test_nostr_json(client, store):
    store.add_member("a" * 64, "quizclub", "club")
    store.add_member("b" * 64, "meera")
    assert client.get("/.well-known/nostr.json", params={"name": "quizclub"}).json() == {
        "names": {"quizclub": "a" * 64}
    }
    assert client.get("/.well-known/nostr.json", params={"name": "nobody"}).json() == {"names": {}}
    assert client.get("/.well-known/nostr.json").json() == {
        "names": {"quizclub": "a" * 64, "meera": "b" * 64}
    }


def test_nostr_json_with_public_url(client, store, settings):
    settings.public_url = "wss://relay.example.org/nostr"
    store.add_member("a" * 64, "quizclub", "club")
    store.add_member("b" * 64, "meera")
    assert client.get("/.well-known/nostr.json").json() == {
        "names": {"quizclub": "a" * 64, "meera": "b" * 64},
        "relays": {
            "a" * 64: ["wss://relay.example.org/nostr"],
            "b" * 64: ["wss://relay.example.org/nostr"],
        },
    }
    assert client.get("/.well-known/nostr.json", params={"name": "quizclub"}).json() == {
        "names": {"quizclub": "a" * 64},
        "relays": {"a" * 64: ["wss://relay.example.org/nostr"]},
    }
    assert client.get("/.well-known/nostr.json", params={"name": "nobody"}).json() == {
        "names": {},
        "relays": {},
    }


def test_join(client, store, new_key):
    secret = new_key()
    response = client.post(
        "/api/join", json={"handle": "Dev"}, headers={"Authorization": auth_header(secret)}
    )
    assert response.status_code == 201
    assert response.json()["handle"] == "dev"
    assert store.member(public_key(secret))["role"] == "student"


def test_join_needs_a_signed_header(client, new_key):
    response = client.post("/api/join", json={"handle": "dev"})
    assert response.status_code == 401

    old = auth_header(new_key(), created_at=int(time.time()) - 600)
    response = client.post("/api/join", json={"handle": "dev"}, headers={"Authorization": old})
    assert response.json() == {"error": "the signed event is too old"}

    wrong_url = auth_header(new_key(), url="http://testserver/api/other")
    response = client.post(
        "/api/join", json={"handle": "dev"}, headers={"Authorization": wrong_url}
    )
    assert response.json() == {"error": "the signed event is for a different URL"}


def test_join_refuses_taken_or_bad_handles(client, new_key):
    first = client.post(
        "/api/join", json={"handle": "dev"}, headers={"Authorization": auth_header(new_key())}
    )
    assert first.status_code == 201

    for handle, error in [
        ("dev", "that handle is taken"),
        ("d", "handle must be 3 to 30 characters: a-z, 0-9, '.', '_' or '-'"),
        ("dev 2", "handle must be 3 to 30 characters: a-z, 0-9, '.', '_' or '-'"),
    ]:
        response = client.post(
            "/api/join", json={"handle": handle}, headers={"Authorization": auth_header(new_key())}
        )
        assert response.status_code == 409
        assert response.json() == {"error": error}


def test_join_can_be_turned_off(client, settings, new_key):
    settings.open_join = False
    response = client.post(
        "/api/join", json={"handle": "dev"}, headers={"Authorization": auth_header(new_key())}
    )
    assert response.status_code == 403


@pytest.mark.parametrize(
    ("handle", "status"),
    [
        ("physics-dept", 409),
        (" Phys1cs.Dept ", 409),
        ("quiz-club", 409),
        ("quiz.club", 409),
        ("qu1zclub", 409),
        ("quizciub", 409),
        ("qulzclub", 409),
        ("physlcs-dept", 409),
        ("rn4ths-dept", 409),
        ("n33m.bhawan", 409),
        ("labs", 409),
        ("lab6", 201),
        ("lab9", 201),
        ("quizclub2", 201),
        ("me.era", 201),
    ],
)
def test_join_protects_reservations_and_official_members(client, store, new_key, handle, status):
    store.reserve_handle("physics-dept")
    store.reserve_handle("lab5")
    store.add_member(public_key(new_key()), "quizclub", "club")
    store.add_member(public_key(new_key()), "maths-dept", "department")
    store.add_member(public_key(new_key()), "neem-bhawan", "bhawan")
    store.add_member(public_key(new_key()), "meera")

    secret = new_key()
    response = client.post(
        "/api/join", json={"handle": handle}, headers={"Authorization": auth_header(secret)}
    )
    assert response.status_code == status
    if status == 409:
        assert response.json() == {
            "error": "that handle is reserved or looks too similar to a protected handle"
        }
        assert store.member(public_key(secret)) is None


@pytest.mark.parametrize(("reserve_long_form", "status"), [(False, 201), (True, 409)])
def test_department_alias_needs_its_own_reservation(
    client, store, new_key, reserve_long_form, status
):
    store.add_member(public_key(new_key()), "maths-dept", "department")
    if reserve_long_form:
        store.reserve_handle("maths-department")

    response = client.post(
        "/api/join",
        json={"handle": "maths-department"},
        headers={"Authorization": auth_header(new_key())},
    )
    assert response.status_code == status


def test_join_checks_reservation_committed_by_another_connection(client, settings, store, new_key):
    join_started = Event()

    def observe_transaction(statement):
        if statement == "BEGIN IMMEDIATE":
            join_started.set()

    store.db.set_trace_callback(observe_transaction)
    try:
        headers = {"Authorization": auth_header(new_key())}
        with ThreadPoolExecutor(max_workers=1) as executor:
            # Keep the reservation uncommitted until signup attempts to take the write lock.
            with closing(sqlite3.connect(settings.db_path)) as admin, admin:
                admin.execute("INSERT INTO reserved_handles VALUES (?)", ("physics-dept",))
                joining = executor.submit(
                    client.post, "/api/join", json={"handle": "phys1cs.dept"}, headers=headers
                )
                assert join_started.wait(timeout=5)
            assert joining.result(timeout=10).status_code == 409

        accepted = client.post("/api/join", json={"handle": "physics-lab"}, headers=headers)
        assert accepted.status_code == 201
    finally:
        store.db.set_trace_callback(None)


def test_admin_settings(monkeypatch, new_key):
    from chaupal.config import Settings

    first, second = public_key(new_key()), public_key(new_key())
    monkeypatch.delenv("CHAUPAL_ADMINS", raising=False)
    assert not Settings.from_env().admins
    monkeypatch.setenv("CHAUPAL_ADMINS", f" {first.upper()}, ,{second}, {first}")
    assert Settings.from_env().admins == {first, second}


def test_admin_routes_require_signed_admin_request(client, settings, new_key, member_key):
    admin = new_key()
    settings.admins = {public_key(admin)}
    for method, path in [
        ("GET", "/api/admin/reports"),
        ("POST", "/api/admin/posts/unknown/hide"),
        ("POST", "/api/admin/posts/unknown/unhide"),
        ("POST", "/api/admin/posts/unknown/dismiss"),
    ]:
        url = "http://testserver" + path
        forged = sign_event(admin, 27235, "", [["u", url], ["method", method]])
        forged["sig"] = "0" * 128
        for token in [
            "Nostr " + base64.b64encode(json.dumps(forged).encode()).decode(),
            auth_header(admin, "http://other.example" + path, method),
            "",
            "Nostr invalid",
            auth_header(member_key, url, method),
            auth_header(admin, url + "/other", method),
            auth_header(admin, url, "DELETE"),
            auth_header(admin, url, method, int(time.time()) - 120),
        ]:
            response = client.request(method, path, headers={"Authorization": token})
            assert response.status_code == 403


def test_dismiss_report_hides_from_pending_until_new_reporter(
    client, settings, store, new_key, member_key
):
    admin = new_key()
    settings.admins = {public_key(admin)}
    second_reporter = new_key()
    store.add_member(public_key(second_reporter), "second")

    post = sign_event(member_key, 1, "Harmless post", [])
    store.add_event(post)
    first_report = sign_event(
        member_key, 1984, "", [["e", post["id"], "spam"], ["p", post["pubkey"]]]
    )
    store.add_event(first_report)

    ignored_report = sign_event(
        second_reporter, 1984, "", [["e", post["id"], "unknown_reason"], ["p", post["pubkey"]]]
    )
    store.add_event(ignored_report)

    dismiss_url = f"http://testserver/api/admin/posts/{post['id']}/dismiss"
    res = client.post(
        dismiss_url, headers={"Authorization": auth_header(admin, dismiss_url, "POST")}
    )
    assert res.status_code == 200

    reports_url = "http://testserver/api/admin/reports"
    items = client.get(
        reports_url, headers={"Authorization": auth_header(admin, reports_url, "GET")}
    ).json()
    assert len(items) == 1
    assert items[0]["dismissed"] is True
    assert items[0]["hidden"] is False

    # A new report from another member reopens it as pending while preserving history
    second_report = sign_event(
        second_reporter, 1984, "", [["e", post["id"], "other"], ["p", post["pubkey"]]]
    )
    store.add_event(second_report)
    items = client.get(
        reports_url, headers={"Authorization": auth_header(admin, reports_url, "GET")}
    ).json()
    assert not items[0].get("dismissed")
    assert items[0]["reporter_count"] == 2


def test_dismiss_calendar_event_reopens_when_edited_and_reported(
    client, settings, store, new_key, member_key
):
    admin = new_key()
    settings.admins = {public_key(admin)}
    author = public_key(member_key)
    address = f"31923:{author}:quiz-1"

    original = sign_event(
        member_key,
        31923,
        "Campus quiz",
        [["d", "quiz-1"], ["title", "Quiz"], ["start", "1765000000"]],
        created_at=100,
    )
    store.add_event(original)
    first_report = sign_event(
        member_key,
        1984,
        "",
        [["e", original["id"], "spam"], ["a", address], ["p", author]],
        created_at=101,
    )
    store.add_event(first_report)

    dismiss_url = f"http://testserver/api/admin/slots/dismiss?address={address}"
    res = client.post(
        dismiss_url, headers={"Authorization": auth_header(admin, dismiss_url, "POST")}
    )
    assert res.status_code == 200

    reports_url = "http://testserver/api/admin/reports"
    items = client.get(
        reports_url, headers={"Authorization": auth_header(admin, reports_url, "GET")}
    ).json()
    assert items[0]["dismissed"] is True

    edited = sign_event(
        member_key,
        31923,
        "Abusive edited quiz",
        [["d", "quiz-1"], ["title", "Edited"], ["start", "1765000000"]],
        created_at=102,
    )
    store.add_event(edited)
    second_report = sign_event(
        member_key,
        1984,
        "",
        [["e", edited["id"], "profanity"], ["a", address], ["p", author]],
        created_at=103,
    )
    store.add_event(second_report)

    items = client.get(
        reports_url, headers={"Authorization": auth_header(admin, reports_url, "GET")}
    ).json()
    assert not items[0].get("dismissed")
    assert items[0]["post"]["id"] == edited["id"]


@pytest.mark.parametrize("kind", [1, 1068])
def test_admin_report_summary_and_visibility(client, store, settings, new_key, member_key, kind):
    admin = new_key()
    settings.admins = {public_key(admin)}
    post = sign_event(new_key(), kind, "example")
    store.add_event(post)
    tags = [["e", post["id"], "spam"], ["p", post["pubkey"]]]
    for i in range(10):
        store.add_event(sign_event(member_key, 1984, str(i), tags))
    store.add_event(sign_event(member_key, 1984, "", [["e", post["id"], "other"], tags[1]]))
    store.add_event(
        sign_event(new_key(), 1984, "", [["e", post["id"]], [*tags[1], "impersonation"]])
    )
    for invalid in [[], [["e"]], [tags[0], ["p", "wrong"]], [["e", "unknown", "spam"], tags[1]]]:
        store.add_event(sign_event(new_key(), 1984, "", invalid))

    def request(method, path):
        token = auth_header(admin, "http://testserver" + path, method)
        return client.request(method, path, headers={"Authorization": token})

    def check_summary(hidden):
        response = request("GET", "/api/admin/reports")
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == [
            {
                "post": post,
                "hidden": hidden,
                "reporter_count": 2,
                "reasons": ["impersonation", "other", "spam"],
            }
        ]

    check_summary(False)
    for action in ["hide", "hide", "unhide", "unhide"]:
        response = request("POST", f"/api/admin/posts/{post['id']}/{action}")
        hidden = action == "hide"
        assert response.json() == {"id": post["id"], "hidden": hidden}
        assert store.query([{}], 10) == ([] if hidden else [post])
        check_summary(hidden)
    # Profiles and calendar events can be hidden now (see test_hiding_slots.py); a like can't.
    like = sign_event(member_key, 7, "+", [["e", post["id"]], ["p", post["pubkey"]]])
    store.add_event(like)
    for target in ["unknown", like["id"]]:
        assert request("POST", f"/api/admin/posts/{target}/hide").status_code == 404


def test_visibility_updates_only_reach_web_feeds(client, settings, store, member_key):
    settings.admins = {public_key(member_key)}
    post = sign_event(member_key, 1, "example")
    store.add_event(post)

    def subscribe(ws, sub_id):
        ws.send_json(["REQ", sub_id, {"kinds": [1], "limit": 0}])
        kind, target, version = ws.receive_json()
        assert (kind, target) == ("VISIBILITY", sub_id)
        assert ws.receive_json() == ["EOSE", sub_id]
        return version

    with client as session, session.websocket_connect("/") as ws:
        ws.send_json(["REQ", "ordinary", {"kinds": [1], "limit": 0}])
        assert ws.receive_json() == ["EOSE", "ordinary"]
        version = subscribe(ws, "chaupal-feed:1")
        for action in ("hide", "unhide"):
            path = f"/api/admin/posts/{post['id']}/{action}"
            token = auth_header(member_key, "http://testserver" + path)
            assert session.post(path, headers={"Authorization": token}).status_code == 200
            kind, target, updated = ws.receive_json()
            assert (kind, target) == ("VISIBILITY", "chaupal-feed:1")
            assert updated != version and post["id"] not in updated
            version = updated
            with session.websocket_connect("/") as other:
                assert subscribe(other, "chaupal-feed:2") == version
        ws.send_json(["CLOSE", "chaupal-feed:1"])
        assert session.post(path, headers={"Authorization": token}).status_code == 200
        ws.send_json(["REQ", "ordinary", {"limit": 0}])
        assert ws.receive_json() == ["EOSE", "ordinary"]


@pytest.mark.parametrize("kind", [1, 1068])
def test_private_hide_notice(client, store, settings, new_key, member_key, kind):
    admin = new_key()
    settings.admins = {public_key(admin)}
    other = new_key()
    store.add_member(public_key(other), "dev")
    post = sign_event(member_key, kind, "Example")
    store.add_event(post)
    path = f"/api/admin/posts/{post['id']}/"
    notices = "/api/me/hidden-posts"

    def headers(key, url, method="GET"):
        return {"Authorization": auth_header(key, "http://testserver" + url, method)}

    def hide(body=None):
        return client.post(path + "hide", headers=headers(admin, path + "hide", "POST"), json=body)

    def mine():
        response = client.get(notices, headers=headers(member_key, notices))
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        return response.json()

    assert hide({"reason": "x" * 281}).status_code == 422
    assert mine() == []
    assert hide({"reason": "  Off topic  "}).status_code == 200
    assert hide().status_code == 200
    expected = {"id": post["id"], "created_at": post["created_at"], "reason": "Off topic"}
    assert mine() == [expected]
    assert "Off topic" not in json.dumps(store.backup_snapshot())
    assert client.get(notices).status_code == 401
    for key in [other, admin]:
        assert client.get(notices, headers=headers(key, notices)).json() == []
    assert store.query([{"ids": [post["id"]]}], 1) == []

    for body in [None, {"reason": "   "}]:
        assert client.post(
            path + "unhide", headers=headers(admin, path + "unhide", "POST")
        ).is_success
        assert mine() == []
        assert hide(body).is_success
        assert mine() == [{**expected, "reason": None}]


def test_hide_notice_expires_with_the_post(store, member_key):
    end = int(time.time()) + 3600
    post = sign_event(member_key, 1, "Example", [["expiration", str(end)]])
    store.add_event(post)
    store.set_hidden(post["id"], True, "Duplicate")
    assert store.hidden_notices(post["pubkey"])
    store.now = lambda: end
    assert store.hidden_notices(post["pubkey"]) == []


def test_http_endpoints_send_nosniff(client, store, member_key):
    for path, headers in [
        ("/api/members", {}),
        ("/api/trending", {}),
        ("/.well-known/nostr.json", {}),
        ("/calendar/meera.ics", {}),
        ("/", {"Accept": "application/nostr+json"}),
    ]:
        response = client.get(path, headers=headers)
        assert response.status_code == 200, path
        assert response.headers.get("x-content-type-options") == "nosniff", path
