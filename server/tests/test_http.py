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
    assert 1 in info["supported_nips"]
    assert info["limitation"]["restricted_writes"] is True


def test_home_page_without_the_nostr_header(client):
    assert "Nostr relay" in client.get("/").text


def test_nostr_json(client, store):
    store.add_member("a" * 64, "quizclub", "club")
    store.add_member("b" * 64, "meera")
    assert client.get("/.well-known/nostr.json", params={"name": "quizclub"}).json() == {
        "names": {"quizclub": "a" * 64}
    }
    assert client.get("/.well-known/nostr.json", params={"name": "nobody"}).json() == {"names": {}}
    assert len(client.get("/.well-known/nostr.json").json()["names"]) == 2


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


def test_admin_report_summary_and_visibility(client, store, settings, new_key, member_key):
    admin = new_key()
    settings.admins = {public_key(admin)}
    post = sign_event(new_key(), 1, "example")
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
    profile = sign_event(member_key, 0, "{}")
    store.add_event(profile)
    for target in ["unknown", profile["id"]]:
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

    with client.websocket_connect("/") as ws:
        ws.send_json(["REQ", "ordinary", {"kinds": [1], "limit": 0}])
        assert ws.receive_json() == ["EOSE", "ordinary"]
        version = subscribe(ws, "chaupal-feed:1")
        for action in ("hide", "unhide"):
            path = f"/api/admin/posts/{post['id']}/{action}"
            token = auth_header(member_key, "http://testserver" + path)
            assert client.post(path, headers={"Authorization": token}).status_code == 200
            kind, target, updated = ws.receive_json()
            assert (kind, target) == ("VISIBILITY", "chaupal-feed:1")
            assert updated != version and post["id"] not in updated
            version = updated
            with client.websocket_connect("/") as other:
                assert subscribe(other, "chaupal-feed:2") == version
        ws.send_json(["CLOSE", "chaupal-feed:1"])
        assert client.post(path, headers={"Authorization": token}).status_code == 200
        ws.send_json(["REQ", "ordinary", {"limit": 0}])
        assert ws.receive_json() == ["EOSE", "ordinary"]


def test_scheduled_api_is_author_scoped_and_cancellable(client, store, new_key):
    secret = new_key()
    pubkey = public_key(secret)
    store.add_member(pubkey, "scheduleuser")
    event = sign_event(secret, 1, "private", created_at=int(time.time()))
    auth = auth_header(secret, "http://testserver/api/scheduled", "POST")
    created = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": int(time.time()) + 3600},
        headers={"Authorization": auth},
    )
    assert created.status_code == 201
    get_auth = auth_header(secret, "http://testserver/api/scheduled", "GET")
    assert (
        client.get("/api/scheduled", headers={"Authorization": get_auth}).json()["scheduled"][0][
            "id"
        ]
        == event["id"]
    )
    assert client.get(
        "/api/scheduled",
        headers={"Authorization": auth_header(new_key(), "http://testserver/api/scheduled", "GET")},
    ).json() == {"scheduled": []}
    delete_auth = auth_header(secret, f"http://testserver/api/scheduled/{event['id']}", "DELETE")
    assert client.delete(
        f"/api/scheduled/{event['id']}", headers={"Authorization": delete_auth}
    ).json() == {"status": "cancelled"}


def test_schedule_api_requires_matching_author_and_signature(client, store, new_key):
    secret = new_key()
    store.add_member(public_key(secret), "scheduleuser")
    event = sign_event(new_key(), 1, "wrong author")
    auth = auth_header(secret, "http://testserver/api/scheduled", "POST")
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": int(time.time()) + 100},
        headers={"Authorization": auth},
    )
    assert response.status_code == 403


def test_schedule_api_fails_closed_without_publication_configuration(
    client, store, settings, member_key
):
    now = int(time.time())
    event = sign_event(member_key, 1, "disabled schedule", created_at=now)
    auth = auth_header(member_key, "http://testserver/api/scheduled")
    settings.scheduler_clock_synchronized = False
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": now + 3600},
        headers={"Authorization": auth},
    )
    assert response.status_code == 503
    assert "clock synchronization" in response.json()["error"]

    settings.scheduler_clock_synchronized = True
    settings.upstream_relay_url = None
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": now + 3600},
        headers={"Authorization": auth},
    )
    assert response.status_code == 503
    assert "CHAUPAL_UPSTREAM_RELAY_URL" in response.json()["error"]
    assert store.scheduled_events_for_author(event["pubkey"]) == []


def test_schedule_api_rejects_malformed_supersedes(client, store, member_key):
    event = sign_event(member_key, 1, "replacement", created_at=int(time.time()))
    auth = auth_header(member_key, "http://testserver/api/scheduled", "POST")
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": int(time.time()) + 3600, "supersedes": {"x": 1}},
        headers={"Authorization": auth},
    )
    assert response.status_code == 400


def test_schedule_api_rejects_missing_and_invalid_auth(client, member_key):
    event = sign_event(member_key, 1, "x")
    body = {"event": event, "publish_at": int(time.time()) + 3600}
    assert client.post("/api/scheduled", json=body).status_code == 401
    assert (
        client.post(
            "/api/scheduled", json=body, headers={"Authorization": "Nostr invalid"}
        ).status_code
        == 401
    )


def test_schedule_api_rejects_invalid_signature_and_oversize(client, store, settings, member_key):
    settings.max_message_bytes = 1000
    event = sign_event(member_key, 1, "bad")
    event["content"] = "tampered"
    auth = auth_header(member_key, "http://testserver/api/scheduled")
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": int(time.time()) + 3600},
        headers={"Authorization": auth},
    )
    assert response.status_code == 400

    settings.max_message_bytes = 200
    event = sign_event(member_key, 1, "x" * 500)
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": int(time.time()) + 3600},
        headers={"Authorization": auth},
    )
    assert response.status_code == 413


def test_schedule_api_enforces_horizon_and_pending_limit(client, store, settings, member_key):
    settings.scheduled_max_horizon_seconds = 3600
    settings.scheduled_max_pending_per_author = 1
    auth = auth_header(member_key, "http://testserver/api/scheduled")
    now = int(time.time())
    too_late = sign_event(member_key, 1, "horizon", created_at=now)
    response = client.post(
        "/api/scheduled",
        json={"event": too_late, "publish_at": now + 3601},
        headers={"Authorization": auth},
    )
    assert response.status_code == 400
    first = sign_event(member_key, 1, "first", created_at=now)
    assert (
        client.post(
            "/api/scheduled",
            json={"event": first, "publish_at": now + 100},
            headers={"Authorization": auth},
        ).status_code
        == 201
    )
    second = sign_event(member_key, 1, "second", created_at=now)
    assert (
        client.post(
            "/api/scheduled",
            json={"event": second, "publish_at": now + 200},
            headers={"Authorization": auth},
        ).status_code
        == 409
    )


def test_api_scheduled_post_publishes_at_due_time(client, app, store, member_key):
    import asyncio

    class UpstreamAccepted:
        async def publish_scheduled(self, scheduled_event):
            store.add_event(scheduled_event)
            return True

    now = int(time.time())
    event = sign_event(member_key, 1, "publish at time", created_at=now)
    publish_at = now + 50
    auth = auth_header(member_key, "http://testserver/api/scheduled")
    assert (
        client.post(
            "/api/scheduled",
            json={"event": event, "publish_at": publish_at},
            headers={"Authorization": auth},
        ).status_code
        == 201
    )
    app.state.scheduler.clock = lambda: publish_at - 1
    assert asyncio.run(app.state.scheduler.run_once()) is False
    app.state.scheduler.clock = lambda: publish_at
    app.state.scheduler.relay = UpstreamAccepted()
    assert asyncio.run(app.state.scheduler.run_once()) is True
    assert store.has_event(event["id"])
