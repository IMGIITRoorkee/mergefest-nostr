from hashlib import sha256

import pytest

from chaupal.negentropy import FRAME_SIZE, Negentropy
from chaupal.nip77 import MAX_ROUNDS


def compare(left, right):
    client, relay = Negentropy(left), Negentropy(right)
    frame = client.initiate()
    have, need = set(), set()
    size = 0
    for _ in range(MAX_ROUNDS):
        response, _, _ = relay.reconcile(frame)
        assert max(len(frame), len(response)) <= FRAME_SIZE
        size += 2 * (len(frame) + len(response))
        frame, extra, missing = client.reconcile(response)
        have.update(extra)
        need.update(missing)
        if frame is None:
            return have, need, size
    pytest.fail("reconciliation did not finish")


def test_javascript_reference_vectors():
    # hoytech/negentropy js/Negentropy.js at fe0bb8a, 32 tied IDs with a 31-byte prefix.
    records = [(1000, i.to_bytes(32, "big")) for i in range(32)]
    peer = Negentropy(records)
    digest = bytes.fromhex("610000017540d7bce6f95c4ff2f6758058e61820")
    assert peer.initiate() == digest
    assert peer.reconcile(b"\x61") == (None, set(), set())
    first_bucket = (
        bytes.fromhex("61876920")
        + records[2][1]
        + bytes.fromhex("014dc245d53d3204d29dfc5dc13dd0147b")
    )
    server = Negentropy(records)
    assert server.reconcile(first_bucket)[0] == b"\x61"
    assert server.reconcile(digest)[0] == b"\x61"
    assert server.reconcile(b"\x62")[0] == b"\x61"
    with pytest.raises(ValueError):
        peer.reconcile(b"\x62")


@pytest.mark.parametrize("size", [0, 1, 31, 32, 33, 2000])
def test_empty_peer_and_tied_timestamps(size):
    items = [(0, i.to_bytes(32, "big")) for i in range(size)]
    keys = {key for _, key in items}
    assert compare([], items)[:2] == (set(), keys)
    assert compare(items, [])[:2] == (keys, set())
    assert compare(items, items)[:2] == (set(), set())
    assert compare(items[::2], items[1::2])[:2] == (
        {key for _, key in items[::2]},
        {key for _, key in items[1::2]},
    )


def test_large_snapshots_with_100_different_ids():
    rows = [(i // 20, sha256(str(i).encode()).digest()) for i in range(50_050)]
    left = rows[:50_000]
    right = [row for i, row in enumerate(rows) if i % 1000 != 500]
    have, need, size = compare(left, right)
    assert have == {key for _, key in left[500::1000]}
    assert need == {key for _, key in rows[50_000:]}
    assert size < 50_000 * 32 // 4
    assert compare(left, left) == (set(), set(), 42)
    assert compare([], left)[:2] == (set(), {key for _, key in left})


@pytest.mark.parametrize(
    "bad",
    [
        "",
        "50",
        "6100",
        "610021",
        "61000003",
        "61000001ab",
        "6100000201",
        "6180000000",
        "61" + "ff" * 11,
        "61000000000000",
        "610201ff000101ee00",
    ],
)
def test_rejects_broken_frames(bad):
    with pytest.raises(ValueError):
        Negentropy([]).reconcile(bytes.fromhex(bad))
