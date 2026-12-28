"""Private sign-ups, keyed by stable NIP-52 address across event edits."""

import asyncio
import json
import secrets
import time

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from .auth import pubkey_from_header

SCHEMA = """
CREATE TABLE IF NOT EXISTS workshop_registrations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    workshop TEXT NOT NULL,
    member TEXT NOT NULL,
    revision INTEGER NOT NULL,
    active INTEGER NOT NULL,
    UNIQUE(workshop, member)
);
CREATE INDEX IF NOT EXISTS queue_order ON workshop_registrations(workshop, active, seq);
CREATE TABLE IF NOT EXISTS signup_tickets (
    ticket TEXT PRIMARY KEY, member TEXT, workshop TEXT, expires INTEGER
);
"""


def initialize(db):
    # Earlier workshop builds used the name now owned by feedback. Serialize
    # the schema check and rename so two starting relays cannot migrate twice.
    with db:
        db.execute("BEGIN IMMEDIATE")
        columns = [row[1] for row in db.execute("PRAGMA table_info(registrations)")]
        if columns == ["seq", "workshop", "member", "revision", "active"]:
            db.execute("ALTER TABLE registrations RENAME TO workshop_registrations")
    db.executescript(SCHEMA)


def release_departed(db):
    """Run after a removal, ban, or complete roster replacement, before commit."""
    db.execute(
        "UPDATE workshop_registrations SET active=0, revision=revision+1 "
        "WHERE active=1 AND member NOT IN (SELECT pubkey FROM members)"
    )
    db.execute("DELETE FROM signup_tickets WHERE member NOT IN (SELECT pubkey FROM members)")


def delete_workshops(db, workshops):
    """Delete registrations and tickets for expired workshop addresses."""
    targets = sorted({w for w in workshops if w})
    if not targets:
        return 0, 0
    placeholders = ", ".join("?" for _ in targets)
    regs = db.execute(
        f"DELETE FROM workshop_registrations WHERE workshop IN ({placeholders})", targets
    ).rowcount
    tickets = db.execute(
        f"DELETE FROM signup_tickets WHERE workshop IN ({placeholders})", targets
    ).rowcount
    return regs, tickets


class CapacityError(ValueError):
    pass


def capacity(event):
    tags = [t for t in event["tags"] if t and t[0] == "capacity"]
    if not tags:
        return None
    value = tags[0][1] if len(tags[0]) == 2 else ""
    if (
        len(tags) != 1
        or not value.isascii()
        or not value.isdecimal()
        or value.startswith("0")
        or len(value) > 15
    ):
        raise CapacityError("Capacity must be a single positive whole number.")
    return int(value)


def check_capacity(store, event, key):
    if event["kind"] != 31923:
        return
    limit = capacity(event)
    old = store.db.execute(
        "SELECT raw FROM events WHERE kind=31923 AND pubkey=? AND replacement_key=?",
        (event["pubkey"], key),
    ).fetchone()
    if old:
        if capacity(json.loads(old[0])) != limit:
            raise CapacityError(
                "Capacity is fixed at publication. Create a new event to change it."
            )
    elif limit and (not key or (store.member(event["pubkey"]) or {}).get("role") != "club"):
        raise CapacityError("Sign-ups require a club and an event identifier.")


def registration(store, member, workshop, action="status", revision=None):
    db = store.db
    with db:
        db.execute("BEGIN" if action == "status" else "BEGIN IMMEDIATE")
        if not store.member(member):
            raise HTTPException(403, "Membership required")
        _, author, key = workshop.split(":", 2)
        event = db.execute(
            "SELECT raw FROM events WHERE kind=31923 AND pubkey=? AND replacement_key=? "
            "AND (expires_at IS NULL OR expires_at>?)",
            (author, key, store.now()),
        ).fetchone()
        if not event or store.is_event_hidden(json.loads(event[0])):
            raise HTTPException(404, "Event unavailable")
        limit = capacity(json.loads(event[0]))
        if not limit:
            raise HTTPException(404, "Sign-ups unavailable")
        pair = (workshop, member)
        row = db.execute(
            "SELECT * FROM workshop_registrations WHERE workshop=? AND member=?", pair
        ).fetchone()
        current = row["revision"] if row else 0
        active = bool(row and row["active"])
        if action in ("join", "leave"):
            if type(revision) is not int or revision < 0:
                raise HTTPException(400, "Missing registration revision")
            joining = action == "join"
            if joining != active:
                if revision != current:
                    raise HTTPException(409, "Registration changed. Refresh your status.")
                current += 1
                if joining:
                    # Replacing a cancelled row allocates a fresh sequence at the tail.
                    db.execute(
                        "INSERT OR REPLACE INTO workshop_registrations "
                        "(workshop,member,revision,active) VALUES(?,?,?,1)",
                        (*pair, current),
                    )
                else:
                    db.execute(
                        "UPDATE workshop_registrations SET active=0, revision=? "
                        "WHERE workshop=? AND member=?",
                        (current, *pair),
                    )
        # The first N active rows hold seats. Deactivation promotes the next member
        # in the same commit, even if no clients are connected.
        rank, total = db.execute(
            """
            SELECT count(CASE WHEN seq <= (SELECT seq FROM workshop_registrations
                WHERE workshop=? AND member=? AND active=1) THEN 1 END), count(*)
            FROM workshop_registrations WHERE workshop=? AND active=1
        """,
            (*pair, workshop),
        ).fetchone()
        result = {
            "revision": current,
            "seated": 0 < rank <= limit,
            "position": max(0, rank - limit),
            "available": max(0, limit - total),
        }
        if author == member:
            result.update(taken=min(limit, total), waiting=max(0, total - limit))
        if action == "ticket":
            now = int(time.time())
            db.execute("DELETE FROM signup_tickets WHERE expires<=?", (now,))
            result["ticket"] = secrets.token_urlsafe()
            db.execute(
                "INSERT INTO signup_tickets VALUES(?,?,?,?)",
                (result["ticket"], member, workshop, now + 30),
            )
        return result


def install(app: FastAPI, store):
    @app.post("/api/registrations")
    async def signup(request: Request):
        body = await request.body()
        member, error = pubkey_from_header(
            request.headers.get("authorization"),
            str(request.url),
            "POST",
            exact_url=True,
            body=body,
        )
        if not member:
            raise HTTPException(401, error)
        try:
            data = json.loads(body)
            workshop = data["workshop"]
            action = data["action"]
        except (ValueError, TypeError, KeyError, RecursionError) as exc:
            raise HTTPException(400, "Invalid request") from exc
        if (
            not isinstance(workshop, str)
            or not workshop.startswith("31923:")
            or workshop.count(":") < 2
            or action not in ("join", "leave", "status", "ticket")
        ):
            raise HTTPException(400, "Invalid registration")
        return JSONResponse(
            registration(store, member, workshop, action, data.get("revision")),
            headers={"Cache-Control": "no-store"},
        )

    @app.websocket("/api/registrations/live")
    async def live(socket: WebSocket):
        await socket.accept()
        try:
            ticket = await asyncio.wait_for(socket.receive_text(), 5)
            with store.db:
                row = store.db.execute(
                    "DELETE FROM signup_tickets WHERE ticket=? AND expires>? "
                    "RETURNING member,workshop",
                    (ticket, int(time.time())),
                ).fetchone()
            if not row:
                await socket.close(1008)
                return
            previous = None
            while True:
                # Read a consistent snapshot across relay workers and CLI moderation.
                status = registration(store, *row)
                if status != previous:
                    await socket.send_json(status)
                    previous = status
                try:
                    await asyncio.wait_for(socket.receive(), 1)
                    return
                except asyncio.TimeoutError:
                    pass
        except (HTTPException, asyncio.TimeoutError, KeyError):
            await socket.close(1008)
        except WebSocketDisconnect:
            pass
