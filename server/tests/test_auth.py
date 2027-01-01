import time

from chaupal.events import sign_event

URL = "wss://campus.example"


def auth(ws, key, challenge, url=URL, accepted=True, created_at: int | None = None):
    proof = sign_event(
        key,
        22242,
        "",
        [["challenge", challenge], ["relay", url]],
        created_at=created_at,
    )
    ws.send_json(["AUTH", proof])
    assert ws.receive_json()[:3] == ["OK", proof["id"], accepted]


def test_auth_disabled_without_public_url(client, member_key):
    with client.websocket_connect("/") as ws:
        auth(ws, member_key, "anything", accepted=False)


def test_socket_proof(client, settings, member_key, new_key):
    settings.public_url = URL
    with client.websocket_connect("/") as ws:
        kind, challenge = ws.receive_json()
        assert kind == "AUTH"
        auth(ws, member_key, "wrong", accepted=False)
        auth(ws, member_key, challenge, "wss://other.example", False)
        auth(ws, new_key(), challenge, accepted=False)
        auth(ws, member_key, challenge, URL + "/")


def test_stale_proof_rejected(client, settings, member_key):
    settings.public_url = URL
    with client.websocket_connect("/") as ws:
        kind, challenge = ws.receive_json()
        assert kind == "AUTH"
        auth(
            ws,
            member_key,
            challenge,
            created_at=int(time.time()) - 601,
            accepted=False,
        )
