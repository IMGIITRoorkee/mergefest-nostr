"""Scrape a worker as clients join, post, subscribe and leave."""

import asyncio
import secrets

import pytest
from fastapi.testclient import TestClient
from test_relay_queue import FakeSocket, connected, until

from chaupal import relay as relay_module
from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.peer import encode
from chaupal.sync import authorization


@pytest.fixture
def settings(settings):
    settings.metrics_token = secrets.token_hex(16)
    return settings


def scrape(client):
    token = client.app.state.settings.metrics_token
    response = client.get("/metrics", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain; version=0.0.4")
    assert response.headers["cache-control"] == "no-store"
    assert response.text.endswith("\n")
    return response.text


def samples(client):
    values = {}
    for line in scrape(client).splitlines():
        if not line.startswith("#"):
            name, value = line.split()
            values[name] = float(value)
    return values


def test_metrics_off_by_default(monkeypatch, tmp_path):
    monkeypatch.delenv("CHAUPAL_METRICS_TOKEN", raising=False)
    assert not Settings.from_env().metrics_token
    monkeypatch.setenv("CHAUPAL_METRICS_TOKEN", "   ")
    monkeypatch.setenv("CHAUPAL_DB", str(tmp_path / "off.db"))
    migrate(Settings.from_env().db_path)
    app = create_app()
    with TestClient(app) as client:
        assert client.get("/metrics").status_code == 404
        assert app.state.relay.metrics is None
    app.state.store.close()


def test_metrics_require_bearer_token(client, settings, monkeypatch):
    token = settings.metrics_token
    monkeypatch.setenv("CHAUPAL_METRICS_TOKEN", token)
    assert Settings.from_env().metrics_token == token
    for value in ("", "Bearer wrong", f"Basic {token}", token):
        response = client.get("/metrics", headers={"Authorization": value})
        assert response.status_code == 401
        assert response.headers["www-authenticate"] == "Bearer"
        assert token not in response.text
    assert client.get("/metrics", params={"token": token}).status_code == 401
    assert all(value == 0 for value in samples(client).values())


def test_connections_subscriptions_and_req_duration(client):
    with client.websocket_connect("/") as ws:
        for _ in range(2):
            ws.send_json(["REQ", "replace-me", {}])
            assert ws.receive_json() == ["EOSE", "replace-me"]
        with client.websocket_connect("/") as other:
            other.send_json(["REQ", "another", {}])
            assert other.receive_json() == ["EOSE", "another"]
            values = samples(client)
            assert values["chaupal_connections"] == 2
            assert values["chaupal_subscriptions"] == 2
            assert values["chaupal_req_duration_seconds_count"] == 3
            assert values["chaupal_req_duration_seconds_sum"] > 0
        assert samples(client)["chaupal_connections"] == 1
        assert samples(client)["chaupal_subscriptions"] == 1
        ws.send_json(["CLOSE", "replace-me"])
        ws.send_json(["REQ", "bad", {}])
        assert ws.receive_json() == ["EOSE", "bad"]
        ws.send_json(["REQ", "bad", {"limit": -1}])
        assert ws.receive_json()[0] == "CLOSED"
        assert samples(client)["chaupal_subscriptions"] == 0
        ws.send_json(["REQ", "last", {}])
        assert ws.receive_json() == ["EOSE", "last"]
    values = samples(client)
    assert values["chaupal_connections"] == values["chaupal_subscriptions"] == 0
    assert values["chaupal_req_duration_seconds_count"] == 5
    assert values["chaupal_slow_clients_dropped_total"] == 0


def test_events_count_once_without_identifying_anyone(client, settings, member_key, new_key):
    settings.max_events_per_minute = 1
    post = sign_event(member_key, 1, "private message text")
    with client.websocket_connect("/") as ws:
        ws.send_json(["REQ", "personal-sub-id", {"kinds": [0]}])
        assert ws.receive_json()[0] == "EOSE"
        for event in (
            post,
            post,
            {"id": "malformed-id"},
            sign_event(new_key(), 1, "non-member"),
            sign_event(member_key, 1, "over limit"),
        ):
            ws.send_json(["EVENT", event])
            assert ws.receive_json()[0] == "OK"
        values = samples(client)
        assert values["chaupal_events_accepted_total"] == 1
        for reason in ("duplicate", "invalid", "restricted", "rate-limited"):
            assert values[f'chaupal_events_refused_total{{reason="{reason}"}}'] == 1
        text = scrape(client)
        for private in (
            settings.metrics_token,
            "meera",
            "personal-sub-id",
            "malformed-id",
            post["id"],
            post["pubkey"],
            post["content"],
            "only members can post",
        ):
            assert private not in text


def test_backup_upload_counts_each_result(client, settings, member_key, new_key):
    peer = new_key()
    settings.sync_pubkey = public_key(peer)
    url = "https://testserver/api/sync/events"
    data = encode([sign_event(member_key, 1, "backup"), sign_event(member_key, 20001, "temporary")])
    headers = {"Authorization": authorization(peer, url, "POST", data)}
    assert client.post(url, content=data, headers=headers).status_code == 200
    values = samples(client)
    assert values["chaupal_events_accepted_total"] == 1
    assert values['chaupal_events_refused_total{reason="invalid"}'] == 1


def test_workers_share_events_but_not_counts(client, settings, member_key):
    other = create_app(settings)
    with TestClient(other) as second, client.websocket_connect("/") as ws:
        post = sign_event(member_key, 1, "first worker")
        ws.send_json(["EVENT", post])
        assert ws.receive_json()[2] is True
        assert other.state.store.has_event(post["id"])
        assert samples(client)["chaupal_events_accepted_total"] == 1
        assert all(value == 0 for value in samples(second).values())
    other.state.store.close()


@pytest.mark.parametrize("stuck", [False, True])
def test_slow_client_dropped_once(client, member_key, settings, monkeypatch, stuck):
    relay = client.app.state.relay
    settings.max_queue = 1
    monkeypatch.setattr(relay_module, "STUCK_SECONDS", 0.1)
    monkeypatch.setattr(relay_module, "GOODBYE_SECONDS", 0.01)

    async def run():
        reader = FakeSocket(stuck=stuck)
        async with connected(relay, reader) as serving:
            reader.say("REQ", "feed", {})
            if not stuck:
                await until(lambda: reader.got == [["EOSE", "feed"]])
                for i in range(2):
                    relay.broadcast(sign_event(member_key, 1, str(i)))
            await asyncio.wait_for(serving[0], 3)

    asyncio.run(run())
    values = samples(client)
    assert values["chaupal_slow_clients_dropped_total"] == 1
    assert values["chaupal_req_duration_seconds_count"] == (0 if stuck else 1)
    assert values["chaupal_connections"] == values["chaupal_subscriptions"] == 0
