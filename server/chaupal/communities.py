"""NIP-72 moderated club communities: definitions (34550), posts (1111), and approvals (4550)."""

import json

from .events import HEX_64

COMMUNITY_KIND = 34550
COMMUNITY_POST_KIND = 1111
APPROVAL_KIND = 4550
COMMUNITY_ROLES = ("club", "bhawan", "department")


class PermissionError_(ValueError):
    """Raised when the signer is not authorized for a community action."""


def parse_community_address(address: object) -> tuple[str, str] | None:
    """Parse a NIP-72 community address '34550:<64-hex-pubkey>:<d>'."""
    if not isinstance(address, str):
        return None
    parts = address.split(":", 2)
    if len(parts) != 3:
        return None
    kind_text, pubkey, d = parts
    if kind_text != str(COMMUNITY_KIND):
        return None
    if not HEX_64.fullmatch(pubkey) or not d.strip():
        return None
    return pubkey, d


def first_tag(event: dict, name: str) -> str | None:
    for tag in event.get("tags", ()):
        if len(tag) >= 2 and tag[0] == name and isinstance(tag[1], str):
            return tag[1]
    return None


def moderators_of(community_event: dict) -> set[str]:
    """Return the set of valid 64-hex moderator pubkeys listed on a kind 34550 event."""
    mods: set[str] = set()
    for tag in community_event.get("tags", ()):
        if (
            len(tag) >= 4
            and tag[0] == "p"
            and tag[3] == "moderator"
            and isinstance(tag[1], str)
            and HEX_64.fullmatch(tag[1])
        ):
            mods.add(tag[1])
    return mods


def validate_community(event: dict) -> None:
    """Validate a kind 34550 community definition."""
    d = first_tag(event, "d")
    if not d or not d.strip():
        raise ValueError("community definition must have a non-empty d tag")


def validate_post(event: dict) -> None:
    """Validate a kind 1111 post if it targets a NIP-72 community."""
    a_root = first_tag(event, "A")
    if a_root is not None and a_root.startswith(f"{COMMUNITY_KIND}:"):
        if parse_community_address(a_root) is None:
            raise ValueError("community post has an invalid A tag")


def validate_approval(event: dict, store, *, check_state: bool) -> None:
    """Validate a kind 4550 approval event.

    Stateless tag and content checks always run. Stateful cross-event checks (verifying the
    signer is currently a moderator on the latest 34550 and that the target 1111 post exists,
    belongs to the same club, and matches the embedded JSON) run only for live client writes
    so out-of-order backup uploads succeed.
    """
    a_val = first_tag(event, "a")
    parsed = parse_community_address(a_val)
    if parsed is None:
        raise ValueError("approval must have a valid a tag pointing to a kind 34550 community")
    club_pubkey, d = parsed

    post_id = first_tag(event, "e")
    if not post_id or not HEX_64.fullmatch(post_id):
        raise ValueError("approval must have a valid e tag pointing to the post id")

    post_author = first_tag(event, "p")
    if not post_author or not HEX_64.fullmatch(post_author):
        raise ValueError("approval must have a valid p tag pointing to the post author")

    if first_tag(event, "k") != str(COMMUNITY_POST_KIND):
        raise ValueError("approval must have a k tag of 1111")

    try:
        embedded = json.loads(event.get("content", ""))
    except (TypeError, ValueError) as exc:
        raise ValueError("approval content must be valid JSON of the approved post") from exc

    if (
        not isinstance(embedded, dict)
        or embedded.get("id") != post_id
        or embedded.get("pubkey") != post_author
        or embedded.get("kind") != COMMUNITY_POST_KIND
        or first_tag(embedded, "A") != a_val
    ):
        raise ValueError("approval content must match the post referenced in the e tag")

    if not check_state:
        return

    community = store.addressable_event(COMMUNITY_KIND, club_pubkey, d)
    if community is None:
        raise ValueError("community does not exist")

    if event["pubkey"] not in moderators_of(community):
        raise PermissionError_("only a listed moderator of this club can approve posts")

    target = store.event_by_id(post_id)
    if target is None or target["kind"] != COMMUNITY_POST_KIND:
        raise ValueError("approved post was not found")

    if first_tag(target, "A") != a_val:
        raise ValueError("post does not belong to this club")

    if target["pubkey"] != post_author:
        raise ValueError("approval p tag does not match the post author")

    if embedded != target:
        raise ValueError("approval content does not match the stored post")
