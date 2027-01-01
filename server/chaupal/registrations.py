"""Private sign-ups, keyed by stable NIP-52 address across event edits."""

import asyncio
import json
import secrets
import time

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from .auth import pubkey_from_header


def release_departed(db):
    """Run after a removal, ban, or complete roster replacement, before commit."""
    db.execute(
        "UPDATE workshop_registrations SET active=0, revision=revision+1 "
        "WHERE active=1 AND member NOT IN (SELECT pubkey FROM members)"
    )
    db.execute("DELETE FROM signup_tickets WHERE member NOT IN (SELECT pubkey FROM members)")


class CapacityError(ValueError):
    pass


# What a sign-up remembers about its event, and the tag each one comes from.
SEEN_TAGS = {"start": "start", "end": "end", "place": "location"}
MAX_SEEN_LENGTH = 200


def _short(value):
    return " ".join(value.split())[:MAX_SEEN_LENGTH]


def _tag(event, name):
    return next((t[1] for t in event["tags"] if len(t) > 1 and t[0] == name), "")


def event_details(event):
    return {field: _short(_tag(event, tag)) for field, tag in SEEN_TAGS.items()}


def check_seen(seen):
    """The details a browser says it showed. They're stored, so nothing else gets through."""
    if not isinstance(seen, dict) or seen.keys() != SEEN_TAGS.keys():
        raise HTTPException(400, "Invalid event details")
    try:
        for value in seen.values():
            value.encode()
    except (AttributeError, UnicodeEncodeError) as exc:
        raise HTTPException(400, "Invalid event details") from exc
    return {field: _short(seen[field]) for field in SEEN_TAGS}


def is_over(details, now):
    """Like `eventStatus` in the web app: an event without an end lasts an hour."""
    start, end = (
        int(value) if value.isascii() and value.isdecimal() and len(value) <= 12 else 0
        for value in (details.get("start", ""), details.get("end", ""))
    )
    return now >= (end if end > start else start + 3600)


def detail_change(event, seen, now):
    """What the person last saw and what it is now, or None if they have nothing to be told."""
    new = event_details(event)
    if seen == new or is_over(new, now):
        return None
    title = _tag(event, "title") or _tag(event, "name")
    return {"title": _short(title), "old": seen, "new": new}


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


def registration(store, member, workshop, action="status", revision=None, seen=None):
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
        event = json.loads(event[0])
        limit = capacity(event)
        if not limit:
            raise HTTPException(404, "Sign-ups unavailable")
        pair = (workshop, member)
        row = db.execute(
            "SELECT * FROM workshop_registrations WHERE workshop=? AND member=?", pair
        ).fetchone()
        current = row["revision"] if row else 0
        active = bool(row and row["active"])
        seen = seen or event_details(event)
        if action in ("join", "leave"):
            if type(revision) is not int or revision < 0:
                raise HTTPException(400, "Missing registration revision")
            joining = action == "join"
            if joining != active:
                if revision != current:
                    raise HTTPException(409, "Registration changed. Refresh your status.")
                current += 1
                active = joining
                if joining:
                    # Replacing a cancelled row allocates a fresh sequence at the tail.
                    db.execute(
                        "INSERT OR REPLACE INTO workshop_registrations "
                        "(workshop,member,revision,active,seen) VALUES(?,?,?,1,?)",
                        (*pair, current, json.dumps(seen)),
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
        if active:
            # A join that changed nothing keeps what was saved the first time.
            (saved,) = db.execute(
                "SELECT seen FROM workshop_registrations WHERE workshop=? AND member=?", pair
            ).fetchone()
            changed = detail_change(event, json.loads(saved), store.now())
            if changed:
                result["changed"] = changed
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


def changes(store, member):
    """This member's own sign-ups whose event moved or was removed since they last looked."""
    if not store.member(member):
        raise HTTPException(403, "Membership required")
    rows = store.db.execute(
        "SELECT workshop, seen FROM workshop_registrations "
        "WHERE member=? AND active=1 ORDER BY seq",
        (member,),
    ).fetchall()
    found = []
    for workshop, saved in rows:
        try:
            status = registration(store, member, workshop)
        except HTTPException as error:
            if error.status_code != 404:
                raise
            seen = json.loads(saved)
            if not seen.get("removed") and not is_over(seen, store.now()):
                found.append({"workshop": workshop, "removed": True, "old": seen})
        else:
            if "changed" in status:
                found.append({"workshop": workshop, **status})
    return found


def got_it(store, member, workshop, seen):
    """Save the details the person was shown, or with None, that they know the event is gone."""
    with store.db as db:
        db.execute("BEGIN IMMEDIATE")
        if not store.member(member):
            raise HTTPException(403, "Membership required")
        pair = (workshop, member)
        row = db.execute(
            "SELECT seen FROM workshop_registrations WHERE workshop=? AND member=? AND active=1",
            pair,
        ).fetchone()
        if row:
            # The mark makes the event count as changed if it ever comes back.
            seen = seen or {**json.loads(row[0]), "removed": True}
            db.execute(
                "UPDATE workshop_registrations SET seen=? WHERE workshop=? AND member=?",
                (json.dumps(seen), *pair),
            )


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
            action = data["action"]
            workshop = None if action == "changes" else data["workshop"]
        except (ValueError, TypeError, KeyError, RecursionError) as exc:
            raise HTTPException(400, "Invalid request") from exc
        no_store = {"Cache-Control": "no-store"}
        if action == "changes":
            return JSONResponse({"changes": changes(store, member)}, headers=no_store)
        if (
            not isinstance(workshop, str)
            or not workshop.startswith("31923:")
            or workshop.count(":") < 2
            or action not in ("join", "leave", "status", "ticket", "seen")
        ):
            raise HTTPException(400, "Invalid registration")
        seen = None if data.get("seen") is None else check_seen(data["seen"])
        if action == "seen":
            got_it(store, member, workshop, seen)
            return JSONResponse({}, headers=no_store)
        return JSONResponse(
            registration(store, member, workshop, action, data.get("revision"), seen),
            headers=no_store,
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
