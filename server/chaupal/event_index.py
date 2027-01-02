"""Event values shared by live writes and the initial SQLite backfills."""

import sqlite3

from .events import MAX_INT, MIN_INT, parse_expiration
from .filters import is_tag_letter

REPORT_KIND = 1984


def replacement_key(event: dict) -> str | None:
    kind = event["kind"]
    if kind in (0, 3) or 10000 <= kind < 20000:
        return ""
    if 30000 <= kind < 40000:
        for tag in event["tags"]:
            if tag and tag[0] == "d":
                return tag[1] if len(tag) > 1 else ""
        return ""
    return None


def expires_at(event: dict) -> int | None:
    # Keep NIP-40's first-tag and malformed-tag rules. Valid timestamps
    # can be wider than the integers accepted by the SQLite driver.
    expiration, _ = parse_expiration(event)
    return None if expiration is None else max(MIN_INT, min(expiration, MAX_INT))


def insert_tags(db: sqlite3.Connection, event: dict) -> None:
    db.executemany(
        "INSERT OR IGNORE INTO event_tags VALUES (?, ?, ?, ?)",
        (
            (event["id"], tag[0], tag[1], event["created_at"])
            for tag in event["tags"]
            if len(tag) >= 2 and is_tag_letter(tag[0])
        ),
    )
