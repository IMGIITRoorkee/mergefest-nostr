"""Proving you hold a key when calling the HTTP API (NIP-98).

The client signs a small event of kind 27235 that names the URL and method it is calling,
and sends it base64-encoded in the header:

    Authorization: Nostr <base64 of the signed event>

If the signature checks out, the request really comes from that key.
"""

import base64
import binascii
import hashlib
import json
import time
from urllib.parse import urlparse

from .events import check_event

HTTP_AUTH_KIND = 27235
# How old (or how far ahead) the signed event may be.
MAX_AGE_SECONDS = 60


def pubkey_from_header(
    header: str | None, url: str, method: str, *, exact_url: bool = False, body: bytes | None = None
) -> tuple[str | None, str]:
    """Return (pubkey, "") if the header proves a key, or (None, reason) if it doesn't."""
    if not header or not header.startswith("Nostr "):
        return None, "missing 'Authorization: Nostr ...' header"
    try:
        event = json.loads(base64.b64decode(header[len("Nostr ") :], validate=True))
    except (binascii.Error, ValueError):
        return None, "the Authorization header is not base64 JSON"
    except RecursionError:
        return None, "the Authorization header is nested too deeply"

    problem = check_event(event)
    if problem:
        return None, problem
    if event["kind"] != HTTP_AUTH_KIND:
        return None, f"the signed event must be kind {HTTP_AUTH_KIND}"
    if abs(time.time() - event["created_at"]) > MAX_AGE_SECONDS:
        return None, "the signed event is too old"

    tags = {tag[0]: tag[1] for tag in event["tags"] if len(tag) >= 2}
    signed_url = tags.get("u", "")
    # Admin requests bind the whole URL. Keep join compatible with host-rewriting proxies.
    if not exact_url:
        try:
            signed_url = urlparse(signed_url).path
            url = urlparse(url).path
        except ValueError:
            return None, "invalid signed URL"
    if signed_url != url:
        return None, "the signed event is for a different URL"
    if tags.get("method", "").upper() != method.upper():
        return None, "the signed event is for a different method"
    if body is not None and tags.get("payload") != hashlib.sha256(body).hexdigest():
        return None, "the signed event is for a different body"
    return event["pubkey"], ""
