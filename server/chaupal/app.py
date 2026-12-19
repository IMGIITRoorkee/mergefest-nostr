"""The web server: the relay's WebSocket plus a few HTTP endpoints.

Run it with:

    uvicorn chaupal.app:create_app --factory --reload
"""

import asyncio
import json
import time
from contextlib import asynccontextmanager

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, Response

from . import __version__
from .auth import pubkey_from_header
from .calendar import CALENDAR_KINDS, build_ics
from .config import Settings
from .events import HEX_64, check_event
from .relay import Relay
from .scheduler import Scheduler
from .store import Store


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    store = Store(settings.db_path)
    relay = Relay(store, settings)
    scheduler = Scheduler(store, relay)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        # Release scheduled posts for as long as the server runs.
        stop = asyncio.Event()
        task = asyncio.create_task(scheduler.run(stop))
        try:
            yield
        finally:
            stop.set()
            await task

    app = FastAPI(title="Chaupal", version=__version__, lifespan=lifespan)
    app.state.settings = settings
    app.state.store = store
    app.state.relay = relay
    app.state.scheduler = scheduler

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

    # Scheduled posts (issue #46). The browser signs the post now, dated when it should go
    # out, and the relay keeps it to itself until then: only its author can list it.

    @app.post("/api/scheduled")
    async def schedule_post(request: Request):
        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "POST"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            body = {}
        event = body.get("event")
        supersedes = body.get("supersedes")
        if not isinstance(event, dict):
            return JSONResponse({"error": "send a signed event"}, 400)
        if "publish_at" in body:
            return JSONResponse(
                {"error": "the schedule time is the signed event's created_at"}, 400
            )
        if supersedes is not None and (
            not isinstance(supersedes, str) or not HEX_64.fullmatch(supersedes)
        ):
            return JSONResponse({"error": "supersedes must be a 64-character event id"}, 400)
        if event.get("pubkey") != pubkey:
            return JSONResponse({"error": "authenticated key must match event author"}, 403)
        if len(json.dumps(event, ensure_ascii=False).encode("utf-8")) > settings.max_message_bytes:
            return JSONResponse({"error": "event is too big"}, 413)
        # A scheduled post is dated in the future, up to the scheduling horizon.
        problem = check_event(event, settings.scheduled_max_horizon_seconds)
        if problem:
            return JSONResponse({"error": problem}, 400)
        if event["kind"] != 1:
            return JSONResponse({"error": "only posts (kind 1) can be scheduled"}, 400)
        now = int(time.time())
        if (
            event["created_at"] <= now
            or event["created_at"] > now + settings.scheduled_max_horizon_seconds
        ):
            return JSONResponse(
                {"error": "created_at must be in the future within the scheduling horizon"}, 400
            )
        if not store.member(pubkey):
            return JSONResponse({"error": "only members can schedule posts"}, 403)
        try:
            created = store.schedule_event(
                event, now, settings.scheduled_max_pending_per_author, supersedes
            )
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 409)
        return JSONResponse({"id": event["id"]}, 201 if created else 200)

    @app.get("/api/scheduled")
    async def scheduled_posts(request: Request):
        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "GET"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)
        return {"scheduled": store.scheduled_for_author(pubkey)}

    @app.delete("/api/scheduled/{event_id}")
    async def cancel_scheduled(event_id: str, request: Request):
        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "DELETE"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)
        status = store.cancel_scheduled(event_id, pubkey)
        if status == "published":
            return JSONResponse({"error": "this post has already been published"}, 409)
        if status == "missing":
            return JSONResponse({"error": "no scheduled post with this id"}, 404)
        return {"status": status}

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

    async def change_visibility(post_id: str, hidden: bool):
        if not store.set_hidden(post_id, hidden):
            raise HTTPException(404, "post not found")
        relay.wake()  # every process's feed reader sends the new version
        return {"id": post_id, "hidden": hidden}

    @admin.post("/posts/{post_id}/hide")
    async def hide(post_id: str):
        return await change_visibility(post_id, True)

    @admin.post("/posts/{post_id}/unhide")
    async def unhide(post_id: str):
        return await change_visibility(post_id, False)

    app.include_router(admin)
    return app


def relay_info(settings: Settings) -> dict:
    return {
        "name": settings.name,
        "description": settings.description,
        "software": "https://github.com/IMGIITRoorkee/mergefest-nostr",
        "version": __version__,
        "supported_nips": [1, 5, 11, 40, 52, 98],
        "limitation": {
            "max_message_length": settings.max_message_bytes,
            "max_limit": settings.max_limit,
            "restricted_writes": True,
        },
    }
