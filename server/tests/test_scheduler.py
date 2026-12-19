"""Scheduled posts through the HTTP API and the scheduler, with a clock the tests control."""

import asyncio
import time

from test_http import auth_header

from chaupal.events import public_key, sign_event
from chaupal.scheduler import Scheduler

URL = "http://testserver/api/scheduled"


class Clock:
    def __init__(self, now: float):
        self.now = now

    def __call__(self) -> float:
        return self.now


def release(app, now: int) -> int:
    """Run a scheduler pass at `now`. The app's own scheduler keeps the real clock, and nothing
    in these tests is due by that, so it never releases one first."""
    scheduler = Scheduler(app.state.store, app.state.relay, clock=Clock(now))
    return asyncio.run(scheduler.run_once())


def schedule(client, secret, event, supersedes=None):
    body = {"event": event}
    if supersedes:
        body["supersedes"] = supersedes
    return client.post(
        "/api/scheduled", json=body, headers={"Authorization": auth_header(secret, URL)}
    )


def listing(client, secret):
    headers = {"Authorization": auth_header(secret, URL, "GET")}
    return client.get("/api/scheduled", headers=headers).json()["scheduled"]


def cancel(client, secret, event_id):
    url = f"{URL}/{event_id}"
    headers = {"Authorization": auth_header(secret, url, "DELETE")}
    return client.delete(f"/api/scheduled/{event_id}", headers=headers)


def test_scheduler_releases_a_post_at_its_time_and_only_once(store, settings, member_key):
    clock = Clock(1000)
    scheduler = Scheduler(store, relay=_NoWake(), clock=clock)
    event = sign_event(member_key, 1, "quiz at 8", created_at=2000)
    store.schedule_event(event, 1000, settings.scheduled_max_pending_per_author)

    clock.now = 1999
    assert asyncio.run(scheduler.run_once()) == 0
    assert not store.has_event(event["id"])
    clock.now = 2000
    assert asyncio.run(scheduler.run_once()) == 1
    assert store.query([{"ids": [event["id"]]}], 10) == [event]
    clock.now = 5000
    assert asyncio.run(scheduler.run_once()) == 0
    assert len(store.feed_since(0)) == 1


def test_scheduler_releases_more_than_one_batch(store, member_key):
    events = [sign_event(member_key, 1, f"post {i}", created_at=2000) for i in range(5)]
    for event in events:
        store.schedule_event(event, 1000, 50)
    original = store.release_due
    store.release_due = lambda now: original(now, batch=2)
    assert asyncio.run(Scheduler(store, _NoWake(), clock=Clock(2000)).run_once()) == 5


def test_scheduler_keeps_running_after_a_failed_pass(store, member_key):
    event = sign_event(member_key, 1, "after a busy database", created_at=2000)
    store.schedule_event(event, 1000, 50)
    original = store.release_due
    calls = []

    def flaky(now):
        calls.append(now)
        if len(calls) == 1:
            raise RuntimeError("database is locked")
        if store.has_event(event["id"]):
            stop.set()
        return original(now)

    store.release_due = flaky
    stop = asyncio.Event()

    async def run():
        await asyncio.wait_for(
            Scheduler(store, _NoWake(), clock=Clock(2000), poll_seconds=0).run(stop), 5
        )

    asyncio.run(run())
    assert store.has_event(event["id"])


def test_api_keeps_a_post_private_until_it_is_released(client, app, store, member_key, new_key):
    now = int(time.time())
    event = sign_event(member_key, 1, "secret until 8", created_at=now + 3600)
    assert schedule(client, member_key, event).status_code == 201
    assert schedule(client, member_key, event).status_code == 200

    assert [item["id"] for item in listing(client, member_key)] == [event["id"]]
    stranger = new_key()
    assert listing(client, stranger) == []
    # A stranger can't tell a scheduled post from one that doesn't exist.
    assert cancel(client, stranger, event["id"]).status_code == 404
    assert cancel(client, stranger, "f" * 64).status_code == 404
    with client.websocket_connect("/") as ws:
        # The author cannot bypass the queue by publishing the same signed event early.
        ws.send_json(["EVENT", event])
        early = ws.receive_json()
        assert early[:3] == ["OK", event["id"], False]
        assert "scheduled" in early[3]
        assert not store.has_event(event["id"])
        ws.send_json(["REQ", "early", {"ids": [event["id"]]}])
        assert ws.receive_json() == ["EOSE", "early"]
        ws.send_json(["REQ", "authored", {"authors": [event["pubkey"]]}])
        assert ws.receive_json() == ["EOSE", "authored"]

        # At its time it goes out to open subscriptions, exactly as it was signed.
        assert release(app, now + 3600) == 1
        received = [ws.receive_json(), ws.receive_json()]
        assert sorted(received, key=lambda message: message[1]) == [
            ["EVENT", "authored", event],
            ["EVENT", "early", event],
        ]

    assert listing(client, member_key) == []
    response = cancel(client, member_key, event["id"])
    assert response.status_code == 409
    assert "already been published" in response.json()["error"]


def test_api_cancel_means_it_never_goes_out(client, app, store, member_key):
    now = int(time.time())
    event = sign_event(member_key, 1, "never mind", created_at=now + 60)
    assert schedule(client, member_key, event).status_code == 201
    assert cancel(client, member_key, event["id"]).json() == {"status": "cancelled"}
    assert cancel(client, member_key, event["id"]).status_code == 404
    assert release(app, now + 3600) == 0
    assert not store.has_event(event["id"])


def test_api_edit_replaces_the_old_version(client, app, store, member_key):
    now = int(time.time())
    old = sign_event(member_key, 1, "quiz at 8", created_at=now + 60)
    new = sign_event(member_key, 1, "quiz at 9", created_at=now + 120)
    assert schedule(client, member_key, old).status_code == 201
    assert schedule(client, member_key, new, supersedes=old["id"]).status_code == 201
    assert [item["id"] for item in listing(client, member_key)] == [new["id"]]
    response = schedule(client, member_key, new, supersedes="a" * 64)
    assert response.status_code == 200  # Already waiting: nothing changes.
    other = sign_event(member_key, 1, "quiz at 10", created_at=now + 180)
    response = schedule(client, member_key, other, supersedes=old["id"])
    assert response.status_code == 409
    assert release(app, now + 3600) == 1
    assert store.has_event(new["id"]) and not store.has_event(old["id"])


def test_api_checks_who_is_scheduling(client, store, member_key, new_key):
    now = int(time.time())
    event = sign_event(member_key, 1, "x", created_at=now + 60)
    body = {"event": event}
    assert client.post("/api/scheduled", json=body).status_code == 401
    bad_auth = {"Authorization": "Nostr invalid"}
    assert client.post("/api/scheduled", json=body, headers=bad_auth).status_code == 401
    # Signed in as someone else than the post's author.
    assert schedule(client, new_key(), event).status_code == 403
    outsider = new_key()
    response = schedule(client, outsider, sign_event(outsider, 1, "x", created_at=now + 60))
    assert response.status_code == 403
    assert response.json() == {"error": "only members can schedule posts"}
    assert store.scheduled_for_author(public_key(outsider)) == []


def test_api_checks_the_post(client, settings, member_key):
    now = int(time.time())
    tampered = sign_event(member_key, 1, "signed", created_at=now + 60)
    tampered["content"] = "changed"
    assert schedule(client, member_key, tampered).status_code == 400
    reaction = sign_event(member_key, 7, "+", created_at=now + 60)
    assert "kind 1" in schedule(client, member_key, reaction).json()["error"]
    past = sign_event(member_key, 1, "past", created_at=now - 60)
    assert "created_at" in schedule(client, member_key, past).json()["error"]
    for body in ({}, {"event": tampered}, {"event": tampered, "publish_at": now + 60}):
        headers = {"Authorization": auth_header(member_key, URL)}
        assert client.post("/api/scheduled", json=body, headers=headers).status_code == 400
    event = sign_event(member_key, 1, "fine", created_at=now + 60)
    response = schedule(client, member_key, event, supersedes="not an id")
    assert response.status_code == 400
    settings.max_message_bytes = 200
    big = sign_event(member_key, 1, "x" * 500, created_at=now + 60)
    assert schedule(client, member_key, big).status_code == 413


def test_release_time_cannot_be_overridden_by_request_body(client, member_key):
    event = sign_event(member_key, 1, "signed for 8", created_at=int(time.time()) + 60)
    response = client.post(
        "/api/scheduled",
        json={"event": event, "publish_at": event["created_at"] + 3600},
        headers={"Authorization": auth_header(member_key, URL)},
    )
    assert response.status_code == 400
    assert "event's created_at" in response.json()["error"]


def test_api_limits_how_far_ahead_and_how_many(client, settings, member_key):
    settings.scheduled_max_horizon_seconds = 3600
    settings.scheduled_max_pending_per_author = 1
    now = int(time.time())
    too_far = sign_event(member_key, 1, "too far", created_at=now)
    assert schedule(client, member_key, too_far).status_code == 400
    past = sign_event(member_key, 1, "in the past", created_at=now - 60)
    assert schedule(client, member_key, past).status_code == 400
    first = sign_event(member_key, 1, "first", created_at=now + 100)
    assert schedule(client, member_key, first).status_code == 201
    second = sign_event(member_key, 1, "second", created_at=now + 200)
    response = schedule(client, member_key, second)
    assert response.status_code == 409
    assert "at most 1" in response.json()["error"]


def test_default_limits():
    from chaupal.config import Settings

    settings = Settings()
    assert settings.scheduled_max_horizon_seconds == 30 * 24 * 60 * 60
    assert settings.scheduled_max_pending_per_author == 50


class _NoWake:
    def wake(self) -> None:
        pass
