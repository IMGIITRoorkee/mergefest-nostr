"""Posts notices from a noticeboard on Chaupal, each signed by its department's key.

Every post is signed and saved in a small SQLite file before it is sent, and only that
saved copy is ever sent. So if the bridge stops at any moment it can send the same post
again: the relay sees an event id it already has and keeps one copy.
"""

import json
import logging
import sqlite3
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, NamedTuple

from chaupal.config import Settings
from chaupal.events import HEX_64, public_key, sign_event
from chaupal.store import HANDLE, check_handle
from pydantic import (
    AwareDatetime,
    BaseModel,
    Field,
    HttpUrl,
    StringConstraints,
    ValidationError,
)

log = logging.getLogger("bridge")

IST = timezone(timedelta(hours=5, minutes=30), "IST")
# Years that every step below can handle, on any computer.
EARLIEST = datetime(1970, 1, 1, tzinfo=timezone.utc)
LATEST = datetime(9999, 1, 1, tzinfo=timezone.utc)

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class Notice(BaseModel):
    id: Text
    department: Annotated[str, StringConstraints(pattern=HANDLE.pattern)]
    title: Text
    text: Text
    pdf: HttpUrl | None = None
    time: Annotated[AwareDatetime, Field(ge=EARLIEST, lt=LATEST)]

    def snapshot(self) -> str:
        """Everything that counts as an edit when it changes."""
        pdf = str(self.pdf) if self.pdf else None
        return json.dumps([self.department, self.title, self.text, pdf, int(self.time.timestamp())])


class Post(NamedTuple):
    seq: int
    notice_id: str
    event: dict


def load_keys(path: str | Path) -> dict[str, str]:
    """Read {"maths-dept": "<secret key in hex>"}. Errors never show what's in the file."""
    try:
        # utf-8-sig, because Windows PowerShell starts its files with a byte order mark.
        entries = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except OSError as error:
        raise ValueError(f"can't read the keys file: {error.strerror}") from None
    except ValueError:
        raise ValueError("the keys file is not valid JSON") from None
    if not isinstance(entries, dict):
        raise ValueError("the keys file must be an object of department handles and keys")

    for number, (handle, secret) in enumerate(entries.items(), 1):
        try:
            check_handle(handle)
            if not HEX_64.fullmatch(secret):
                raise ValueError
            public_key(secret)  # refuses the few numbers that can't be a key
        except (TypeError, ValueError):
            # Only the number: with the two swapped, the "handle" would be the secret key.
            raise ValueError(
                f"entry {number} in the keys file is not a department handle"
                " and a secret key of 64 lowercase hex characters"
            ) from None
    return entries


def event_message(event: dict) -> str:
    return json.dumps(["EVENT", event], ensure_ascii=False)


def make_event(notice: Notice, secret: str, now: int, first_id: str | None) -> dict:
    """Sign a post. With first_id it's a correction to that post."""
    # The relay refuses posts from the future.
    created_at = min(int(notice.time.timestamp()), now)
    title = notice.title
    # Two notices with the same words and time would otherwise get the same event id.
    tags = [["notice", notice.id]]
    parts = [notice.text]
    if notice.pdf:
        parts.append(str(notice.pdf))
    if first_id:
        created_at = now
        title = f"Correction: {title}"
        parts.append(f"Notice dated {notice.time.astimezone(IST):%d %b %Y, %H:%M %Z}")
        # "mention", because the web app folds away replies and people should see this.
        tags.append(["e", first_id, "", "mention"])

    event = sign_event(secret, 1, "\n\n".join([title, *parts]), tags, created_at)
    if len(event_message(event).encode()) > Settings.max_message_bytes:
        raise ValueError("it is too big for the relay")
    return event


class Queue:
    """Every post ever made, oldest first. One row holds a post and the notice it came from,
    so the two can't disagree. Rows are never deleted: corrections need the first post."""

    def __init__(self, path: str | Path):
        self.db = sqlite3.connect(path)
        try:
            self.db.executescript(
                """
                CREATE TABLE IF NOT EXISTS posts (
                    seq INTEGER PRIMARY KEY,
                    notice_id TEXT NOT NULL,
                    snapshot TEXT NOT NULL,
                    event TEXT NOT NULL,
                    accepted INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS posts_notice ON posts (notice_id, seq);
                """
            )
        except Exception:
            self.db.close()
            raise

    def close(self) -> None:
        self.db.close()

    def add(self, notice: Notice, keys: dict[str, str], now: int) -> None:
        """Save a signed post if the notice is new or edited.

        Raises ValueError if there's something to post but it can't be."""
        snapshot = notice.snapshot()
        with self.db:
            # Lock before looking, so a second bridge can't queue the same notice.
            self.db.execute("BEGIN IMMEDIATE")
            rows = self.db.execute(
                "SELECT snapshot, event FROM posts WHERE notice_id = ? ORDER BY seq", (notice.id,)
            ).fetchall()
            if rows and rows[-1][0] == snapshot:
                return
            if notice.department not in keys:
                raise ValueError(f"there is no key for {notice.department}")
            first_id = json.loads(rows[0][1])["id"] if rows else None
            event = make_event(notice, keys[notice.department], now, first_id)
            self.db.execute(
                "INSERT INTO posts (notice_id, snapshot, event) VALUES (?, ?, ?)",
                (notice.id, snapshot, json.dumps(event)),
            )
        log.info("queued %s for notice %r", "a correction" if first_id else "a post", notice.id)

    def pending(self) -> list[Post]:
        """Posts the relay hasn't accepted yet, in the order they were queued."""
        rows = self.db.execute(
            "SELECT seq, notice_id, event FROM posts WHERE NOT accepted ORDER BY seq"
        )
        return [Post(seq, notice_id, json.loads(event)) for seq, notice_id, event in rows]


class Bridge:
    def __init__(self, keys: dict[str, str], queue: Queue, clock=time.time):
        self.keys = keys
        self.queue = queue
        self.clock = clock
        self.warned: set[str] = set()

    def warn_once(self, message: str) -> None:
        """Problems stay until someone fixes them, so don't repeat them every minute."""
        if message not in self.warned:
            self.warned.add(message)
            log.warning("%s", message)

    def collect(self, feed: object) -> None:
        """Queue what's new or edited. One bad notice never stops the others."""
        if not isinstance(feed, dict) or not isinstance(feed.get("notices"), list):
            raise ValueError('the feed must be an object like {"notices": [...]}')

        notices = []
        for raw in feed["notices"]:
            try:
                notices.append(Notice.model_validate(raw))
            except ValidationError as error:
                id_ = raw.get("id") if isinstance(raw, dict) else None
                problem = error.errors()[0]
                where = ".".join(map(str, problem["loc"])) or "notice"
                self.warn_once(f"skipped notice {id_!r:.80}: {where}: {problem['msg']}")

        copies = Counter(notice.id for notice in notices)
        for notice in sorted(notices, key=lambda n: (n.time, n.id)):
            try:
                if copies[notice.id] > 1:
                    raise ValueError("its id is used more than once")
                self.queue.add(notice, self.keys, int(self.clock()))
            except ValueError as error:
                self.warn_once(f"skipped notice {notice.id!r:.80}: {error}")
