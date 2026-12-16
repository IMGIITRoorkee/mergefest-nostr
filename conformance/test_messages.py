"""NIP-01 conformance tests for malformed messages, sub_ids, replacing, and CLOSE."""

from __future__ import annotations

import secrets

from conformance.nostr import RelayClient, public_key_of, sign_event
from conformance.spec import nip01


@nip01(165)
def test_malformed_messages_do_not_break_connection(relay: RelayClient) -> None:
    malformed_text = [
        "not json at all",
        "{}",
        "[]",
        '["DANCE"]',
        '["REQ"]',
        '["REQ", "only-sub-id"]',
        '["CLOSE"]',
    ]
    for payload in malformed_text:
        relay.send_raw(payload)

    relay.send_binary(b'["REQ", "bin", {"limit": 0}]')

    # NIP-01 defines no rules for NOTICE, so we only require that the connection stays healthy
    # and answers a subsequent valid REQ with EOSE.
    relay.send_json(["REQ", "after-bad", {"kinds": [1], "limit": 0}])
    seen = relay.wait_eose("after-bad")
    assert seen[-1] == ["EOSE", "after-bad"]


@nip01(121, 180)
def test_invalid_subscription_id_not_fulfilled(relay: RelayClient) -> None:
    for bad_sub in ("", "x" * 65):
        relay.send_json(["REQ", bad_sub, {"kinds": [1], "limit": 0}])
        msg = relay.recv()
        assert msg[0] in ("CLOSED", "NOTICE"), f"unexpected response to bad sub_id: {msg!r}"
        assert msg[0] != "EOSE"

    # Connection must remain usable afterwards.
    assert relay.req("valid-sub", {"kinds": [1], "limit": 0}) == []


@nip01(121, 167)
def test_subscription_ids_isolated_per_connection(relay_url: str, writer_key: str) -> None:
    tag_a = f"iso-a-{secrets.token_hex(6)}"
    tag_b = f"iso-b-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)

    ws1 = RelayClient(relay_url)
    ws2 = RelayClient(relay_url)
    try:
        assert ws1.req("shared-id", {"authors": [pubkey], "kinds": [1], "#t": [tag_a]}) == []
        assert ws2.req("shared-id", {"authors": [pubkey], "kinds": [1], "#t": [tag_b]}) == []

        event_a = sign_event(writer_key, 1, "for ws1", [["t", tag_a]])
        event_b = sign_event(writer_key, 1, "for ws2", [["t", tag_b]])
        assert ws1.publish(event_a)[0] is True
        assert ws1.publish(event_b)[0] is True

        ws1_event = ws1.recv()
        assert ws1_event[0] == "EVENT" and ws1_event[1] == "shared-id"
        assert ws1_event[2]["id"] == event_a["id"]

        ws2_event = ws2.recv()
        assert ws2_event[0] == "EVENT" and ws2_event[1] == "shared-id"
        assert ws2_event[2]["id"] == event_b["id"]

        # Sentinel EOSE ensures event_b did not leak into ws1's "shared-id".
        ws1.send_json(["REQ", "sentinel", {"kinds": [9999], "limit": 0}])
        seen = ws1.wait_eose("sentinel")
        assert not any(f[0] == "EVENT" and f[1] == "shared-id" for f in seen)
    finally:
        ws1.close()
        ws2.close()


@nip01(137)
def test_replace_subscription_replaces_old_filter(relay: RelayClient, writer_key: str) -> None:
    tag_old = f"rep-old-{secrets.token_hex(6)}"
    tag_new = f"rep-new-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)

    assert relay.req("sub-replace", {"authors": [pubkey], "kinds": [1], "#t": [tag_old]}) == []
    assert relay.req("sub-replace", {"authors": [pubkey], "kinds": [1], "#t": [tag_new]}) == []

    old_event = sign_event(writer_key, 1, "old filter", [["t", tag_old]])
    new_event = sign_event(writer_key, 1, "new filter", [["t", tag_new]])
    assert relay.publish(old_event)[0] is True
    assert relay.publish(new_event)[0] is True

    # We must receive new_event on sub-replace and never old_event.
    received_ids: list[str] = []
    while True:
        msg = relay.recv()
        if msg[0] == "EVENT" and msg[1] == "sub-replace":
            received_ids.append(msg[2]["id"])
            if msg[2]["id"] == new_event["id"]:
                break

    relay.send_json(["REQ", "sentinel", {"kinds": [9999], "limit": 0}])
    seen = relay.wait_eose("sentinel")
    for frame in seen:
        if frame[0] == "EVENT" and frame[1] == "sub-replace":
            received_ids.append(frame[2]["id"])

    assert received_ids == [new_event["id"]]


@nip01(137, 167)
def test_close_stops_subscription(relay: RelayClient, writer_key: str) -> None:
    tag = f"close-{secrets.token_hex(6)}"
    filt = {"authors": [public_key_of(writer_key)], "kinds": [1], "#t": [tag]}

    # Keep a second subscription open with the same filter so we know when the event is
    # broadcast, then do the sentinel EOSE check without relying on sleep.
    assert relay.req("sub-closed", filt) == []
    assert relay.req("sub-watch", filt) == []

    relay.close_sub("sub-closed")

    event = sign_event(writer_key, 1, "after close", [["t", tag]])
    relay.send_json(["EVENT", event])

    stray_closed_events: list[list] = []
    got_ok = False
    got_watch = False
    while not (got_ok and got_watch):
        msg = relay.recv()
        if msg[0] == "OK" and len(msg) >= 2 and msg[1] == event["id"]:
            assert msg[2] is True
            got_ok = True
        elif msg[0] == "EVENT" and len(msg) == 3 and msg[1] == "sub-watch":
            assert msg[2]["id"] == event["id"]
            got_watch = True
        elif msg[0] == "EVENT" and len(msg) == 3 and msg[1] == "sub-closed":
            stray_closed_events.append(msg)

    relay.send_json(["REQ", "sub-sentinel", {"kinds": [9999], "limit": 0}])
    seen = relay.wait_eose("sub-sentinel")
    for frame in seen:
        if frame[0] == "EVENT" and len(frame) == 3 and frame[1] == "sub-closed":
            stray_closed_events.append(frame)

    assert stray_closed_events == [], f"received events after CLOSE: {stray_closed_events!r}"
