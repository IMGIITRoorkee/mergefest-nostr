"""NIP-01 conformance tests for regular, replaceable, ephemeral, and addressable kinds."""

from __future__ import annotations

import secrets
import time

from conformance.nostr import RelayClient, public_key_of, sign_event
from conformance.spec import nip01


@nip01(96)
def test_regular_kind_stored(relay: RelayClient, writer_key: str) -> None:
    tag = f"reg-{secrets.token_hex(6)}"
    now = int(time.time())
    first = sign_event(writer_key, 1, "regular 1", [["t", tag]], created_at=now - 2)
    second = sign_event(writer_key, 1, "regular 2", [["t", tag]], created_at=now - 1)
    assert relay.publish(first)[0] is True
    assert relay.publish(second)[0] is True

    got = relay.req("regular", {"authors": [public_key_of(writer_key)], "kinds": [1], "#t": [tag]})
    assert {e["id"] for e in got} == {first["id"], second["id"]}


@nip01(97, 103)
def test_replaceable_kind_keeps_latest(relay: RelayClient, writer_key: str) -> None:
    now = int(time.time())
    pubkey = public_key_of(writer_key)
    older = sign_event(writer_key, 10000, f"old-{secrets.token_hex(4)}", created_at=now - 5)
    newer = sign_event(writer_key, 10000, f"new-{secrets.token_hex(4)}", created_at=now)
    assert relay.publish(older)[0] is True
    assert relay.publish(newer)[0] is True

    got = relay.req("repl", {"authors": [pubkey], "kinds": [10000]})
    assert [e["id"] for e in got] == [newer["id"]]


@nip01(97, 101, 103)
def test_replaceable_kind_tie_breaks_lowest_id(relay: RelayClient, writer_key: str) -> None:
    ts = int(time.time())
    pubkey = public_key_of(writer_key)
    a = sign_event(writer_key, 10002, f"tie-a-{secrets.token_hex(4)}", created_at=ts)
    b = sign_event(writer_key, 10002, f"tie-b-{secrets.token_hex(4)}", created_at=ts)
    low, high = (a, b) if a["id"] < b["id"] else (b, a)

    # Publish the higher id first, then the lower id; NIP-01 keeps the lowest lexical id.
    assert relay.publish(high)[0] is True
    assert relay.publish(low)[0] is True

    got = relay.req("repl-tie", {"authors": [pubkey], "kinds": [10002]})
    assert [e["id"] for e in got] == [low["id"]]


@nip01(98)
def test_ephemeral_kind_broadcast_not_stored(relay_url: str, writer_key: str) -> None:
    tag = f"eph-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)
    listener = RelayClient(relay_url)
    sender = RelayClient(relay_url)
    try:
        assert listener.req("eph-live", {"authors": [pubkey], "kinds": [20000], "#t": [tag]}) == []

        event = sign_event(writer_key, 20000, "ephemeral ping", [["t", tag]])
        assert sender.publish(event)[0] is True

        while True:
            msg = listener.recv()
            if msg[0] == "EVENT" and len(msg) == 3 and msg[1] == "eph-live":
                assert msg[2]["id"] == event["id"]
                break

        stored = listener.req("eph-stored", {"ids": [event["id"]]})
        assert stored == []
    finally:
        listener.close()
        sender.close()


@nip01(99)
def test_addressable_kind_keeps_latest_per_d_tag(relay: RelayClient, writer_key: str) -> None:
    now = int(time.time())
    pubkey = public_key_of(writer_key)
    d_one = f"d1-{secrets.token_hex(4)}"
    d_two = f"d2-{secrets.token_hex(4)}"

    old_d1 = sign_event(writer_key, 30000, "v1", [["d", d_one]], created_at=now - 5)
    new_d1 = sign_event(writer_key, 30000, "v2", [["d", d_one]], created_at=now)
    other_d2 = sign_event(writer_key, 30000, "other", [["d", d_two]], created_at=now - 2)

    assert relay.publish(old_d1)[0] is True
    assert relay.publish(new_d1)[0] is True
    assert relay.publish(other_d2)[0] is True

    got_d1 = relay.req("addr-1", {"authors": [pubkey], "kinds": [30000], "#d": [d_one]})
    assert [e["id"] for e in got_d1] == [new_d1["id"]]

    got_d2 = relay.req("addr-2", {"authors": [pubkey], "kinds": [30000], "#d": [d_two]})
    assert [e["id"] for e in got_d2] == [other_d2["id"]]
