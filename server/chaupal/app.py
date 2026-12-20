"""The web server: the relay's WebSocket plus a few HTTP endpoints.

Run it with:

    uvicorn chaupal.app:create_app --factory --reload
"""

import asyncio
import json
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, Response

from . import __version__
from .auth import pubkey_from_header
from .calendar import CALENDAR_KINDS, build_ics
from .config import Settings
from .events import HEX_64
from .peer import router as peer_router
from .relay import Relay
from .store import Store

logger = logging.getLogger(__name__)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    store = Store(settings.db_path)
    relay = Relay(store, settings)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        checkpoint_stop = asyncio.Event()
        task = asyncio.create_task(checkpoint_loop(store, settings, checkpoint_stop))
        try:
            yield
        finally:
            checkpoint_stop.set()
            try:
                await task
            finally:
                store.close()

    app = FastAPI(title="Chaupal", version=__version__, lifespan=lifespan)
    app.state.settings = settings
    app.state.store = store
    app.state.relay = relay

    # Nostr apps on other sites need to read nostr.json and the relay info (NIP-05, NIP-11).
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET"])

    @app.websocket("/")
    async def websocket(websocket: WebSocket):
        await relay.serve(websocket)

    @app.get("/")
    async def home(request: Request):
        # Nostr clients ask for the relay information document with this header (NIP-11).
        if "application/nostr+json" in request.headers.get("accept", ""):
            return JSONResponse(relay_info(settings), media_type="application/nostr+json")
        return PlainTextResponse(
            f"{settings.name} is a Nostr relay. Connect to it with a Nostr app over WebSocket.\n"
        )

    @app.get("/.well-known/nostr.json")
    async def nostr_json(name: str | None = None):
        # Maps handles to keys, so "quizclub@this-server" can be checked (NIP-05).
        if name is None:
            members = store.members()
        else:
            member = store.member_by_handle(name.lower())
            members = [member] if member else []
        return {"names": {m["handle"]: m["pubkey"] for m in members}}

    @app.get("/api/transparency/head")
    async def transparency_head(request: Request):
        from_size = request.query_params.get("from_size")
        if from_size is not None:
            try:
                old_size = int(from_size)
            except ValueError as error:
                raise HTTPException(400, "from_size must be a non-negative integer") from error
            try:
                return store.tree_head_with_consistency_proof(old_size) or {"status": "awaiting"}
            except ValueError as error:
                raise HTTPException(400, str(error)) from error
        return store.latest_tree_head() or {"status": "awaiting"}

    @app.get("/api/transparency/{event_id}")
    async def transparency_proof(event_id: str):
        proof = store.transparency_proof(event_id)
        if proof is None:
            legacy = store.db.execute(
                "SELECT 1 FROM legacy_events WHERE event_id=?", (event_id,)
            ).fetchone()
            event = store.db.execute(
                "SELECT pubkey,kind FROM events WHERE id=?", (event_id,)
            ).fetchone()
            member = store.member(event["pubkey"]) if event else None
            tracked = event and event["kind"] in (1, 5, 31922, 31923)
            eligible_post = (
                event
                and event["kind"] == 1
                and member
                and member["role"]
                in (
                    "club",
                    "bhawan",
                    "department",
                )
            )
            if legacy and tracked and (event["kind"] != 1 or eligible_post):
                return {"status": "legacy"}
            return {"status": "unsupported" if event else "missing"}
        entry = proof.get("entry")
        proof["timestamp_discrepancy"] = bool(
            entry
            and entry["first_seen_at"] - entry["created_at"]
            > settings.transparency_backdate_threshold_seconds
        )
        return proof

    @app.get("/api/polls/{poll_id}/results")
    async def poll_results(poll_id: str, pubkey: str | None = None):
        poll = store.poll(poll_id)
        if poll is None:
            raise HTTPException(404, "unknown poll")
        results = poll.results(store.poll_votes(poll_id), pubkey)
        return JSONResponse(results, headers={"Cache-Control": "no-store"})

    @app.get("/api/members")
    async def members_list():
        return {
            "members": [
                {"pubkey": m["pubkey"], "handle": m["handle"], "role": m["role"]}
                for m in store.members()
            ]
        }

    @app.get("/calendar/{handle}.ics")
    async def calendar_feed(handle: str):
        member = store.member_by_handle(handle.strip().lower())
        if not member:
            return PlainTextResponse("Member not found.\n", status_code=404)

        display_name = member["handle"]
        profiles = store.query([{"authors": [member["pubkey"]], "kinds": [0], "limit": 1}], 1)
        if profiles:
            try:
                profile_data = json.loads(profiles[0]["content"])
                if isinstance(profile_data, dict) and isinstance(profile_data.get("name"), str):
                    display_name = profile_data["name"].strip() or display_name
            except ValueError:
                pass

        events = store.query(
            [{"authors": [member["pubkey"]], "kinds": list(CALENDAR_KINDS)}],
            settings.max_limit,
        )
        ics = build_ics(events, calendar_name=f"{display_name} ({settings.name})")
        return Response(
            content=ics,
            media_type="text/calendar; charset=utf-8",
            headers={"Content-Disposition": f'inline; filename="{member["handle"]}.ics"'},
        )

    @app.post("/api/join")
    async def join(request: Request):
        if not settings.open_join:
            return JSONResponse({"error": "joining is turned off on this server"}, 403)

        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "POST"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)

        try:
            body = await request.json()
        except (ValueError, RecursionError):
            body = None
        handle = body.get("handle") if isinstance(body, dict) else None
        if not isinstance(handle, str):
            return JSONResponse({"error": 'send a JSON body like {"handle": "meera"}'}, 400)

        try:
            store.add_member(pubkey, handle.strip().lower(), check_protected=True)
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 409)
        return JSONResponse(store.member(pubkey), 201)

    async def require_admin(request: Request):
        pubkey, _ = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), request.method, exact_url=True
        )
        if not pubkey or pubkey not in settings.admins:
            raise HTTPException(403, "admin access required")

    admin = APIRouter(prefix="/api/admin", dependencies=[Depends(require_admin)])

    @admin.get("/reports")
    async def reports():
        return JSONResponse(store.reported_posts(), headers={"Cache-Control": "no-store"})

    @admin.get("/bans")
    async def bans():
        return JSONResponse(store.banned(), headers={"Cache-Control": "no-store"})

    @admin.post("/bans/{pubkey}")
    async def ban(pubkey: str):
        if not HEX_64.fullmatch(pubkey):
            raise HTTPException(400, "pubkey must be 64 hex characters")
        store.ban_key(pubkey)
        return JSONResponse({"banned": pubkey})

    @admin.delete("/bans/{pubkey}")
    async def unban(pubkey: str):
        if not HEX_64.fullmatch(pubkey):
            raise HTTPException(400, "pubkey must be 64 hex characters")
        try:
            store.unban_key(pubkey)
        except ValueError as error:
            raise HTTPException(404, str(error)) from None
        return JSONResponse({"unbanned": pubkey})

    async def change_visibility(post_id: str, hidden: bool, request: Request):
        actor, _ = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), request.method, exact_url=True
        )
        if not actor or actor not in settings.admins:
            raise HTTPException(403, "admin access required")
        try:
            changed = store.set_hidden(post_id, hidden, actor)
        except ValueError as error:
            raise HTTPException(400, str(error)) from error
        if not changed:
            raise HTTPException(404, "post not found")
        relay.wake()  # every process's feed reader sends the new version
        return {"id": post_id, "hidden": hidden}

    async def change_slot_visibility(address: str, hidden: bool, request: Request):
        actor, _ = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), request.method, exact_url=True
        )
        if not actor or actor not in settings.admins:
            raise HTTPException(403, "admin access required")
        if not store.set_hidden_address(address, hidden, actor):
            raise HTTPException(404, "profile or event not found")
        relay.wake()

    @admin.post("/slots/hide")
    async def hide_slot(address: str, request: Request):
        return await change_slot_visibility(address, True, request)

    @admin.post("/slots/unhide")
    async def unhide_slot(address: str, request: Request):
        return await change_slot_visibility(address, False, request)

    @admin.post("/posts/{post_id}/hide")
    async def hide(post_id: str, request: Request):
        return await change_visibility(post_id, True, request)

    @admin.post("/posts/{post_id}/unhide")
    async def unhide(post_id: str, request: Request):
        return await change_visibility(post_id, False, request)

    app.include_router(admin)
    app.include_router(peer_router)
    return app


async def checkpoint_loop(
    store: Store, settings: Settings, stop: asyncio.Event, interval_seconds: float = 5
) -> None:
    """Create signed tree heads after the configured entry or time interval."""
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval_seconds)
            continue
        except (TimeoutError, asyncio.TimeoutError):
            pass
        signing_key = os.getenv("CHAUPAL_TRANSPARENCY_SIGNING_KEY")
        if not signing_key:
            continue
        try:
            count = store.db.execute("SELECT count(*) FROM transparency_entries").fetchone()[0]
            latest = store.latest_tree_head()
            due_by_size = (
                count - (latest["tree_size"] if latest else 0)
                >= settings.transparency_checkpoint_entries
            )
            due_by_time = (
                latest is None
                or int(time.time()) - latest["timestamp"]
                >= settings.transparency_checkpoint_seconds
            )
            if count and (due_by_size or due_by_time):
                store.save_tree_head(signing_key)
        except Exception:
            logger.exception("transparency checkpoint creation failed")


def relay_info(settings: Settings) -> dict:
    return {
        "name": settings.name,
        "description": settings.description,
        "software": "https://github.com/IMGIITRoorkee/mergefest-nostr",
        "version": __version__,
        "supported_nips": [1, 5, 11, 40, 52, 77, 88, 98],
        "limitation": {
            "max_message_length": settings.max_message_bytes,
            "max_limit": settings.max_limit,
            "max_subscriptions": settings.max_subscriptions,
            "restricted_writes": True,
        },
    }
