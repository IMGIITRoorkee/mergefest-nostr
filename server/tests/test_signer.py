"""Tests for encrypted club key storage, NIP-46 signing, revocation, and /api/clubs API."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import secrets
import time

import pytest
from fastapi.testclient import TestClient

from chaupal.auth import HTTP_AUTH_KIND
from chaupal.events import check_event, public_key, sign_event
from chaupal.nip44 import decrypt, encrypt, get_conversation_key
from chaupal.signer import NIP46_KIND, ClubRelayWorker,
    ClubSigner, create_signer_app
from chaupal.signer_store import SignerStore

TEST_MASTER_KEY = secrets.token_hex(32)


def _make_key() -> tuple[str, str]:
    sk = secrets.token_hex(32)
    return sk, public_key(sk)


def _nip98_header(secret_hex: str, url: str, method: str, body: bytes | None = None) -> str:
    tags = [["u", url], ["method", method.upper()]]
    if body is not None:
        tags.append(["payload", hashlib.sha256(body).hexdigest()])
    event = sign_event(secret_hex, HTTP_AUTH_KIND, "", tags=tags)
    encoded = base64.b64encode(json.dumps(event, separators=(",", ":")).encode("utf-8")).decode(
        "ascii"
    )
    return f"Nostr {encoded}"


def _nip46_request(
    member_sk: str,
    club_pk: str,
    method: str,
    params: list,
    req_id: str = "req-1",
    *,
    created_at: int | None = None,
) -> dict:
    conv = get_conversation_key(member_sk, club_pk)
    payload = json.dumps({"id": req_id, "method": method, "params": params}, separators=(",", ":"))
    ct = encrypt(payload, conv)
    kwargs = {"created_at": created_at} if created_at is not None else {}
    return sign_event(member_sk, NIP46_KIND, ct, tags=[["p", club_pk]], **kwargs)


def _decode_nip46_reply(member_sk: str, club_pk: str, reply_event: dict) -> dict:
    assert check_event(reply_event) is None
    assert reply_event["kind"] == NIP46_KIND
    assert reply_event["pubkey"] == club_pk
    conv = get_conversation_key(member_sk, club_pk)
    return json.loads(decrypt(reply_event["content"], conv))


def test_club_secret_encrypted_at_rest_and_never_returned(tmp_path):
    db_file = tmp_path / "signer.db"
    store = SignerStore(str(db_file), TEST_MASTER_KEY)
    _, admin_pk = _make_key()

    created = store.create_club("Robotics Club", admin_pk, [admin_pk])
    assert "secret" not in created
    secret_hex = store.get_secret_hex(created["pubkey"])
    assert secret_hex is not None
    assert public_key(secret_hex) == created["pubkey"]

    raw_db = db_file.read_bytes()
    assert bytes.fromhex(secret_hex) not in raw_db
    assert secret_hex.encode("ascii") not in raw_db
    store.close()


def test_two_members_sign_and_revocation_stops_immediately(tmp_path):
    store = SignerStore(str(tmp_path / "signer.db"), TEST_MASTER_KEY)
    admin_sk, admin_pk = _make_key()
    m1_sk, m1_pk = _make_key()
    m2_sk, m2_pk = _make_key()
    outsider_sk, _ = _make_key()

    club = store.create_club("Robotics Club", admin_pk, [admin_pk])
    club_pk = club["pubkey"]
    store.add_member(club_pk, m1_pk, "member", admin_pk)
    store.add_member(club_pk, m2_pk, "member", admin_pk)

    published: list[dict] = []

    async def fake_publish(ev: dict) -> tuple[bool, str]:
        published.append(ev)
        return True, ""

    signer = ClubSigner(store)

    # Member 1 posts as the club; spoofed posted-by tag is overwritten.
    tpl1 = json.dumps(
        {
            "kind": 1,
            "content": "Rover test at 5 pm",
            "tags": [["posted-by", m2_pk], ["t", "robotics"]],
            "created_at": int(time.time()),
        }
    )
    reply1 = asyncio.run(
        signer.handle_event(_nip46_request(m1_sk, club_pk, "sign_event", [tpl1]), fake_publish)
    )
    assert reply1 is not None
    body1 = _decode_nip46_reply(m1_sk, club_pk, reply1)
    assert "error" not in body1
    signed1 = json.loads(body1["result"])
    assert check_event(signed1) is None
    assert signed1["pubkey"] == club_pk
    assert ["posted-by", m1_pk] in signed1["tags"]
    assert ["posted-by", m2_pk] not in signed1["tags"]
    assert len(published) == 1

    # Member 2 posts as the club.
    tpl2 = json.dumps(
        {"kind": 1, "content": "Workshop tomorrow", "tags": [], "created_at": int(time.time())}
    )
    reply2 = asyncio.run(
        signer.handle_event(_nip46_request(m2_sk, club_pk, "sign_event", [tpl2]), fake_publish)
    )
    assert reply2 is not None
    signed2 = json.loads(_decode_nip46_reply(m2_sk, club_pk, reply2)["result"])
    assert ["posted-by", m2_pk] in signed2["tags"]
    assert len(published) == 2

    # Non-member request is silently dropped (returns None, no reply burning club quota).
    drop = asyncio.run(
        signer.handle_event(
            _nip46_request(outsider_sk, club_pk, "sign_event", [tpl1]), fake_publish
        )
    )
    assert drop is None
    assert len(published) == 2

    # Remove member 1 -> immediate silent drop, nothing published.
    store.remove_member(club_pk, m1_pk, admin_pk)
    after_remove = asyncio.run(
        signer.handle_event(_nip46_request(m1_sk, club_pk, "sign_event", [tpl1]), fake_publish)
    )
    assert after_remove is None
    assert len(published) == 2
    assert len(store.list_audit(club_pk)) == 2
    store.close()


def test_kind_restrictions_and_relay_refusal_hides_signed_event(tmp_path):
    store = SignerStore(str(tmp_path / "signer.db"), TEST_MASTER_KEY)
    admin_sk, admin_pk = _make_key()
    member_sk, member_pk = _make_key()
    club_pk = store.create_club("Robotics Club", admin_pk, [admin_pk])["pubkey"]
    store.add_member(club_pk, member_pk, "member", admin_pk)

    published: list[dict] = []

    async def ok_publish(ev: dict) -> tuple[bool, str]:
        published.append(ev)
        return True, ""

    async def refuse_publish(ev: dict) -> tuple[bool, str]:
        return False, "rate-limited: too fast"

    signer = ClubSigner(store, max_requests_per_member_per_minute=20)

    # Regular member cannot sign kind 0 (profile), kind 34550 (club page), or kind 27235 (NIP-98).
    for forbidden_kind in (0, 34550, 27235, 10002, 4):
        tpl = json.dumps(
            {"kind": forbidden_kind, "content": "x", "tags": [], "created_at": int(time.time())}
        )
        rep = asyncio.run(
            signer.handle_event(_nip46_request(member_sk, club_pk, "sign_event", [tpl]), ok_publish)
        )
        body = _decode_nip46_reply(member_sk, club_pk, rep)
        assert "error" in body and "result" not in body
    assert published == []

    # Club admin CAN sign kind 0 and kind 34550, but still NOT kind 27235.
    tpl0 = json.dumps(
        {"kind": 0, "content": '{"name":"Robotics"}', "tags": [], "created_at": int(time.time())}
    )
    rep0 = asyncio.run(
        signer.handle_event(_nip46_request(admin_sk, club_pk, "sign_event", [tpl0]), ok_publish)
    )
    assert "result" in _decode_nip46_reply(admin_sk, club_pk, rep0)

    tpl_auth = json.dumps(
        {"kind": 27235, "content": "", "tags": [], "created_at": int(time.time())}
    )
    rep_auth = asyncio.run(
        signer.handle_event(_nip46_request(admin_sk, club_pk, "sign_event", [tpl_auth]), ok_publish)
    )
    assert "error" in _decode_nip46_reply(admin_sk, club_pk, rep_auth)

    # When relay refuses publish, reply MUST be an error and MUST NOT contain the signed event.
    tpl1 = json.dumps(
        {"kind": 1, "content": "Rate limited post", "tags": [], "created_at": int(time.time())}
    )
    rep_refused = asyncio.run(
        signer.handle_event(
            _nip46_request(member_sk, club_pk, "sign_event", [tpl1]), refuse_publish
        )
    )
    body_refused = _decode_nip46_reply(member_sk, club_pk, rep_refused)
    assert "error" in body_refused
    assert "relay refused" in body_refused["error"]
    assert "result" not in body_refused
    store.close()


def test_per_member_rate_limit_drops_excess_requests(tmp_path):
    store = SignerStore(str(tmp_path / "signer.db"), TEST_MASTER_KEY)
    _, admin_pk = _make_key()
    m_sk, m_pk = _make_key()
    club_pk = store.create_club("Robotics Club", admin_pk, [admin_pk])["pubkey"]
    store.add_member(club_pk, m_pk, "member", admin_pk)

    async def ok_publish(ev: dict) -> tuple[bool, str]:
        return True, ""

    now_mono = [100.0]
    signer = ClubSigner(store, max_requests_per_member_per_minute=2, clock=lambda: now_mono[0])

    r1 = asyncio.run(
        signer.handle_event(_nip46_request(m_sk, club_pk, "get_public_key", [], "1"), ok_publish)
    )
    r2 = asyncio.run(
        signer.handle_event(_nip46_request(m_sk, club_pk, "get_public_key", [], "2"), ok_publish)
    )
    r3 = asyncio.run(
        signer.handle_event(_nip46_request(m_sk, club_pk, "get_public_key", [], "3"), ok_publish)
    )
    assert r1 is not None and r2 is not None
    assert r3 is None  # silently dropped once per-member cap hit

    now_mono[0] += 61.0
    r4 = asyncio.run(
        signer.handle_event(_nip46_request(m_sk, club_pk, "get_public_key", [], "4"), ok_publish)
    )
    assert r4 is not None
    store.close()


def test_http_api_auth_and_handover_rules(tmp_path):
    store = SignerStore(str(tmp_path / "signer.db"), TEST_MASTER_KEY)
    relay_admin_sk, relay_admin_pk = _make_key()
    sec1_sk, sec1_pk = _make_key()
    sec2_sk, sec2_pk = _make_key()
    member_sk, member_pk = _make_key()

    app = create_signer_app(store, relay_admins=frozenset({relay_admin_pk}))
    client = TestClient(app)

    # Non-relay-admin cannot create a club.
    create_body = json.dumps({"name": "Robotics", "admins": [sec1_pk]}).encode()
    resp = client.post(
        "/api/clubs",
        content=create_body,
        headers={
            "Authorization": _nip98_header(
                sec1_sk, "http://testserver/api/clubs", "POST", create_body
            )
        },
    )
    assert resp.status_code == 403

    # Relay admin creates the club with sec1 as initial admin.
    resp = client.post(
        "/api/clubs",
        content=create_body,
        headers={
            "Authorization": _nip98_header(
                relay_admin_sk, "http://testserver/api/clubs", "POST", create_body
            )
        },
    )
    assert resp.status_code == 201
    club_pk = resp.json()["pubkey"]

    # sec1 adds member and sec2 (incoming secretary as admin).
    for target_pk, role in ((member_pk, "member"), (sec2_pk, "admin")):
        body = json.dumps({"pubkey": target_pk, "role": role}).encode()
        url = f"http://testserver/api/clubs/{club_pk}/members"
        r = client.post(
            f"/api/clubs/{club_pk}/members",
            content=body,
            headers={"Authorization": _nip98_header(sec1_sk, url, "POST", body)},
        )
        assert r.status_code == 201

    # member sees the club in /api/clubs/mine.
    mine = client.get(
        "/api/clubs/mine",
        headers={
            "Authorization": _nip98_header(member_sk, "http://testserver/api/clubs/mine", "GET")
        },
    )
    assert mine.status_code == 200
    assert mine.json()["clubs"] == [{"pubkey": club_pk, "name": "Robotics", "role": "member"}]

    # Club admin sec1 CANNOT remove another admin sec2 (403).
    del_sec2_url = f"http://testserver/api/clubs/{club_pk}/members/{sec2_pk}"
    r = client.delete(
        f"/api/clubs/{club_pk}/members/{sec2_pk}",
        headers={"Authorization": _nip98_header(sec1_sk, del_sec2_url, "DELETE")},
    )
    assert r.status_code == 403

    # Club admin sec1 CAN step down once sec2 is admin.
    del_sec1_url = f"http://testserver/api/clubs/{club_pk}/members/{sec1_pk}"
    r = client.delete(
        f"/api/clubs/{club_pk}/members/{sec1_pk}",
        headers={"Authorization": _nip98_header(sec1_sk, del_sec1_url, "DELETE")},
    )
    assert r.status_code == 200

    # Last remaining admin sec2 CANNOT be removed (400).
    r = client.delete(
        f"/api/clubs/{club_pk}/members/{sec2_pk}",
        headers={"Authorization": _nip98_header(relay_admin_sk, del_sec2_url, "DELETE")},
    )
    assert r.status_code == 400
    store.close()


def test_add_member_blocks_admin_demotion_and_last_admin_self_demotion(tmp_path):
    relay_admin_sk, relay_admin_pk = _make_key()
    sec1_sk, sec1_pk = _make_key()
    sec2_sk, sec2_pk = _make_key()

    store = SignerStore(str(tmp_path / "signer.db"), secrets.token_hex(32))
    club = store.create_club("Robotics", relay_admin_pk, [sec1_pk, sec2_pk])
    club_pk = club["pubkey"]
    app = create_signer_app(store, relay_admins=frozenset({relay_admin_pk}))
    client = TestClient(app)

    # Club admin sec1 CANNOT demote another admin sec2 to member (403).
    url = f"http://testserver/api/clubs/{club_pk}/members"
    body = json.dumps({"pubkey": sec2_pk, "role": "member"}).encode()
    r = client.post(
        f"/api/clubs/{club_pk}/members",
        content=body,
        headers={"Authorization": _nip98_header(sec1_sk, url, "POST", body)},
    )
    assert r.status_code == 403
    assert store.member_role(club_pk, sec2_pk) == "admin"

    # Relay admin CAN demote sec2 while sec1 remains admin.
    r = client.post(
        f"/api/clubs/{club_pk}/members",
        content=body,
        headers={"Authorization": _nip98_header(relay_admin_sk, url, "POST", body)},
    )
    assert r.status_code == 201
    assert store.member_role(club_pk, sec2_pk) == "member"

    # Last remaining admin sec1 CANNOT demote themselves to member (400).
    self_demote = json.dumps({"pubkey": sec1_pk, "role": "member"}).encode()
    r = client.post(
        f"/api/clubs/{club_pk}/members",
        content=self_demote,
        headers={"Authorization": _nip98_header(sec1_sk, url, "POST", self_demote)},
    )
    assert r.status_code == 400
    assert store.member_role(club_pk, sec1_pk) == "admin"
    store.close()


def test_stale_and_replayed_nip46_events_are_dropped_without_burning_limit(tmp_path):
    _, admin_pk = _make_key()
    member_sk, member_pk = _make_key()

    store = SignerStore(str(tmp_path / "signer.db"), secrets.token_hex(32))
    club = store.create_club("Robotics", admin_pk, [admin_pk])
    club_pk = club["pubkey"]
    store.add_member(club_pk, member_pk, "member", admin_pk)

    now_val = 1_700_000_000
    signer = ClubSigner(
        store,
        max_requests_per_member_per_minute=2,
        clock=lambda: 100.0,
        now=lambda: float(now_val),
    )

    published: list[dict] = []

    async def fake_publish(ev: dict) -> tuple[bool, str]:
        published.append(ev)
        return True, ""

    # 1. Stale kind 24133 request (older than MAX_TIMESTAMP_SKEW) is silently dropped.
    stale_req = _nip46_request(
        member_sk,
        club_pk,
        "connect",
        [],
        "stale-1",
        created_at=now_val - 120,
    )
    assert asyncio.run(signer.handle_event(stale_req, fake_publish)) is None

    # 2. First delivery of a valid request succeeds; replaying the exact same event is dropped
    #    and does NOT burn the member's per-minute rate limit.
    fresh_req = _nip46_request(
        member_sk,
        club_pk,
        "connect",
        [],
        "fresh-1",
        created_at=now_val,
    )
    assert asyncio.run(signer.handle_event(fresh_req, fake_publish)) is not None
    for _ in range(5):
        assert asyncio.run(signer.handle_event(fresh_req, fake_publish)) is None

    # Member still has their 2nd slot available because replays were ignored before rate-limiting.
    second_req = _nip46_request(
        member_sk,
        club_pk,
        "connect",
        [],
        "fresh-2",
        created_at=now_val,
    )
    assert asyncio.run(signer.handle_event(second_req, fake_publish)) is not None
    store.close()


def test_wrong_master_key_refuses_to_open_existing_db(tmp_path):
    db_file = str(tmp_path / "signer.db")
    _, admin_pk = _make_key()
    key1 = secrets.token_hex(32)
    key2 = secrets.token_hex(32)

    store = SignerStore(db_file, key1)
    store.create_club("Robotics", admin_pk, [admin_pk])
    store.close()

    with pytest.raises(ValueError, match="does not match"):
        SignerStore(db_file, key2)


def test_relay_worker_picks_up_clubs_created_after_startup(tmp_path):
    db_file = str(tmp_path / "signer.db")
    _, admin_pk = _make_key()
    key = secrets.token_hex(32)

    store = SignerStore(db_file, key)
    signer = ClubSigner(store)
    started: list[str] = []

    async def run() -> None:
        worker = ClubRelayWorker(signer, "ws://127.0.0.1:8000", poll_interval=0.02)

        async def fake_run_club(club_pubkey: str) -> None:
            started.append(club_pubkey)
            await asyncio.Event().wait()

        worker._run_club = fake_run_club  # type: ignore[method-assign]
        worker.start_all()
        assert started == []

        # Simulate a separate CLI `create-club` process writing to the same SQLite DB.
        cli_store = SignerStore(db_file, key)
        created = cli_store.create_club("Music Club", admin_pk, [admin_pk])
        cli_store.close()

        for _ in range(25):
            if created["pubkey"] in started:
                break
            await asyncio.sleep(0.02)
        await worker.stop_all()
        assert created["pubkey"] in started

    asyncio.run(run())
    store.close()
