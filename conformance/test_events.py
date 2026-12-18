"""NIP-01 conformance tests for EVENT validation, OK responses, and serialization."""

from __future__ import annotations

import secrets
import time

from conformance.nostr import RelayClient, assert_valid_ok, compute_event_id, sign_event
from conformance.spec import nip01


@nip01(19, 168)
def test_valid_event_accepted(relay: RelayClient, writer_key: str) -> None:
    event = sign_event(writer_key, 1, f"valid event {secrets.token_hex(4)}")
    accepted, message = relay.publish(event)
    assert accepted is True
    assert isinstance(message, str)


@nip01(168, 171)
def test_duplicate_event_ok(relay: RelayClient, writer_key: str) -> None:
    event = sign_event(writer_key, 1, f"duplicate event {secrets.token_hex(4)}")
    accepted, _ = relay.publish(event)
    assert accepted is True

    relay.send_json(["EVENT", event])
    while True:
        msg = relay.recv()
        if msg[0] == "OK" and len(msg) >= 2 and msg[1] == event["id"]:
            accepted_again, reason = assert_valid_ok(msg, event["id"])
            assert isinstance(accepted_again, bool)
            if not accepted_again:
                assert reason.startswith("duplicate:"), (
                    f"duplicate rejection must use 'duplicate:' prefix, got {reason!r}"
                )
            return


@nip01(32, 168, 185)
def test_invalid_event_id_rejected(relay: RelayClient, writer_key: str) -> None:
    event = sign_event(writer_key, 1, "tampered id")
    wrong_id = "0" * 64 if event["id"] != "0" * 64 else "1" * 64
    event["id"] = wrong_id

    accepted, reason = relay.publish(event)
    assert accepted is False
    assert ":" in reason


@nip01(13, 28, 168, 185)
def test_invalid_signature_rejected(relay: RelayClient, writer_key: str) -> None:
    event = sign_event(writer_key, 1, "tampered sig")
    last_char = "0" if event["sig"][-1] != "0" else "1"
    event["sig"] = event["sig"][:-1] + last_char

    accepted, reason = relay.publish(event)
    assert accepted is False
    assert ":" in reason


@nip01(19, 22, 168, 185)
def test_invalid_kind_type_rejected(relay: RelayClient, writer_key: str) -> None:
    event = sign_event(writer_key, 1, "bad kind")
    event["kind"] = "1"  # type: ignore[assignment]
    event["id"] = compute_event_id(
        event["pubkey"],
        event["created_at"],
        1,
        event["tags"],
        event["content"],
    )

    relay.send_json(["EVENT", event])
    notices: list[list] = []
    while True:
        try:
            msg = relay.recv(timeout=1.5)
        except TimeoutError as exc:
            if notices:
                raise AssertionError(
                    f"relay sent NOTICE instead of OK for invalid EVENT: {notices!r}"
                ) from exc
            raise
        if msg[0] == "OK" and len(msg) >= 2 and msg[1] == event["id"]:
            accepted, reason = assert_valid_ok(msg, event["id"])
            assert accepted is False
            assert ":" in reason
            return
        if msg[0] == "NOTICE":
            notices.append(msg)


@nip01(45, 46, 48, 49, 50, 51, 52, 53, 54, 55)
def test_unusual_characters_round_trip(relay: RelayClient, writer_key: str) -> None:
    tag = f"chars-{secrets.token_hex(6)}"
    content = 'Line1\nLine2\r\n\t"quoted" \\backslash\\ \bform\f — चौपाल 🚀 café'
    event = sign_event(
        writer_key,
        1,
        content,
        tags=[["t", tag]],
        created_at=int(time.time()),
    )
    accepted, _ = relay.publish(event)
    assert accepted is True

    events = relay.req("chars", {"ids": [event["id"]]})
    assert len(events) == 1
    assert events[0] == event
