import time

import pytest

from chaupal.events import public_key, sign_event

START = int(time.time()) - 60
END = START + 3600
OPTIONS = [["option", "a", "A"], ["option", "b", "B"]]


def poll(key, options=OPTIONS, extra=None):
    return sign_event(key, 1068, "Lunch?", options + [["endsAt", str(END)]] + (extra or []), START)


def vote(key, event, *choices, at=START + 1):
    tags = [["e", event["id"]], *[["response", c] for c in choices]]
    return sign_event(key, 1018, "", tags, at)


def publish(ws, event, accepted=True):
    ws.send_json(["EVENT", event])
    result = ws.receive_json()
    assert result[:3] == ["OK", event["id"], accepted], result
    return result[3]


@pytest.mark.parametrize(
    "options,extra",
    [
        (OPTIONS[:1], []),
        ([["option", str(i), "X"] for i in range(11)], []),
        (OPTIONS * 2, []),
        (OPTIONS, [["polltype", "other"]]),
        (OPTIONS, [["endsAt", "bad"]]),
        ([OPTIONS[0], ["option", "b", " "]], []),
    ],
)
def test_bad_poll(client, member_key, options, extra):
    with client.websocket_connect("/") as ws:
        publish(ws, poll(member_key, options, extra), False)


def test_relay_deadline(client, member_key, new_key, monkeypatch):
    p = poll(member_key)
    v = vote(member_key, p, "a")
    with client.websocket_connect("/") as ws:
        assert "unknown" in publish(ws, v, False)
        publish(ws, p)
        publish(ws, vote(new_key(), p, "a"), False)
        publish(ws, vote(member_key, p, "missing", "b"), False)
        publish(ws, vote(member_key, p, "b", at=START - 1), False)
        ws.send_json(["REQ", "votes", {"kinds": [1018], "#e": [p["id"]], "limit": 0}])
        assert ws.receive_json() == ["EOSE", "votes"]
        publish(ws, v)
        assert ws.receive_json() == ["EVENT", "votes", v]
        monkeypatch.setattr(time, "time", lambda: END)
        assert "closed" in publish(ws, vote(member_key, p, "b", at=START + 2), False)
    assert client.get(f"/api/polls/{p['id']}/results").json()["counts"] == {"a": 1, "b": 0}


def test_complete_results(client, store, member_key, new_key):
    p = poll(member_key)
    store.add_event(p)
    for _ in range(501):
        store.add_event(vote(new_key(), p, "a", "b"))
    newer = vote(member_key, p, "b", at=START + 2)
    store.add_event(newer)
    store.add_event(vote(member_key, p, "a"))
    assert len(store.query([{"kinds": [1018]}], 500)) == 500
    url = f"/api/polls/{p['id']}/results"
    assert client.get(url, params={"pubkey": p["pubkey"]}).json() == {
        "counts": {"a": 501, "b": 1},
        "selected": ["b"],
        "voters": 502,
    }
    tie = vote(member_key, p, "a", at=START + 2)
    store.add_event(tie)
    assert client.get(url).json()["counts"]["b"] == int(newer["id"] < tie["id"])


def test_multiple(client, member_key):
    p = poll(member_key, extra=[["polltype", "multiplechoice"]])
    with client.websocket_connect("/") as ws:
        publish(ws, p)
        publish(ws, vote(member_key, p, "a", "a", "unknown", "b"))
    assert client.get(f"/api/polls/{p['id']}/results").json() == {
        "counts": {"a": 1, "b": 1},
        "selected": [],
        "voters": 1,
    }


def test_hinted_vote_counts_but_ambiguous_references_do_not(client, member_key):
    p = poll(member_key)
    ref = ["e", p["id"], "wss://relay.example"]
    with client.websocket_connect("/") as ws:
        publish(ws, p)
        for refs in [[], [["e"]], [ref, ["e", p["id"]]]]:
            publish(ws, sign_event(member_key, 1018, "", [*refs, ["response", "b"]]), False)
        publish(ws, sign_event(member_key, 1018, "", [ref, ["response", "a"]]))
    assert client.get(f"/api/polls/{p['id']}/results").json()["counts"] == {"a": 1, "b": 0}


def test_hidden_poll_refuses_votes_until_restored(client, store, member_key):
    p = poll(member_key)
    url = f"/api/polls/{p['id']}/results"
    v = vote(member_key, p, "b")
    with client.websocket_connect("/") as ws:
        publish(ws, p)
        assert store.set_hidden(p["id"], True)
        assert client.get(url).status_code == 404
        publish(ws, v, False)
        assert not store.has_event(v["id"])
        assert store.set_hidden(p["id"], False)
        publish(ws, v)
    assert client.get(url).json()["counts"]["b"] == 1


@pytest.mark.parametrize("closed", [False, True])
def test_votes_from_banned_keys_do_not_count(
    client, store, member_key, new_key, monkeypatch, closed
):
    p = poll(member_key)
    store.add_event(p)
    store.add_event(vote(member_key, p, "a"))
    banned, removed = new_key(), new_key()
    for handle, key in (("banned", banned), ("removed", removed)):
        store.add_member(public_key(key), handle)
        store.add_event(vote(key, p, "b"))
    if closed:
        monkeypatch.setattr(time, "time", lambda: END + 1)

    def results():
        params = {"pubkey": public_key(banned)}
        return client.get(f"/api/polls/{p['id']}/results", params=params).json()

    everyone = {"counts": {"a": 1, "b": 2}, "voters": 3, "selected": ["b"]}
    assert results() == everyone

    # Leaving is not a ban, so the vote of a removed member still counts.
    store.remove_member("removed")
    assert results() == everyone

    store.ban_member("banned")
    assert results() == {"counts": {"a": 1, "b": 1}, "voters": 2, "selected": []}

    # The vote was kept, so it counts again after an unban.
    store.unban_handle("banned")
    assert results() == everyone
