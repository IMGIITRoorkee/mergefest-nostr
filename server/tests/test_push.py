import asyncio
import base64
import secrets
import socket
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import http_ece
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient

from chaupal import push, webpush
from chaupal.app import create_app
from chaupal.events import public_key, sign_event

PATH = "/api/push/subscription"


@pytest.fixture
def alerts(settings, new_key):
    settings.vapid_keys = secrets.token_urlsafe(32)
    settings.vapid_contact = "mailto:admin@example.org"
    app = create_app(settings)
    store = app.state.store
    key = new_key()
    store.add_member(public_key(key), "maths", "department")
    private = ec.generate_private_key(ec.SECP256R1())
    dh = private.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    client = TestClient(app)
    client.headers.update({"Origin": "http://testserver", "Authorization": "Bearer " + new_key()})
    body = {
        "endpoint": "https://fcm.googleapis.com/fcm/send/" + secrets.token_urlsafe(32),
        "auth": secrets.token_urlsafe(16),
        "p256dh": base64.urlsafe_b64encode(dh).decode().rstrip("="),
        "vapid": client.get("/api/push/key").json()["key"],
        "departments": [public_key(key)],
    }
    yield SimpleNamespace(
        client=client, store=store, key=key, body=body, private=private, relay=app.state.relay
    )
    store.close()


def publish(alerts, event):
    with alerts.client.websocket_connect("/") as ws:
        ws.send_json(["EVENT", event])
        assert ws.receive_json()[:3] == ["OK", event["id"], True]


def register(alerts):
    assert alerts.client.put(PATH, json=alerts.body).status_code == 204


def test_new_live_posts_only(alerts, new_key, settings):
    a = alerts
    register(a)
    student = new_key()
    a.store.add_member(public_key(student), "student")
    publish(a, sign_event(student, 1, "Student"))
    publish(a, sign_event(a.key, 1, "Reply", [["e", new_key(), "", "reply"]]))
    publish(a, sign_event(a.key, 1, "Legacy", [["e", new_key()]]))
    publish(a, sign_event(a.key, 0, "{}"))
    a.store.add_event(sign_event(a.key, 1, "Download"))
    assert a.relay.accept_event(sign_event(a.key, 1, "Upload"))[0]
    event = sign_event(a.key, 1, "Offline", created_at=int(time.time()) - 3600)
    publish(a, event)
    publish(a, event)
    send = AsyncMock(return_value=(201, 0))
    assert asyncio.run(push.deliver(a.store, send))
    send.assert_awaited_once()
    assert send.await_args.args[1] == event["id"]
    other = create_app(settings)
    try:
        assert not asyncio.run(push.deliver(other.state.store, send))
        assert other.state.relay.accept_event(event)[1].startswith("duplicate")
    finally:
        other.state.store.close()


def test_access_and_visibility(alerts, new_key):
    a = alerts
    register(a)
    event = sign_event(a.key, 1, "Time change")
    publish(a, event)
    url = "/api/posts/" + event["id"]
    assert a.client.get(url).json() == event
    assert a.client.get(url[:-1]).status_code == 404
    a.store.set_hidden(event["id"], True)
    hidden = a.client.get(url)
    assert hidden.status_code == 404 and hidden.headers["cache-control"] == "no-store"
    send = AsyncMock()
    asyncio.run(push.deliver(a.store, send))
    send.assert_not_called()
    other = {"Authorization": "Bearer " + new_key()}
    assert a.client.put(PATH, json=a.body, headers=other).status_code == 409
    assert a.client.delete(PATH, headers=other).status_code == 204
    assert a.store.db.execute("SELECT count(*) FROM push_choices").fetchone()[0] == 1
    assert a.client.delete(PATH, headers={"Origin": "https://example.org"}).status_code == 403
    assert a.client.put(PATH, json={**a.body, "departments": [new_key()]}).status_code == 400
    assert a.client.put(PATH, json={**a.body, "auth": "bad"}).status_code == 400


def test_registration_limit_is_per_ip_and_expires(alerts):
    now = time.time()
    alerts.store.now = lambda: now
    client = TestClient(
        alerts.client.app, headers=alerts.client.headers, client=("192.0.2.1", 4000)
    )
    bogus = {**alerts.body, "endpoint": "https://example.invalid/abc"}
    for _ in range(120):
        assert client.put(PATH, json=bogus).status_code == 400
    client.headers["X-Forwarded-For"] = "192.0.2.2"
    assert client.put(PATH, json=alerts.body).status_code == 429
    register(alerts)
    now += 60
    assert client.put(PATH, json=alerts.body).status_code == 204


@pytest.mark.parametrize(
    "endpoint",
    [
        "http://fcm.googleapis.com/fcm/send/abc",
        "https://127.0.0.1/wp/token",
        "https://fcm.googleapis.com@localhost/wp/token",
        "https://fcm.googleapis.com:444/wp/test",
        "https://fcm.googleapis.com/wp/../x",
        "https://fcm.googleapis.com/wp/x?redirect=bad",
        "https://web.push.apple.com.evil.example/abc",
        "https://updates.push.services.mozilla.com/x",
        "https://wns2-db5p.notify.windows.com.evil.example/w/?token=abc",
        "https://wns2-db5p.notify.windows.com/w/?token=abc&redirect=bad",
        "https://wns2-db5p.notify.windows.com:444/w/?token=abc",
    ],
)
def test_reject_outside_provider(alerts, endpoint):
    alerts.body["endpoint"] = endpoint
    assert alerts.client.put(PATH, json=alerts.body).status_code == 400


@pytest.mark.parametrize("status", [404, 410])
def test_expiry_and_cleanup(alerts, status):
    a = alerts
    register(a)
    publish(a, sign_event(a.key, 1, "Notice"))
    asyncio.run(push.deliver(a.store, AsyncMock(return_value=(status, 0))))
    assert not a.store.db.execute("SELECT * FROM push_subscriptions").fetchall()
    a.body["expirationTime"] = 1
    assert a.client.put(PATH, json=a.body).status_code == 400


def test_retry_and_opt_out(alerts):
    a = alerts
    register(a)
    event = sign_event(a.key, 1, "Notice")
    publish(a, event)
    send = AsyncMock(return_value=(429, 30))
    now = time.time()
    a.store.now = lambda: now
    assert asyncio.run(push.deliver(a.store, send))
    now += 29
    assert not asyncio.run(push.deliver(a.store, send))
    now += 1
    a.body["endpoint"] += "new"
    register(a)
    assert asyncio.run(push.deliver(a.store, send))
    assert send.await_args.args[0]["endpoint"] == a.body["endpoint"]
    assert a.client.delete(PATH).status_code == 204
    for table in ["push_subscriptions", "push_choices", "push_jobs"]:
        assert not a.store.db.execute("SELECT * FROM " + table).fetchall()


def test_crash_after_claim_and_late_opt_in(alerts, settings, new_key, monkeypatch):
    a = alerts
    monkeypatch.setattr(push, "BATCH", 1)
    for _ in range(2):
        a.client.headers["authorization"] = "Bearer " + new_key()
        a.body["endpoint"] += "x"
        register(a)
    publish(a, sign_event(a.key, 1, "Notice"))
    _, first = push.take_batch(a.store)
    a.client.headers["authorization"] = "Bearer " + new_key()
    a.body["endpoint"] += "y"
    register(a)
    other = create_app(settings)
    try:
        send = AsyncMock(return_value=(201, 0))
        assert asyncio.run(push.deliver(other.state.store, send))
        assert send.await_args.args[0]["id"] != first[0]["id"]
        assert not asyncio.run(push.deliver(other.state.store, send))
    finally:
        other.state.store.close()


def test_timeout_and_lock_handover(alerts, monkeypatch):
    a = alerts
    register(a)
    publish(a, sign_event(a.key, 1, "First"))

    async def check():
        started = asyncio.Event()
        delivered = asyncio.Event()

        async def slow(*args):
            started.set()
            await asyncio.sleep(60)

        async def deliver_once(*args):
            delivered.set()
            return 201, 0

        other = AsyncMock(side_effect=deliver_once)
        holder = asyncio.create_task(push.run_sender(a.store, slow))
        await asyncio.wait_for(started.wait(), 2)
        second = sign_event(a.key, 1, "Second")
        publish(a, second)
        standby = asyncio.create_task(push.run_sender(a.store, other, stop=delivered))
        await asyncio.sleep(0.03)
        other.assert_not_called()
        holder.cancel()
        await asyncio.gather(holder, return_exceptions=True)
        await asyncio.wait_for(standby, 5)
        other.assert_awaited_once()
        assert other.await_args.args[1] == second["id"]

        # Only shorten the timeout after the lock handover is complete.
        monkeypatch.setattr(push, "TIMEOUT", 0.1)
        publish(a, sign_event(a.key, 1, "Third"))
        await asyncio.wait_for(push.deliver(a.store, slow), 1)
        assert not await push.deliver(a.store, other)

    asyncio.run(check())


@pytest.mark.parametrize(
    ("host", "path"),
    [
        ("fcm.googleapis.com", "/fcm/send/abc"),
        ("wns2-db5p.notify.windows.com", "/w/?token=abc%2Bdef%2Fghi%3D"),
    ],
)
def test_encrypted_id_and_checked_destination(alerts, settings, monkeypatch, host, path):
    a = alerts
    a.body["endpoint"] = "https://" + host + path
    register(a)
    event = sign_event(a.key, 1, "Private preview")
    row = a.store.db.execute("SELECT * FROM push_subscriptions").fetchone()

    @asynccontextmanager
    async def stream(pool, method, target, *, headers, content, extensions):
        assert target.host == b"8.8.8.8"
        assert target.target == path.encode()
        assert extensions["sni_hostname"] == headers["Host"] == host
        assert headers["Authorization"].startswith("vapid t=")
        assert (
            http_ece.decrypt(content, private_key=a.private, auth_secret=row["auth"])
            == event["id"].encode()
        )
        yield SimpleNamespace(status=307, headers=[])

    async def check():
        loop = asyncio.get_running_loop()
        dns = AsyncMock(return_value=[(socket.AF_INET, 1, 6, "", ("127.0.0.1", 443))])
        monkeypatch.setattr(loop, "getaddrinfo", dns)
        monkeypatch.setattr(webpush.httpcore.AsyncConnectionPool, "stream", stream)
        async with webpush.WebPush(
            webpush.signing_keys(settings), settings.vapid_contact
        ) as provider:
            with pytest.raises(ValueError):
                await provider.send(row, event["id"])
            dns.return_value = [(socket.AF_INET, 1, 6, "", ("8.8.8.8", 443))]
            assert await provider.send(row, event["id"]) == (307, 0)

    asyncio.run(check())
