"""NIP-01 conformance tests for every filter field, empty lists, limit, and ordering."""

from __future__ import annotations

import secrets
import time

from conformance.nostr import RelayClient, new_secret_key, public_key_of, sign_event
from conformance.spec import nip01


@nip01(127, 139, 143)
def test_filter_ids(relay: RelayClient, writer_key: str) -> None:
    e1 = sign_event(writer_key, 1, f"id-1-{secrets.token_hex(4)}")
    e2 = sign_event(writer_key, 1, f"id-2-{secrets.token_hex(4)}")
    assert relay.publish(e1)[0] is True
    assert relay.publish(e2)[0] is True

    got = relay.req("f-ids", {"ids": [e1["id"]]})
    assert [e["id"] for e in got] == [e1["id"]]


@nip01(128, 139, 143)
def test_filter_authors(relay: RelayClient, writer_key: str) -> None:
    tag = f"auth-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)
    other_pubkey = public_key_of(new_secret_key())
    event = sign_event(writer_key, 1, "author match", [["t", tag]])
    assert relay.publish(event)[0] is True

    assert [e["id"] for e in relay.req("f-auth-yes", {"authors": [pubkey], "#t": [tag]})] == [
        event["id"]
    ]
    assert relay.req("f-auth-no", {"authors": [other_pubkey], "#t": [tag]}) == []


@nip01(129, 139)
def test_filter_kinds(relay: RelayClient, writer_key: str) -> None:
    tag = f"kind-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)
    k1 = sign_event(writer_key, 1, "kind 1", [["t", tag]])
    k1111 = sign_event(writer_key, 1111, "kind 1111", [["t", tag]])
    assert relay.publish(k1)[0] is True
    assert relay.publish(k1111)[0] is True

    got = relay.req("f-kinds", {"authors": [pubkey], "kinds": [1111], "#t": [tag]})
    assert [e["id"] for e in got] == [k1111["id"]]


@nip01(84, 130, 139)
def test_filter_single_letter_tags_and_first_value_only(
    relay: RelayClient, writer_key: str
) -> None:
    ref_event = "1" * 64
    ref_pubkey = "2" * 64
    tag_val = f"tag-{secrets.token_hex(6)}"
    extra_val = f"extra-{secrets.token_hex(6)}"
    upper_val = f"upper-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)

    event = sign_event(
        writer_key,
        1,
        "tag test",
        tags=[["e", ref_event], ["p", ref_pubkey], ["t", tag_val, extra_val], ["L", upper_val]],
    )
    assert relay.publish(event)[0] is True

    assert [e["id"] for e in relay.req("f-e", {"authors": [pubkey], "#e": [ref_event]})] == [
        event["id"]
    ]
    assert [e["id"] for e in relay.req("f-p", {"authors": [pubkey], "#p": [ref_pubkey]})] == [
        event["id"]
    ]
    assert [e["id"] for e in relay.req("f-t", {"authors": [pubkey], "#t": [tag_val]})] == [
        event["id"]
    ]
    assert [e["id"] for e in relay.req("f-L", {"authors": [pubkey], "#L": [upper_val]})] == [
        event["id"]
    ]
    # Only the first value in a tag (tag[1]) is indexed.
    assert relay.req("f-extra", {"authors": [pubkey], "#t": [extra_val]}) == []


@nip01(131, 132, 145)
def test_filter_since_and_until_inclusive(relay: RelayClient, writer_key: str) -> None:
    tag = f"time-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)
    base = int(time.time()) - 100
    e_before = sign_event(writer_key, 1, "before", [["t", tag]], created_at=base - 1)
    e_exact = sign_event(writer_key, 1, "exact", [["t", tag]], created_at=base)
    e_after = sign_event(writer_key, 1, "after", [["t", tag]], created_at=base + 1)

    for ev in (e_before, e_exact, e_after):
        assert relay.publish(ev)[0] is True

    got = relay.req(
        "f-time",
        {"authors": [pubkey], "#t": [tag], "since": base, "until": base},
    )
    assert [e["id"] for e in got] == [e_exact["id"]]


@nip01(147, 149)
def test_filter_and_within_filter_or_across_filters(relay: RelayClient, writer_key: str) -> None:
    tag_a = f"logic-a-{secrets.token_hex(6)}"
    tag_b = f"logic-b-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)

    ea = sign_event(writer_key, 1, "a", [["t", tag_a]])
    eb = sign_event(writer_key, 1111, "b", [["t", tag_b]])
    assert relay.publish(ea)[0] is True
    assert relay.publish(eb)[0] is True

    # AND within one filter: kinds=[1] AND #t=[tag_b] matches neither.
    assert relay.req("f-and", {"authors": [pubkey], "kinds": [1], "#t": [tag_b]}) == []

    # OR across two filters: matches both ea and eb.
    got_or = relay.req(
        "f-or",
        {"authors": [pubkey], "kinds": [1], "#t": [tag_a]},
        {"authors": [pubkey], "kinds": [1111], "#t": [tag_b]},
    )
    assert {e["id"] for e in got_or} == {ea["id"], eb["id"]}


@nip01(141)
def test_empty_filter_lists_match_nothing(relay: RelayClient, writer_key: str) -> None:
    tag = f"empty-{secrets.token_hex(6)}"
    event = sign_event(writer_key, 1, "should not match empty list", [["t", tag]])
    assert relay.publish(event)[0] is True

    for empty_filter in (
        {"ids": []},
        {"authors": []},
        {"kinds": []},
        {"#t": []},
    ):
        assert relay.req("f-empty", empty_filter) == []


@nip01(151)
def test_ordering_newest_first_and_lowest_id_tiebreak(relay: RelayClient, writer_key: str) -> None:
    tag = f"order-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)
    base = int(time.time()) - 50

    older = sign_event(writer_key, 1, "older", [["t", tag]], created_at=base - 10)
    newer = sign_event(writer_key, 1, "newer", [["t", tag]], created_at=base)
    assert relay.publish(older)[0] is True
    assert relay.publish(newer)[0] is True

    ordered = relay.req("ord-time", {"authors": [pubkey], "#t": [tag]})
    assert [e["id"] for e in ordered] == [newer["id"], older["id"]]

    # Three events at the exact same created_at: tie-break must be lowest id first.
    tie_tag = f"tie-{secrets.token_hex(6)}"
    tie_ts = base - 5
    ties = [
        sign_event(writer_key, 1, f"tie-{i}-{secrets.token_hex(4)}", [["t", tie_tag]], tie_ts)
        for i in range(3)
    ]
    # Publish in reverse lexical id order so insertion order doesn't accidentally match.
    for ev in sorted(ties, key=lambda e: e["id"], reverse=True):
        assert relay.publish(ev)[0] is True

    expected_tie_ids = sorted(ev["id"] for ev in ties)
    got_all = relay.req("ord-tie-all", {"authors": [pubkey], "#t": [tie_tag]})
    assert [e["id"] for e in got_all] == expected_tie_ids

    got_two = relay.req("ord-tie-limit", {"authors": [pubkey], "#t": [tie_tag], "limit": 2})
    assert [e["id"] for e in got_two] == expected_tie_ids[:2]


@nip01(133, 151)
def test_limit_applies_only_to_initial_query(relay: RelayClient, writer_key: str) -> None:
    tag = f"limit-live-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)
    now = int(time.time())

    stored = [
        sign_event(writer_key, 1, f"stored-{i}", [["t", tag]], created_at=now - 10 + i)
        for i in range(3)
    ]
    for ev in stored:
        assert relay.publish(ev)[0] is True

    initial = relay.req("sub-lim", {"authors": [pubkey], "#t": [tag], "limit": 1})
    assert [e["id"] for e in initial] == [stored[-1]["id"]]

    # Publish 2 more live events: limit=1 MUST be ignored for subsequent live events.
    live = [
        sign_event(writer_key, 1, f"live-{i}", [["t", tag]], created_at=now + i) for i in range(2)
    ]
    for ev in live:
        assert relay.publish(ev)[0] is True

    got_live: list[str] = []
    while len(got_live) < 2:
        msg = relay.recv()
        if msg[0] == "EVENT" and msg[1] == "sub-lim":
            got_live.append(msg[2]["id"])

    assert got_live == [live[0]["id"], live[1]["id"]]


@nip01(133, 151, 153)
def test_limit_zero_streams_live_events(relay: RelayClient, writer_key: str) -> None:
    tag = f"limit-zero-{secrets.token_hex(6)}"
    pubkey = public_key_of(writer_key)

    stored = sign_event(writer_key, 1, "already stored", [["t", tag]])
    assert relay.publish(stored)[0] is True

    # limit=0 returns 0 stored events, sends EOSE, and stays open for live events.
    initial = relay.req("sub-zero", {"authors": [pubkey], "kinds": [1], "#t": [tag], "limit": 0})
    assert initial == []

    live = sign_event(writer_key, 1, "arrives after eose", [["t", tag]])
    assert relay.publish(live)[0] is True

    while True:
        msg = relay.recv()
        if msg[0] == "EVENT" and msg[1] == "sub-zero":
            assert msg[2]["id"] == live["id"]
            break
