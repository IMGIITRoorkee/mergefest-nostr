"""Posts notices from a noticeboard on Chaupal, each signed by its department's key.

Every post is signed and saved in a small SQLite file before it is sent, and only that
saved copy is ever sent. So if the bridge stops at any moment it can send the same post
again: the relay sees an event id it already has and keeps one copy.
"""

import argparse
import json
import logging
import sqlite3
import time
from collections import Counter
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
from pathlib import Path
from typing import Annotated, NamedTuple
from urllib.request import urlopen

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
from websockets.exceptions import WebSocketException
from websockets.sync.client import ClientConnection, connect

log = logging.getLogger("bridge")

INTERVAL = 60  # seconds between checks
MAX_WAIT = 15 * 60  # the longest wait while something is down
TIMEOUT = 10  # seconds to wait for the feed or the relay to answer
# What a feed or relay that is down, or talking nonsense, can raise. Bad JSON is a ValueError.
OUTAGES = (OSError, HTTPException, WebSocketException, ValueError)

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
    department: str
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
    title = notice.title
    # Two notices with the same words and time would otherwise get the same event id.
    tags = [["notice", notice.id]]
    parts = [notice.text]
    if notice.pdf:
        parts.append(str(notice.pdf))
    parts.append(f"Posted on the noticeboard on {notice.time.astimezone(IST):%d %b %Y at %H:%M %Z}")
    if first_id:
        title = f"Correction: {title}"
        # "mention", because the web app folds away replies and people should see this.
        tags.append(["e", first_id, "", "mention"])

    # Dated now, not when the notice went up: after a reconnect the web app asks only for
    # posts newer than what it has, so an older date would hide a notice that arrived late.
    event = sign_event(secret, 1, "\n\n".join([title, *parts]), tags, now)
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
            "SELECT seq, notice_id, snapshot, event FROM posts WHERE NOT accepted ORDER BY seq"
        )
        return [
            Post(seq, notice_id, json.loads(snapshot)[0], json.loads(event))
            for seq, notice_id, snapshot, event in rows
        ]

    def mark_accepted(self, seq: int) -> None:
        with self.db:
            self.db.execute("UPDATE posts SET accepted = 1 WHERE seq = ?", (seq,))


class Bridge:
    def __init__(
        self,
        keys: dict[str, str],
        queue: Queue,
        feed_url: str = "",
        relay_url: str = "",
        clock=time.time,
    ):
        self.keys = keys
        self.queue = queue
        self.feed_url = feed_url
        self.relay_url = relay_url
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

    def check_feed(self) -> None:
        with urlopen(self.feed_url, timeout=TIMEOUT) as response:
            feed = json.load(response)
        self.collect(feed)

    def publish(self) -> None:
        """Send everything that's waiting, oldest first."""
        posts = self.queue.pending()
        if not posts:
            return
        refused = set()
        with connect(self.relay_url, open_timeout=TIMEOUT) as ws:
            for post in posts:
                # A correction mustn't arrive before the post it corrects.
                if post.notice_id in refused:
                    continue
                try:
                    reply = send(ws, post.event)
                except Refused as reason:
                    # Usually a department that isn't a member yet, so it's tried again later.
                    refused.add(post.notice_id)
                    self.warn_once(
                        f"the relay refused notice {post.notice_id!r:.80} from {post.department}"
                        f" (public key {post.event['pubkey']}): {reason}"
                    )
                    continue
                self.queue.mark_accepted(post.seq)
                log.info(
                    "the relay accepted notice %r as %s%s",
                    post.notice_id,
                    post.event["id"],
                    f" ({reply})" if reply else "",
                )


class Refused(Exception):
    """The relay is up but won't take this post."""


def send(ws: ClientConnection, event: dict) -> str:
    """Send one post and wait for the relay's answer to it.

    Returns the relay's message if it accepted the post. Anything unclear is an error, and
    the post stays in the queue: the relay may have it, but sending it again does no harm."""
    ws.send(event_message(event))
    deadline = time.monotonic() + TIMEOUT
    while True:
        match json.loads(ws.recv(timeout=max(0, deadline - time.monotonic()))):
            case ["OK", id_, True, message] if id_ == event["id"]:
                return message
            case ["OK", id_, False, message] if id_ == event["id"]:
                raise Refused(message)
            case ["NOTICE", message]:
                # How the relay answers a message it couldn't read. No OK follows.
                raise Refused(message)


class Job:
    """Something to do every minute, with longer and longer waits while it fails."""

    def __init__(self, name: str, action: Callable[[], None]):
        self.name = name
        self.action = action
        self.due = 0.0
        self.failures = 0

    def run(self, clock: Callable[[], float]) -> None:
        wait = INTERVAL
        try:
            self.action()
        except OUTAGES as error:
            wait = min(INTERVAL * 2**self.failures, MAX_WAIT)
            self.failures += 1
            reason = str(error) or type(error).__name__
            log.warning("the %s is down (%s), trying again in %d s", self.name, reason, wait)
        else:
            if self.failures:
                log.info("the %s is back", self.name)
            self.failures = 0
        self.due = clock() + wait


def run(
    jobs: list[Job],
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    """Run the jobs forever. Each keeps its own time, so one outage doesn't slow the others."""
    for job in jobs:
        job.due = clock()
    while True:
        for job in jobs:
            if job.due <= clock():
                job.run(clock)
        wait = min(job.due for job in jobs) - clock()
        if wait > 0:
            sleep(wait)


def main() -> None:
    parser = argparse.ArgumentParser(description="Post notices from a noticeboard on Chaupal.")
    parser.add_argument("--keys", required=True, help="JSON file of department secret keys")
    parser.add_argument("--feed", default="http://127.0.0.1:8001/notices")
    parser.add_argument("--relay", default="ws://127.0.0.1:8000")
    parser.add_argument("--db", default="bridge.db", help="remembers what was posted; keep it")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    try:
        keys = load_keys(args.keys)
    except ValueError as error:
        raise SystemExit(f"Error: {error}") from None
    try:
        queue = Queue(args.db)
    except sqlite3.Error as error:
        raise SystemExit(f"Error: can't use the database {args.db}: {error}") from None

    bridge = Bridge(keys, queue, args.feed, args.relay)
    log.info("reading %s and posting to %s", args.feed, args.relay)
    try:
        run([Job("feed", bridge.check_feed), Job("relay", bridge.publish)])
    except KeyboardInterrupt:
        log.info("stopped")
    finally:
        queue.close()


if __name__ == "__main__":
    main()
