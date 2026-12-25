"""Filters: how a client says which events it wants (NIP-01).

    {"kinds": [1], "authors": ["<pubkey>"], "#t": ["quiz"], "since": 1765000000, "limit": 20}

An event matches a filter if it passes every condition the filter has. A REQ can send
several filters, and an event that matches any one of them is sent.
"""

from .events import fits_sqlite, is_int, is_text


def check_filter(filter_: object) -> str | None:
    """Return None if the filter is usable, or a short reason why it isn't."""
    if not isinstance(filter_, dict):
        return "each filter must be an object"
    for key, value in filter_.items():
        if key in ("ids", "authors"):
            if not isinstance(value, list) or not all(is_text(v) for v in value):
                return f"{key} must be a list of strings"
        elif key == "kinds":
            if not isinstance(value, list) or not all(is_int(v) for v in value):
                return "kinds must be a list of numbers"
            if not all(fits_sqlite(v) for v in value):
                return "kinds has a number that is too big"
        elif key in ("since", "until", "limit"):
            if not is_int(value) or value < 0:
                return f"{key} must be a number of 0 or more"
            if not fits_sqlite(value):
                return f"{key} is too big"
        elif _is_tag_key(key):
            if not isinstance(value, list) or not all(is_text(v) for v in value):
                return f"{key} must be a list of strings"
        else:
            return f"unknown filter field: {key}"
    return None


def matches(filter_: dict, event: dict) -> bool:
    if "ids" in filter_ and event["id"] not in filter_["ids"]:
        return False
    if "authors" in filter_ and event["pubkey"] not in filter_["authors"]:
        return False
    if "kinds" in filter_ and event["kind"] not in filter_["kinds"]:
        return False
    if "since" in filter_ and event["created_at"] < filter_["since"]:
        return False
    if "until" in filter_ and event["created_at"] > filter_["until"]:
        return False
    for key, wanted in filter_.items():
        if _is_tag_key(key):
            letter = key[1]
            values = {tag[1] for tag in event["tags"] if len(tag) >= 2 and tag[0] == letter}
            if not values.intersection(wanted):
                return False
    return True


def matches_any(filters: list[dict], event: dict) -> bool:
    return any(matches(f, event) for f in filters)


def is_tag_letter(name: str) -> bool:
    return len(name) == 1 and name.isascii() and name.isalpha()


def indexed_tags(event: dict) -> list[tuple[str, str]]:
    """The (letter, value) of every tag that a filter like "#t" can ask for."""
    return [(tag[0], tag[1]) for tag in event["tags"] if len(tag) >= 2 and is_tag_letter(tag[0])]


def _is_tag_key(key: str) -> bool:
    # Tag filters are "#" plus a single letter, like "#e", "#p" or "#t".
    return key.startswith("#") and is_tag_letter(key[1:])
