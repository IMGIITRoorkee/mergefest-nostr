"""NIP-44 v2 payload encryption (secp256k1 ECDH + HKDF-SHA256 + ChaCha20 + HMAC-SHA256).

Uses coincurve's raw scalar multiplication (not ecdh(), which hashes with SHA-256) to
obtain the 32-byte shared x-coordinate required by NIP-44 v2.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import math
import os

from coincurve import PublicKey
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand

VERSION = 2
MIN_PLAINTEXT_SIZE = 1
MAX_PLAINTEXT_SIZE = 65535
MIN_PAYLOAD_B64_LEN = 132
MAX_PAYLOAD_B64_LEN = 87472
MIN_RAW_LEN = 99
MAX_RAW_LEN = 65603
SALT = b"nip44-v2"


def get_conversation_key(privkey_hex: str, pubkey_hex: str) -> bytes:
    """Derive the 32-byte NIP-44 v2 conversation key between a secret key and an x-only pubkey."""
    priv_bytes = bytes.fromhex(privkey_hex)
    pub_bytes = bytes.fromhex(pubkey_hex)
    if len(priv_bytes) != 32 or len(pub_bytes) != 32:
        raise ValueError("keys must be 32-byte hex strings")
    # Lift x-only pubkey to even-y compressed point; scalar multiply gives raw shared point.
    shared_point = PublicKey(b"\x02" + pub_bytes).multiply(priv_bytes)
    shared_x = shared_point.format(compressed=True)[1:33]
    return hmac.new(SALT, shared_x, hashlib.sha256).digest()


def get_message_keys(conversation_key: bytes, nonce: bytes) -> tuple[bytes, bytes, bytes]:
    """Expand conversation_key and 32-byte nonce into (chacha_key, chacha_nonce, hmac_key)."""
    if len(conversation_key) != 32:
        raise ValueError("invalid conversation_key length")
    if len(nonce) != 32:
        raise ValueError("invalid nonce length")
    okm = HKDFExpand(algorithm=hashes.SHA256(), length=76, info=nonce).derive(conversation_key)
    return okm[0:32], okm[32:44], okm[44:76]


def calc_padded_len(unpadded_len: int) -> int:
    """Return the NIP-44 v2 padded byte length for a plaintext of `unpadded_len` bytes."""
    if not (MIN_PLAINTEXT_SIZE <= unpadded_len <= MAX_PLAINTEXT_SIZE):
        raise ValueError("invalid plaintext length")
    if unpadded_len <= 32:
        return 32
    next_power = 1 << (int(math.floor(math.log2(unpadded_len - 1))) + 1)
    chunk = 32 if next_power <= 256 else next_power // 8
    return chunk * (((unpadded_len - 1) // chunk) + 1)


def pad(plaintext: str) -> bytes:
    """Prefix UTF-8 plaintext with 2-byte big-endian length and zero-pad to NIP-44 v2 length."""
    raw = plaintext.encode("utf-8")
    unpadded_len = len(raw)
    if not (MIN_PLAINTEXT_SIZE <= unpadded_len <= MAX_PLAINTEXT_SIZE):
        raise ValueError("invalid plaintext length")
    padded_len = calc_padded_len(unpadded_len)
    return unpadded_len.to_bytes(2, "big") + raw + bytes(padded_len - unpadded_len)


def unpad(padded: bytes) -> str:
    """Validate NIP-44 v2 length prefix and zero-padding and return the UTF-8 plaintext."""
    if len(padded) < 2:
        raise ValueError("invalid padded length")
    unpadded_len = int.from_bytes(padded[0:2], "big")
    if not (MIN_PLAINTEXT_SIZE <= unpadded_len <= MAX_PLAINTEXT_SIZE):
        raise ValueError("invalid unpadded length")
    expected_len = 2 + calc_padded_len(unpadded_len)
    if len(padded) != expected_len:
        raise ValueError("invalid padding length")
    if any(b != 0 for b in padded[2 + unpadded_len :]):
        raise ValueError("non-zero padding")
    return padded[2 : 2 + unpadded_len].decode("utf-8")


def _chacha20(key: bytes, nonce12: bytes, data: bytes) -> bytes:
    # cryptography's ChaCha20 takes a 16-byte nonce: 4-byte LE counter (0) + 12-byte IETF nonce.
    cipher = Cipher(algorithms.ChaCha20(key, b"\x00\x00\x00\x00" + nonce12), mode=None)
    encryptor = cipher.encryptor()
    return encryptor.update(data) + encryptor.finalize()


def encrypt(plaintext: str, conversation_key: bytes, nonce: bytes | None = None) -> str:
    """Encrypt `plaintext` into a NIP-44 v2 base64 payload."""
    if nonce is None:
        nonce = os.urandom(32)
    chacha_key, chacha_nonce, hmac_key = get_message_keys(conversation_key, nonce)
    padded = pad(plaintext)
    ciphertext = _chacha20(chacha_key, chacha_nonce, padded)
    mac = hmac.new(hmac_key, nonce + ciphertext, hashlib.sha256).digest()
    raw = bytes([VERSION]) + nonce + ciphertext + mac
    return base64.b64encode(raw).decode("ascii")


def decrypt(payload: str, conversation_key: bytes) -> str:
    """Decrypt and authenticate a NIP-44 v2 base64 payload."""
    if not payload or payload[0] == "#":
        raise ValueError("unsupported encryption version")
    if not (MIN_PAYLOAD_B64_LEN <= len(payload) <= MAX_PAYLOAD_B64_LEN):
        raise ValueError("invalid payload size")
    try:
        raw = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("invalid base64 payload") from exc
    if not (MIN_RAW_LEN <= len(raw) <= MAX_RAW_LEN):
        raise ValueError("invalid decoded payload size")
    if raw[0] != VERSION:
        raise ValueError(f"unknown version {raw[0]}")

    nonce = raw[1:33]
    ciphertext = raw[33:-32]
    mac = raw[-32:]

    chacha_key, chacha_nonce, hmac_key = get_message_keys(conversation_key, nonce)
    expected_mac = hmac.new(hmac_key, nonce + ciphertext, hashlib.sha256).digest()
    if not hmac.compare_digest(mac, expected_mac):
        raise ValueError("invalid MAC")

    padded = _chacha20(chacha_key, chacha_nonce, ciphertext)
    return unpad(padded)
