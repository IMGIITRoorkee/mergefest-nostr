"""Nostr events: working out their id, checking their signature, and signing new ones.

An event is a JSON object like this (NIP-01):

    {"id": "...", "pubkey": "...", "created_at": 1765000000, "kind": 1,
     "tags": [["t", "quiz"]], "content": "Quiz at 6 pm", "sig": "..."}

`id` is the SHA-256 hash of the event's contents, and `sig` is a Schnorr signature
of `id` made with the private key that belongs to `pubkey`.
"""

import hashlib
import json
import re
import time

from coincurve import PrivateKey, PublicKeyXOnly

REPOST_KIND = 6
FIELDS = {"id", "pubkey", "created_at", "kind", "tags", "content", "sig"}
# The range SQLite can store. Bigger numbers can't be saved or compared in a query.
MIN_INT = -(2**63)
MAX_INT = 2**63 - 1
HEX_64 = re.compile(r"^[0-9a-f]{64}$")
HEX_128 = re.compile(r"^[0-9a-f]{128}$")
EXPIRATION_INT = re.compile(r"^-?[0-9]+$")


def event_id(pubkey: str, created_at: int, kind: int, tags: list, content: str) -> str:
    """The id NIP-01 defines: the hash of the event serialised in one exact way."""
    serialized = json.dumps(
        [0, pubkey, created_at, kind, tags, content],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def is_int(value: object) -> bool:
    # bool is a kind of int in Python, so rule it out.
    return isinstance(value, int) and not isinstance(value, bool)


def fits_sqlite(value: int) -> bool:
    return MIN_INT <= value <= MAX_INT


def is_text(value: object) -> bool:
    """A string that can be written as UTF-8. JSON can carry half of an emoji ("\\ud800"),
    which Python reads fine but can't save, hash or send back."""
    if not isinstance(value, str):
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def check_event(event: object, max_future_seconds: int = 15 * 60) -> str | None:
    """Return None if the event is valid, or a short reason why it isn't."""
    if not isinstance(event, dict):
        return "event must be an object"
    if set(event) != FIELDS:
        return "event must have exactly these fields: " + ", ".join(sorted(FIELDS))

    if not isinstance(event["id"], str) or not HEX_64.match(event["id"]):
        return "id must be 64 lowercase hex characters"
    if not isinstance(event["pubkey"], str) or not HEX_64.match(event["pubkey"]):
        return "pubkey must be 64 lowercase hex characters"
    if not isinstance(event["sig"], str) or not HEX_128.match(event["sig"]):
        return "sig must be 128 lowercase hex characters"
    for field in ("created_at", "kind"):
        if not is_int(event[field]):
            return f"{field} must be a whole number"
        if not fits_sqlite(event[field]):
            return f"{field} is too far from 0"
    if not 0 <= event["kind"] <= 65535:
        return "kind must be between 0 and 65535"
    if not isinstance(event["content"], str):
        return "content must be a string"
    if not is_text(event["content"]):
        return "content must be valid UTF-8 text"
    tags = event["tags"]
    if not isinstance(tags, list) or not all(
        isinstance(tag, list) and all(isinstance(item, str) for item in tag) for tag in tags
    ):
        return "tags must be a list of lists of strings"
    if not all(is_text(item) for tag in tags for item in tag):
        return "tags must be valid UTF-8 text"

    if event["created_at"] > time.time() + max_future_seconds:
        return "created_at is too far in the future"

    expected = event_id(event["pubkey"], event["created_at"], event["kind"], tags, event["content"])
    if event["id"] != expected:
        return "id does not match the event's contents"
    if not verify_signature(event["pubkey"], event["id"], event["sig"]):
        return "bad signature"
    if event["kind"] == REPOST_KIND:
        return _check_repost(event, max_future_seconds)
    return None


def carried_post(repost: dict) -> dict | None:
    """The copy of the post inside a repost, if its content is a JSON object."""
    try:
        post = json.loads(repost["content"])
    except (ValueError, RecursionError):
        return None
    return post if isinstance(post, dict) else None


def _check_repost(event: dict, max_future_seconds: int) -> str | None:
    """A repost names one post (NIP-18), and can only carry a genuine copy of that post.

    Deleting a post finds its reposts by that "e" tag, and trusts the copy's author.
    """
    targets = {tag[1] for tag in event["tags"] if len(tag) >= 2 and tag[0] == "e"}
    if len(targets) != 1 or not HEX_64.fullmatch(next(iter(targets))):
        return 'a repost must name one post in its "e" tag'
    if not event["content"]:
        return None
    post = carried_post(event)
    # Only kind 1 is carried, so this never checks a repost inside a repost.
    if post is None or post.get("kind") != 1 or post.get("id") not in targets:
        return 'a repost can only carry the post its "e" tag names'
    if check_event(post, max_future_seconds):
        return "the post inside the repost is not genuine"
    return None


def parse_expiration(event: dict) -> tuple[int | None, str | None]:
    """Return (timestamp, None) if an expiration tag is present, or (None, reason) if invalid."""
    for tag in event["tags"]:
        if tag and tag[0] == "expiration":
            if len(tag) < 2 or not EXPIRATION_INT.fullmatch(tag[1]):
                return None, "expiration must be a whole number"
            try:
                return int(tag[1]), None
            except ValueError:
                return None, "expiration is out of range"
    return None, None


def expiration_of(event: dict) -> int | None:
    """When the event stops being shown. A repost can't outlast the post it carries."""
    times = [parse_expiration(event)[0]]
    post = carried_post(event) if event["kind"] == REPOST_KIND else None
    if post is not None:
        try:
            times.append(parse_expiration(post)[0])
        except (KeyError, TypeError):
            # Not an event after all, so it has no expiry to take over.
            pass
    return min((time_ for time_ in times if time_ is not None), default=None)


def check_expiration(event: dict, now: float) -> str | None:
    _, problem = parse_expiration(event)
    expiration = expiration_of(event)
    if expiration is not None and expiration <= now:
        return "event has expired"
    return problem


def verify_signature(pubkey: str, id_: str, sig: str) -> bool:
    try:
        key = PublicKeyXOnly(bytes.fromhex(pubkey))
        return key.verify(bytes.fromhex(sig), bytes.fromhex(id_))
    except ValueError:
        # Not a point on the curve, so it can't be anyone's public key.
        return False


def public_key(secret_hex: str) -> str:
    return PrivateKey(bytes.fromhex(secret_hex)).public_key_xonly.format().hex()


def sign_event(
    secret_hex: str,
    kind: int,
    content: str,
    tags: list | None = None,
    created_at: int | None = None,
) -> dict:
    """Make a signed event. Used by the seed data and the tests."""
    tags = tags or []
    created_at = int(time.time()) if created_at is None else created_at
    secret = PrivateKey(bytes.fromhex(secret_hex))
    pubkey = secret.public_key_xonly.format().hex()
    id_ = event_id(pubkey, created_at, kind, tags, content)
    sig = secret.sign_schnorr(bytes.fromhex(id_)).hex()
    return {
        "id": id_,
        "pubkey": pubkey,
        "created_at": created_at,
        "kind": kind,
        "tags": tags,
        "content": content,
        "sig": sig,
    }
