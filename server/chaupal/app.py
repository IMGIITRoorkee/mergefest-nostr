"""The web server: the relay's WebSocket plus a few HTTP endpoints.

Run it with:

    uvicorn chaupal.app:create_app --factory --reload
"""

import asyncio
import json
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse

from . import __version__
from .auth import pubkey_from_header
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
    outbox_stop = asyncio.Event()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        task = asyncio.create_task(scheduler.run())
        outbox_task = asyncio.create_task(relay.run_outbox(outbox_stop))
        try:
            yield
        finally:
            scheduler.stop()
            outbox_stop.set()
            await task
            await outbox_task
            store.close()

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
        except ValueError:
            body = None
        handle = body.get("handle") if isinstance(body, dict) else None
        if not isinstance(handle, str):
            return JSONResponse({"error": 'send a JSON body like {"handle": "meera"}'}, 400)

        try:
            store.add_member(pubkey, handle.strip().lower(), check_protected=True)
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 409)
        return JSONResponse(store.member(pubkey), 201)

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
        event = body.get("event") if isinstance(body, dict) else None
        publish_at = body.get("publish_at") if isinstance(body, dict) else None
        supersedes = body.get("supersedes") if isinstance(body, dict) else None
        if (
            not isinstance(event, dict)
            or isinstance(publish_at, bool)
            or not isinstance(publish_at, int)
        ):
            return JSONResponse({"error": "send event and integer publish_at"}, 400)
        if supersedes is not None and (
            not isinstance(supersedes, str) or not HEX_64.fullmatch(supersedes)
        ):
            return JSONResponse({"error": "supersedes must be a 64-character event id"}, 400)
        if event.get("pubkey") != pubkey:
            return JSONResponse({"error": "authenticated key must match event author"}, 403)
        problem = check_event(event, settings.max_future_seconds)
        if problem:
            return JSONResponse({"error": problem}, 400)
        if len(json.dumps(event, ensure_ascii=False).encode("utf-8")) > settings.max_message_bytes:
            return JSONResponse({"error": "event is too big"}, 413)
        now = int(time.time())
        if publish_at <= now or publish_at > now + settings.scheduled_max_horizon_seconds:
            return JSONResponse({"error": "publish_at is outside the scheduling horizon"}, 400)
        if not store.member(pubkey):
            return JSONResponse({"error": "only members can schedule posts"}, 403)
        try:
            created = store.schedule_event(
                event, publish_at, now, settings.scheduled_max_pending_per_author, supersedes
            )
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 409)
        return JSONResponse({"id": event["id"], "publish_at": publish_at}, 201 if created else 200)

    @app.get("/api/scheduled")
    async def scheduled_posts(request: Request):
        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "GET"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)
        return {"scheduled": store.scheduled_events_for_author(pubkey)}

    @app.delete("/api/scheduled/{event_id}")
    async def cancel_scheduled(event_id: str, request: Request):
        pubkey, problem = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "DELETE"
        )
        if not pubkey:
            return JSONResponse({"error": problem}, 401)
        status = store.cancel_schedule(event_id, pubkey, int(time.time()))
        if status in ("missing", "published", "rejected", "publishing"):
            return JSONResponse(
                {"error": "schedule not found or no longer cancellable"},
                404 if status == "missing" else 409,
            )
        return {"status": status}

    return app


def relay_info(settings: Settings) -> dict:
    return {
        "name": settings.name,
        "description": settings.description,
        "software": "https://github.com/IMGIITRoorkee/mergefest-nostr",
        "version": __version__,
        "supported_nips": [1, 5, 11, 98],
        "limitation": {
            "max_message_length": settings.max_message_bytes,
            "max_limit": settings.max_limit,
            "restricted_writes": True,
        },
    }
