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
