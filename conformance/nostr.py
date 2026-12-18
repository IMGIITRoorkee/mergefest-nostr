"""Minimal Nostr event signing, NIP-98 auth, and WebSocket client helpers."""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import time
from collections import deque
from dataclasses import dataclass, field

from coincurve import PrivateKey
from websockets.sync.client import ClientConnection, connect

BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

STANDARD_PREFIXES = frozenset(
    {
        "duplicate",
        "pow",
        "blocked",
        "rate-limited",
        "invalid",
        "restricted",
        "mute",
        "error",
    }
)

POLICY_REFUSAL_PREFIXES = frozenset(
    {
        "restricted",
        "blocked",
        "pow",
        "rate-limited",
        "auth-required",
        "mute",
    }
)


def parse_secret_key(raw: str) -> str:
    """Accept either 64-char hex secret key or an nsec1... bech32 string."""
    value = raw.strip()
    if len(value) == 64:
        bytes.fromhex(value)
        return value.lower()
    if value.lower().startswith("nsec1"):
        return _decode_nsec(value.lower())
    raise ValueError("secret key must be 64-char hex or nsec1...")


def _decode_nsec(nsec: str) -> str:
    hrp, sep, data_part = nsec.partition("1")
    if hrp != "nsec" or not sep or len(data_part) < 6:
        raise ValueError("invalid nsec string")
    values = [BECH32_CHARSET.index(c) for c in data_part]
    # Drop the 6-character checksum and convert 5-bit groups to 8-bit bytes.
    raw_bytes = _convert_bits(values[:-6], 5, 8, pad=False)
    if len(raw_bytes) != 32:
        raise ValueError("nsec payload must be 32 bytes")
    return bytes(raw_bytes).hex()


def _convert_bits(data: list[int], from_bits: int, to_bits: int, pad: bool = True) -> list[int]:
    acc = 0
    bits = 0
    ret: list[int] = []
    maxv = (1 << to_bits) - 1
    for value in data:
        acc = (acc << from_bits) | value
        bits += from_bits
        while bits >= to_bits:
            bits -= to_bits
            ret.append((acc >> bits) & maxv)
    if pad and bits:
        ret.append((acc << (to_bits - bits)) & maxv)
    elif bits >= from_bits or ((acc << (to_bits - bits)) & maxv):
        raise ValueError("invalid bech32 padding")
    return ret


def new_secret_key() -> str:
    return secrets.token_hex(32)


def public_key_of(secret_hex: str) -> str:
    return PrivateKey(bytes.fromhex(secret_hex)).public_key_xonly.format().hex()


def compute_event_id(
    pubkey: str, created_at: int, kind: int, tags: list[list[str]], content: str
) -> str:
    serialized = json.dumps(
        [0, pubkey, created_at, kind, tags, content],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def sign_event(
    secret_hex: str,
    kind: int,
    content: str,
    tags: list[list[str]] | None = None,
    created_at: int | None = None,
) -> dict:
    tags = tags if tags is not None else []
    created_at = int(time.time()) if created_at is None else created_at
    secret = PrivateKey(bytes.fromhex(secret_hex))
    pubkey = secret.public_key_xonly.format().hex()
    event_id = compute_event_id(pubkey, created_at, kind, tags, content)
    sig = secret.sign_schnorr(bytes.fromhex(event_id)).hex()
    return {
        "id": event_id,
        "pubkey": pubkey,
        "created_at": created_at,
        "kind": kind,
        "tags": tags,
        "content": content,
        "sig": sig,
    }


def nip98_auth_header(secret_hex: str, url: str, method: str = "POST") -> str:
    event = sign_event(secret_hex, 27235, "", [["u", url], ["method", method]])
    encoded = base64.b64encode(json.dumps(event).encode("utf-8")).decode("ascii")
    return f"Nostr {encoded}"


def message_prefix(message: str) -> str:
    if ":" not in message:
        return ""
    return message.split(":", 1)[0].strip().lower()


def assert_valid_ok(msg: object, expected_event_id: str) -> tuple[bool, str]:
    assert isinstance(msg, list), f"OK must be a JSON array, got {msg!r}"
    assert len(msg) >= 4, f"OK must have at least 4 elements, got {msg!r}"
    assert msg[0] == "OK", f"expected OK message, got {msg!r}"
    assert msg[1] == expected_event_id, f"OK id mismatch: {msg[1]!r} != {expected_event_id!r}"
    assert isinstance(msg[2], bool), f"OK 3rd element must be bool, got {msg[2]!r}"
    assert isinstance(msg[3], str), f"OK 4th element must be string, got {msg[3]!r}"
    if not msg[2]:
        prefix = message_prefix(msg[3])
        assert prefix in STANDARD_PREFIXES or (prefix and " " not in prefix), (
            f"rejected OK must start with '<prefix>: <message>', got {msg[3]!r}"
        )
    return msg[2], msg[3]


@dataclass
class RelayClient:
    """Synchronous WebSocket client that records exchanges for failure diagnostics."""

    url: str
    timeout: float = 5.0
    _ws: ClientConnection = field(init=False)
    _inbox: deque[list] = field(default_factory=deque)
    transcript: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._ws = connect(self.url, open_timeout=self.timeout, close_timeout=self.timeout)

    def close(self) -> None:
        self._ws.close()

    def send_raw(self, text: str) -> None:
        self.transcript.append(f"-> {text}")
        self._ws.send(text)

    def send_binary(self, data: bytes) -> None:
        self.transcript.append(f"-> <binary {len(data)} bytes>")
        self._ws.send(data)

    def send_json(self, payload: object) -> None:
        self.send_raw(json.dumps(payload, ensure_ascii=False))

    def _recv_wire(self, timeout: float | None = None) -> list:
        raw = self._ws.recv(timeout=self.timeout if timeout is None else timeout)
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        self.transcript.append(f"<- {raw}")
        parsed = json.loads(raw)
        assert isinstance(parsed, list), f"relay message must be JSON array: {raw!r}"
        return parsed

    def recv(self, timeout: float | None = None) -> list:
        if self._inbox:
            return self._inbox.popleft()
        return self._recv_wire(timeout=timeout)

    def publish(self, event: dict) -> tuple[bool, str]:
        self.send_json(["EVENT", event])
        deferred: list[list] = []
        try:
            while True:
                msg = self.recv()
                if msg[0] == "OK" and len(msg) >= 2 and msg[1] == event["id"]:
                    return assert_valid_ok(msg, event["id"])
                deferred.append(msg)
        finally:
            for item in reversed(deferred):
                self._inbox.appendleft(item)

    def req(self, sub_id: str, *filters: dict) -> list[dict]:
        """Send REQ and collect stored events until EOSE."""
        self.send_json(["REQ", sub_id, *filters])
        events: list[dict] = []
        deferred: list[list] = []
        try:
            while True:
                msg = self.recv()
                if msg[0] == "EVENT" and len(msg) == 3 and msg[1] == sub_id:
                    events.append(msg[2])
                elif msg[0] == "EOSE" and len(msg) == 2 and msg[1] == sub_id:
                    return events
                elif msg[0] == "CLOSED" and len(msg) >= 3 and msg[1] == sub_id:
                    raise AssertionError(f"relay closed subscription {sub_id!r}: {msg}")
                else:
                    deferred.append(msg)
        finally:
            for item in reversed(deferred):
                self._inbox.appendleft(item)

    def wait_eose(self, sub_id: str) -> list[list]:
        """Send nothing; wait until EOSE for sub_id, returning all frames seen."""
        seen: list[list] = []
        while True:
            msg = self.recv()
            seen.append(msg)
            if msg[0] == "EOSE" and len(msg) == 2 and msg[1] == sub_id:
                return seen
            if msg[0] == "CLOSED" and len(msg) >= 3 and msg[1] == sub_id:
                raise AssertionError(f"relay closed subscription {sub_id!r}: {msg}")

    def close_sub(self, sub_id: str) -> None:
        self.send_json(["CLOSE", sub_id])
