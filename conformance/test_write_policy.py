"""NIP-01 conformance check for write-policy OK responses on an unregistered key."""

from __future__ import annotations

import secrets

from conformance.nostr import RelayClient, new_secret_key, sign_event
from conformance.spec import nip01


@nip01(168, 172, 173, 174, 176, 177, 178, 185)
def test_unregistered_key_ok_response_format(relay: RelayClient) -> None:
    # A fresh key may be accepted (open relay) or refused (restricted/pow/blocked relay),
    # but either way the OK frame must follow NIP-01's format and prefix rules.
    random_key = new_secret_key()
    event = sign_event(random_key, 1, f"unregistered write {secrets.token_hex(4)}")
    accepted, message = relay.publish(event)
    assert isinstance(accepted, bool)
    assert isinstance(message, str)
    if not accepted:
        assert ":" in message, f"rejected OK must use '<prefix>: <message>', got {message!r}"
