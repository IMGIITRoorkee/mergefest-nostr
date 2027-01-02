"""Tests for NIP-44 v2 encryption against official test vectors."""

import base64
import secrets

import pytest

from chaupal.events import public_key
from chaupal.nip44 import (
    calc_padded_len,
    decrypt,
    encrypt,
    get_conversation_key,
    get_message_keys,
)

SEC1 = "0000000000000000000000000000000000000000000000000000000000000001"
SEC2 = "0000000000000000000000000000000000000000000000000000000000000002"


def test_conversation_key_official_vector():
    pub1 = public_key(SEC1)
    pub2 = public_key(SEC2)
    expected = "c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d"
    assert get_conversation_key(SEC1, pub2).hex() == expected
    assert get_conversation_key(SEC2, pub1).hex() == expected


@pytest.mark.parametrize(
    ("unpadded", "padded"),
    [
        (1, 32),
        (16, 32),
        (32, 32),
        (33, 64),
        (37, 64),
        (45, 64),
        (49, 64),
        (64, 64),
        (65, 96),
        (100, 128),
        (200, 224),
        (250, 256),
        (320, 320),
        (384, 384),
        (400, 448),
        (500, 512),
        (512, 512),
        (515, 640),
        (1020, 1024),
        (65535, 65536),
    ],
)
def test_calc_padded_len_vectors(unpadded: int, padded: int):
    assert calc_padded_len(unpadded) == padded


def test_encrypt_decrypt_official_vector():
    conv = get_conversation_key(SEC1, public_key(SEC2))
    nonce = bytes.fromhex("0000000000000000000000000000000000000000000000000000000000000001")
    expected_payload = (
        "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAj"
        "D35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb"
    )
    payload = encrypt("a", conv, nonce=nonce)
    assert payload == expected_payload
    assert decrypt(expected_payload, conv) == "a"


def test_roundtrip_random_keys_and_unicode():
    sk_a = secrets.token_hex(32)
    sk_b = secrets.token_hex(32)
    conv_ab = get_conversation_key(sk_a, public_key(sk_b))
    conv_ba = get_conversation_key(sk_b, public_key(sk_a))
    assert conv_ab == conv_ba

    msg = "Hello Chaupal! Meeting at 6 pm ? robotics club"
    payload = encrypt(msg, conv_ab)
    assert decrypt(payload, conv_ba) == msg


def test_rejects_bad_mac_version_and_empty():
    conv = get_conversation_key(SEC1, public_key(SEC2))
    payload = encrypt("secret message", conv)
    raw = bytearray(base64.b64decode(payload))

    # Flip one bit in MAC
    tampered_mac = bytearray(raw)
    tampered_mac[-1] ^= 0x01
    with pytest.raises(ValueError, match="MAC"):
        decrypt(base64.b64encode(tampered_mac).decode("ascii"), conv)

    # Wrong version byte
    bad_ver = bytearray(raw)
    bad_ver[0] = 1
    with pytest.raises(ValueError, match="version"):
        decrypt(base64.b64encode(bad_ver).decode("ascii"), conv)

    # Future '#' prefix
    with pytest.raises(ValueError, match="version"):
        decrypt("#" + payload, conv)

    # Empty plaintext
    with pytest.raises(ValueError, match="length"):
        encrypt("", conv)

    # Message key length check
    with pytest.raises(ValueError):
        get_message_keys(b"short", b"\x00" * 32)
