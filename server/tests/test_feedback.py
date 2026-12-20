import json
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from chaupal.events import public_key, sign_event

WEB = Path(__file__).resolve().parents[2] / "web"
BASE = "/api/feedback"


def fixture(box="ab", count=0):
    return json.loads(
        subprocess.check_output(["node", "fixture.mjs", box, str(count)], cwd=WEB, timeout=180)
    )


def test_optional_worker(client, monkeypatch):
    monkeypatch.setenv("PATH", "")
    assert client.get(BASE).json() == []
    assert client.get("/api/members").status_code == 200


@pytest.mark.skipif(
    not (WEB / "public/proofs/16.zkey").exists(), reason="run node proofs.mjs in web"
)
def test_feedback(client, store, new_key, settings):
    def post(path, data):
        return client.post(BASE + "/" + path, json=data).status_code

    keys = sorted([new_key() for _ in range(5)], key=public_key)
    data = fixture()

    def enroll(key, index, previous=None):
        return sign_event(
            key, 28701, json.dumps(dict(commitment=data["members"][index], previous=previous))
        )

    assert post("register", enroll(new_key(), 0)) == 403
    for i, key in enumerate(keys):
        store.add_member(public_key(key), "user" + str(i), "club" if not i else "student")
        assert post("register", enroll(key, i)) == 200
    ids = [e["id"] for e in client.get(BASE + "/roster").json()]

    def opening(ids, question):
        return sign_event(
            keys[0],
            28702,
            json.dumps(
                dict(question=question, ids=ids, root=data["root"], closes=int(time.time()) + 600)
            ),
        )

    box = opening(ids, "Food?")
    other = opening(ids, "Rooms?")
    assert post("open", box) == 200
    assert post("open", other) == 200
    replacement = enroll(keys[0], 5, ids[0])
    assert post("register", replacement) == 200
    assert post("register", enroll(keys[0], 0)) == 409
    assert post("open", opening(ids + [replacement["id"]], "Both?")) == 409
    assert post("open", opening(ids, "Stale?")) == 409
    assert len(client.get(BASE + "/roster").json()) == 5
    listing = client.get(BASE).json()
    assert len(listing) == 2
    assert all(set(item) == {"id", "closed", "question"} for item in listing)
    assert client.get(BASE + "/boxes/missing").status_code == 404

    def detail(event):
        result = client.get(BASE + "/boxes/" + event["id"]).json()
        assert result["event"] == event
        return result

    assert detail(box)["roster"][0]["id"] == ids[0]
    proofs = fixture(box["id"], 5)["proofs"]
    second = fixture(other["id"], 1)["proofs"][0]
    assert second["nullifier"] != proofs[0]["nullifier"]

    def payload(i):
        return dict(box=box["id"], answer="answer " + str(i), proof=proofs[i])

    assert post("answer", dict(payload(0), answer="changed")) == 400
    assert post("answer", dict(payload(0), proof=second)) == 400
    assert post("answer", dict(payload(0), proof=dict(proofs[0], points=["1"] * 8))) == 403
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(lambda _: post("answer", payload(0)), range(2))) == [200, 409]
    for i in range(1, 5):
        assert post("answer", payload(i)) == 200
    assert post("answer", dict(payload(0), box=other["id"], proof=second)) == 200
    assert all(not b["answers"] for b in (detail(box), detail(other)))
    with store.db:
        store.db.execute("UPDATE boxes SET closes=0")
    assert sorted(len(b["answers"]) for b in (detail(box), detail(other))) == [0, 5]
    assert store.db.execute("SELECT count(*) FROM answers").fetchone()[0] == 5
    action = dict(box=box["id"], nullifier=proofs[0]["nullifier"], reason="spam")
    moderator = new_key()
    hide = sign_event(moderator, 28703, json.dumps(action))
    assert post("hide", hide) == 403
    settings.admins = frozenset([public_key(moderator)])
    assert post("hide", hide) == 200
    hidden = [a for b in (detail(box), detail(other)) for a in b["answers"] if a["moderation"]]
    assert hidden == [dict(proof=proofs[0], answer=None, moderation=hide)]
    assert all(public_key(k) not in json.dumps(hidden) for k in keys)


def test_no_access_metadata():
    import logging

    from chaupal.feedback import private_access

    for path in (BASE, BASE + "/answer", "/proofs/16.wasm", "/feedback"):
        record = logging.LogRecord("uvicorn.access", 20, "", 1, "127.0.0.1 GET %s", (path,), None)
        assert not private_access(record)


def test_fail_closed_without_node(client, store, new_key, monkeypatch):
    key = new_key()
    store.add_member(public_key(key), "clubhouse", "club")
    event = sign_event(key, 28701, json.dumps(dict(commitment="123")))
    assert client.post(BASE + "/register", json=event).status_code == 200
    monkeypatch.setenv("PATH", "")
    data = dict(question="Lunch?", closes=int(time.time()) + 600, ids=[event["id"]], root="123")
    response = client.post(BASE + "/open", json=sign_event(key, 28702, json.dumps(data)))
    assert response.status_code == 503
    assert client.get("/api/members").status_code == 200
