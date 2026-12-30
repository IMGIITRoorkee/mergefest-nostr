"""Anonymous department subscriptions and the relay's durable push queue."""

import asyncio
import hashlib
import logging
import sqlite3
from collections import Counter, deque
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import Event

import portalocker
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .events import HEX_64
from .store import Store
from .webpush import ENDPOINT, TTL, WebPush, decode, signing_keys

BATCH = 32
TIMEOUT = 10
NO_STORE = {"Cache-Control": "no-store"}
SCHEMA = """
CREATE TABLE IF NOT EXISTS push_subscriptions (
    token TEXT PRIMARY KEY, endpoint TEXT UNIQUE NOT NULL,
    p256dh BLOB NOT NULL, auth BLOB NOT NULL, vapid TEXT NOT NULL, expires REAL
);
CREATE INDEX IF NOT EXISTS push_expiry ON push_subscriptions(expires);
CREATE TABLE IF NOT EXISTS push_choices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT NOT NULL REFERENCES push_subscriptions(token) ON DELETE CASCADE,
    author TEXT NOT NULL, UNIQUE(token, author)
);
CREATE INDEX IF NOT EXISTS push_recipients ON push_choices(author, id);
CREATE TABLE IF NOT EXISTS push_jobs (
    id INTEGER PRIMARY KEY, event TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    author TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL,
    due REAL NOT NULL, deadline REAL NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
    retry INTEGER REFERENCES push_choices(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS push_due ON push_jobs(due);
CREATE INDEX IF NOT EXISTS push_retry ON push_jobs(retry);
"""


def is_notice(event, member):
    if event["kind"] != 1 or member["role"] != "department":
        return False
    return not any(
        len(tag) >= 2
        and tag[0] == "e"
        and HEX_64.fullmatch(tag[1])
        and (len(tag) < 4 or tag[3] in ("", "root", "reply"))
        for tag in event["tags"]
    )


def enqueue(store, event):
    now = store.now()
    store.db.execute(
        """INSERT INTO push_jobs(event, author, last, due, deadline)
           SELECT ?, ?, max(id), ?, ? FROM push_choices WHERE author=?
           HAVING max(id) IS NOT NULL""",
        (event["id"], event["pubkey"], now, now + TTL, event["pubkey"]),
    )


def post(store, event_id):
    if HEX_64.fullmatch(event_id):
        events = store.query([{"ids": [event_id], "kinds": [1]}], 1)
        if events:
            return events[0]
    return None


def take_batch(store):
    db = store.db
    now = store.now()
    job = db.execute("SELECT * FROM push_jobs WHERE due<=? ORDER BY due LIMIT 1", (now,)).fetchone()
    if not job:
        return None, []
    with db:
        db.execute("BEGIN IMMEDIATE")
        member = store.member(job["author"])
        rows = []
        if (
            job["deadline"] > now
            and member
            and member["role"] == "department"
            and post(store, job["event"])
        ):
            rows = db.execute(
                """SELECT c.id, s.* FROM push_choices c JOIN push_subscriptions s USING(token)
                   WHERE c.author=? AND c.id>? AND c.id<=?
                     AND (s.expires IS NULL OR s.expires>?)
                   ORDER BY c.id LIMIT ?""",
                (job["author"], job["cursor"], job["last"], now, BATCH),
            ).fetchall()
        # The cursor commits the attempts before any network I/O. A crash can lose
        # this batch, but another worker cannot repeat a possibly accepted request.
        if len(rows) == BATCH and rows[-1]["id"] < job["last"]:
            db.execute("UPDATE push_jobs SET cursor=? WHERE id=?", (rows[-1]["id"], job["id"]))
        else:
            db.execute("DELETE FROM push_jobs WHERE id=?", (job["id"],))
    return job, rows


async def deliver(store, send):
    job, rows = take_batch(store)
    if not job:
        return False

    async def attempt(row):
        try:
            return await asyncio.wait_for(send(row, job["event"]), TIMEOUT)
        except Exception:
            # A timeout is ambiguous. Only retry explicit rejections.
            return None, 0

    results = await asyncio.gather(*(attempt(row) for row in rows))
    db = store.db
    with db:
        for row, (status, delay) in zip(rows, results, strict=True):
            if status in (404, 410):
                db.execute(
                    "DELETE FROM push_subscriptions WHERE token=? AND endpoint=?",
                    (row["token"], row["endpoint"]),
                )
            elif status in (429, 500, 502, 503, 504) and job["attempt"] < 3:
                due = store.now() + max(delay, 2 ** job["attempt"])
                if due < job["deadline"]:
                    db.execute(
                        """INSERT INTO push_jobs
                           (event,author,cursor,last,due,deadline,attempt,retry)
                           SELECT ?, author, id-1, id, ?, ?, ?, id FROM push_choices WHERE id=?""",
                        (job["event"], due, job["deadline"], job["attempt"] + 1, row["id"]),
                    )
    return True


async def run_sender(store, send, stop=None):
    lock = str(Path(store.path).resolve()) + ".push.lock"
    while not (stop and stop.is_set()):
        try:
            with portalocker.Lock(lock, mode="a", timeout=0):
                sweep = 0
                while not (stop and stop.is_set()):
                    now = store.now()
                    if now >= sweep:
                        with store.db:
                            store.db.execute(
                                "DELETE FROM push_subscriptions WHERE expires<=?", (now,)
                            )
                        sweep = now + 60
                    busy = await deliver(store, send)
                    await asyncio.sleep(0 if busy else 0.25)
        except portalocker.exceptions.LockException:
            pass
        except (OSError, sqlite3.Error):
            logging.getLogger(__name__).warning("Push queue unavailable, retrying")
        await asyncio.sleep(1)


def background_sender(path, keys, contact, stop):
    async def work():
        store = Store(path)
        try:
            async with WebPush(keys, contact) as service:
                await run_sender(store, service.send, stop)
        finally:
            store.close()

    asyncio.run(work())


class Subscription(BaseModel):
    endpoint: str = Field(max_length=2048)
    p256dh: str = Field(max_length=90)
    auth: str = Field(max_length=24)
    vapid: str = Field(max_length=90)
    expirationTime: int | None = Field(default=None, ge=0, le=2**53)
    departments: list[str] = Field(min_length=1, max_length=100)


def owner(request):
    if request.headers.get("origin") != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "Same origin required")
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme != "Bearer" or not HEX_64.fullmatch(token):
        raise HTTPException(401, "Management token required")
    return hashlib.sha256(token.encode()).hexdigest()


def router(store, settings):
    db = store.db
    db.executescript(SCHEMA)
    keys = signing_keys(settings)
    registrations = deque()
    registrations_by_ip = Counter()

    @asynccontextmanager
    async def lifespan(app):
        if not keys:
            yield
            return
        if store.count_uri:
            stop = Event()
            task = asyncio.create_task(
                asyncio.to_thread(background_sender, store.path, keys, settings.vapid_contact, stop)
            )
            try:
                yield
            finally:
                stop.set()
                await task
            return
        async with WebPush(keys, settings.vapid_contact) as service:
            sender = asyncio.create_task(run_sender(store, service.send))
            try:
                yield
            finally:
                sender.cancel()
                with suppress(asyncio.CancelledError):
                    await sender

    api = APIRouter(prefix="/api", lifespan=lifespan)

    @api.get("/posts/{event_id}")
    async def get_post(event_id: str):
        event = post(store, event_id)
        if not event:
            raise HTTPException(404, "Post unavailable", headers=NO_STORE)
        return JSONResponse(event, headers=NO_STORE)

    @api.get("/push/key")
    async def key():
        return JSONResponse({"key": next(iter(keys), None)}, headers=NO_STORE)

    @api.delete("/push/subscription")
    async def remove(request: Request):
        token = owner(request)
        with db:
            db.execute("DELETE FROM push_subscriptions WHERE token=?", (token,))
        return Response(status_code=204)

    @api.put("/push/subscription")
    async def subscribe(request: Request, sub: Subscription):
        token = owner(request)
        now = store.now()
        ip = request.client.host if request.client else None
        while registrations and registrations[0][0] <= now - 60:
            _, expired = registrations.popleft()
            registrations_by_ip[expired] -= 1
            if not registrations_by_ip[expired]:
                del registrations_by_ip[expired]
        if registrations_by_ip[ip] >= 120:
            raise HTTPException(429, "Too many registrations", headers={"Retry-After": "60"})
        registrations.append((now, ip))
        registrations_by_ip[ip] += 1
        if not keys:
            raise HTTPException(503, "Push disabled")
        expires = sub.expirationTime / 1000 if sub.expirationTime is not None else None
        if sub.vapid not in keys or (expires is not None and expires <= now):
            raise HTTPException(400, "Renew the subscription")
        if not ENDPOINT.fullmatch(sub.endpoint):
            raise HTTPException(400, "Unsupported push service")
        try:
            dh = decode(sub.p256dh, 65)
            auth = decode(sub.auth, 16)
            ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), dh)
        except ValueError:
            raise HTTPException(400, "Invalid subscription keys") from None
        selected = set(sub.departments)
        with db:
            db.execute("BEGIN IMMEDIATE")
            for author in selected:
                member = store.member(author)
                if not member or member["role"] != "department":
                    raise HTTPException(400, "Choose a department")
            try:
                db.execute(
                    """INSERT INTO push_subscriptions VALUES (?,?,?,?,?,?)
                       ON CONFLICT(token) DO UPDATE SET endpoint=excluded.endpoint,
                       p256dh=excluded.p256dh,auth=excluded.auth,vapid=excluded.vapid,
                       expires=excluded.expires""",
                    (token, sub.endpoint, dh, auth, sub.vapid, expires),
                )
            except sqlite3.IntegrityError:
                raise HTTPException(409, "Subscription already managed") from None
            current = {
                r[0] for r in db.execute("SELECT author FROM push_choices WHERE token=?", (token,))
            }
            db.executemany(
                "DELETE FROM push_choices WHERE token=? AND author=?",
                ((token, author) for author in current - selected),
            )
            db.executemany(
                "INSERT INTO push_choices(token,author) VALUES (?,?)",
                ((token, author) for author in selected - current),
            )
        return Response(status_code=204)

    return api
