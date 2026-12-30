"""The web server: the relay's WebSocket plus a few HTTP endpoints.

Run it with:

    uvicorn chaupal.app:create_app --factory --reload
"""

import asyncio
import hmac
import json
import logging
import secrets
import sqlite3
from contextlib import asynccontextmanager, closing, suppress
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, RedirectResponse, Response
from pydantic import BaseModel, Field

from . import __version__, registrations
from .auth import pubkey_from_header
from .calendar import CALENDAR_KINDS, build_ics
from .config import Settings
from .events import HEX_64
from .feedback import router as feedback_router
from .peer import router as peer_router
from .relay import Relay
from .signin import (
    COOKIE_NAME,
    LOGIN_COOKIE_NAME,
    LOGIN_COOKIE_PATH,
    SIGN_IN_SECONDS,
    account_id,
    challenge_for,
    new_state,
    new_verifier,
    token_hash,
)
from .store import HOUSEKEEPING_BUSY_SECONDS, Store

TRENDING_CACHE_SECONDS = 60
HOUSEKEEPING_BATCH_PAUSE_SECONDS = 0.02
HOUSEKEEPING_MAX_VACUUM_STEPS = 200
HOUSEKEEPING_BUSY_RETRIES = 5

log = logging.getLogger(__name__)


def _log_unless_locked(error: sqlite3.OperationalError) -> bool:
    locked = str(error).lower() == "database is locked"
    if not locked:
        log.exception("SQLite error during housekeeping")
    return locked


async def _run_housekeeping_step(store: Store, fn):
    if not store.path or store.path == ":memory:":
        return fn(store.db)

    def call():
        with closing(sqlite3.connect(store.path, timeout=HOUSEKEEPING_BUSY_SECONDS)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON")
            return fn(conn)

    future = asyncio.get_running_loop().run_in_executor(None, call)
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        with suppress(Exception):
            await asyncio.shield(future)
        raise


async def _run_housekeeping_cycle(store: Store, settings: Settings, owner: str) -> None:
    claimed = False
    for attempt in range(HOUSEKEEPING_BUSY_RETRIES):
        try:
            claimed = await _run_housekeeping_step(
                store,
                lambda conn: store.claim_housekeeping_lease(
                    owner, interval=settings.housekeeping_interval, db=conn
                ),
            )
            break
        except sqlite3.OperationalError as error:
            if not _log_unless_locked(error) or attempt == HOUSEKEEPING_BUSY_RETRIES - 1:
                return
            await asyncio.sleep(0.1)
    if not claimed:
        return

    completed = False
    deleted_any = False
    try:
        more = True
        while more:
            retries = 0
            while True:
                try:
                    batch_stats, more = await _run_housekeeping_step(
                        store,
                        lambda conn: store.housekeep_batch(
                            owner, batch_size=settings.housekeeping_batch_size, db=conn
                        ),
                    )
                    break
                except sqlite3.OperationalError as error:
                    retries += 1
                    if not _log_unless_locked(error) or retries >= HOUSEKEEPING_BUSY_RETRIES:
                        return
                    await asyncio.sleep(0.1)
            if batch_stats.total_events > 0:
                deleted_any = True
            if more:
                await asyncio.sleep(HOUSEKEEPING_BATCH_PAUSE_SECONDS)

        did_vacuum = False
        for _ in range(HOUSEKEEPING_MAX_VACUUM_STEPS):
            retries = 0
            while True:
                try:
                    had_more = await _run_housekeeping_step(
                        store, lambda conn: store.vacuum_step(owner, db=conn)
                    )
                    break
                except sqlite3.OperationalError as error:
                    retries += 1
                    if not _log_unless_locked(error) or retries >= HOUSEKEEPING_BUSY_RETRIES:
                        return
                    await asyncio.sleep(0.1)
            if had_more:
                did_vacuum = True
                await asyncio.sleep(HOUSEKEEPING_BATCH_PAUSE_SECONDS)
            else:
                break

        if deleted_any or did_vacuum:
            try:
                await _run_housekeeping_step(store, lambda conn: store.checkpoint_passive(db=conn))
            except sqlite3.OperationalError as error:
                _log_unless_locked(error)
        completed = True
    finally:
        try:
            await _run_housekeeping_step(
                store,
                lambda conn: store.finish_housekeeping_lease(owner, completed=completed, db=conn),
            )
        except sqlite3.OperationalError as error:
            _log_unless_locked(error)


async def _housekeeping_loop(store: Store, settings: Settings) -> None:
    owner = secrets.token_hex(8)
    jitter = min(secrets.randbelow(1000) / 1000.0, settings.housekeeping_interval * 0.1)
    await asyncio.sleep(jitter)
    while True:
        try:
            await _run_housekeeping_cycle(store, settings, owner)
        except Exception:
            log.exception("unexpected error during housekeeping")
        await asyncio.sleep(settings.housekeeping_interval)


class HidePost(BaseModel):
    reason: str = Field(default="", max_length=280)


def create_app(
    settings: Settings | None = None, *, oauth_transport: httpx.AsyncBaseTransport | None = None
) -> FastAPI:
    """`oauth_transport` lets tests answer the provider's requests in-process."""
    settings = settings or Settings.from_env()
    settings.check()
    store = Store(settings.db_path)
    relay = Relay(store, settings)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        task = asyncio.create_task(_housekeeping_loop(store, settings))
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    app = FastAPI(title="Chaupal", version=__version__, lifespan=lifespan)
    app.include_router(feedback_router(store, settings))
    app.state.settings = settings
    app.state.store = store
    registrations.install(app, store)
    app.state.relay = relay

    # Nostr apps on other sites need to read nostr.json and the relay info (NIP-05, NIP-11).
    # Date is exposed so the web app can compare its clock with ours and warn when it's wrong.
    app.add_middleware(
        CORSMiddleware, allow_origins=["*"], allow_methods=["GET"], expose_headers=["Date"]
    )

    @app.websocket("/")
    async def websocket(websocket: WebSocket):
        await relay.serve(websocket)

    if relay.metrics is not None:
        expected = settings.metrics_token.encode()

        @app.get("/metrics", include_in_schema=False)
        async def metrics(request: Request):
            scheme, _, token = request.headers.get("authorization", "").partition(" ")
            if scheme.lower() != "bearer" or not secrets.compare_digest(token.encode(), expected):
                raise HTTPException(
                    401, "Metrics token required", headers={"WWW-Authenticate": "Bearer"}
                )
            clients = relay.clients
            return Response(
                relay.metrics.render(len(clients), sum(len(c.subscriptions) for c in clients)),
                media_type="text/plain; version=0.0.4; charset=utf-8",
                headers={"Cache-Control": "no-store"},
            )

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
        result = {"names": {m["handle"]: m["pubkey"] for m in members}}
        if settings.public_url is not None:
            result["relays"] = {m["pubkey"]: [settings.public_url] for m in members}
        return result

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

    trending_cache: dict[str, object] = {"at": None, "tags": []}

    @app.get("/api/trending")
    async def trending():
        now = store.now()
        cached_at = trending_cache["at"]
        if cached_at is None or abs(now - cached_at) >= TRENDING_CACHE_SECONDS:
            trending_cache["tags"] = store.trending_tags()
            trending_cache["at"] = now
        return {"tags": trending_cache["tags"]}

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

    @app.get("/api/auth/status")
    async def auth_status(request: Request):
        # The web app uses these to show the sign-in link, or say that this browser is signed in.
        # It can't read the cookie itself, because the cookie is HttpOnly.
        cookie = request.cookies.get(COOKIE_NAME)
        return {
            "sign_in_required": not settings.open_join and settings.oauth_enabled,
            "signed_in": bool(cookie) and store.sign_in_waiting(token_hash(cookie)),
        }

    @app.get("/api/auth/login")
    async def sign_in_start(request: Request):
        if not settings.oauth_enabled:
            raise HTTPException(404, "sign-in is not set up on this server")
        state, verifier = new_state(), new_verifier()
        login_cookie = secrets.token_urlsafe(32)
        store.save_pending_sign_in(state, verifier, token_hash(login_cookie))
        query = urlencode(
            {
                "response_type": "code",
                "client_id": settings.oauth_client_id,
                "redirect_uri": settings.oauth_redirect_uri,
                "scope": "openid",
                "state": state,
                "code_challenge": challenge_for(verifier),
                "code_challenge_method": "S256",
            }
        )
        separator = "&" if "?" in settings.oauth_authorize_url else "?"
        response = RedirectResponse(f"{settings.oauth_authorize_url}{separator}{query}", 303)
        response.set_cookie(
            LOGIN_COOKIE_NAME,
            login_cookie,
            max_age=SIGN_IN_SECONDS,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https",
            path=LOGIN_COOKIE_PATH,
        )
        return response

    @app.get("/api/auth/callback")
    async def sign_in_callback(request: Request, code: str = "", state: str = "", error: str = ""):
        if not settings.oauth_enabled:
            raise HTTPException(404, "sign-in is not set up on this server")
        if error or not code or not state:
            return PlainTextResponse("Sign-in was cancelled. Try again.\n", status_code=400)
        pending = store.peek_pending_sign_in(state)
        if pending is None:
            return PlainTextResponse(
                "This sign-in has expired or was already used. Try again.\n", status_code=400
            )
        verifier, binding = pending
        started_here = request.cookies.get(LOGIN_COOKIE_NAME, "")
        if not started_here or not hmac.compare_digest(binding, token_hash(started_here)):
            return PlainTextResponse(
                "Open the sign-in in the same browser where you started it.\n", status_code=400
            )
        store.forget_pending_sign_in(state)

        try:
            async with httpx.AsyncClient(
                transport=oauth_transport, timeout=10, headers={"User-Agent": "chaupal"}
            ) as client:
                token = await client.post(
                    settings.oauth_token_url,
                    data={
                        "grant_type": "authorization_code",
                        "code": code,
                        "redirect_uri": settings.oauth_redirect_uri,
                        "client_id": settings.oauth_client_id,
                        "client_secret": settings.oauth_client_secret,
                        "code_verifier": verifier,
                    },
                    headers={"Accept": "application/json"},
                )
                token.raise_for_status()
                info = await client.get(
                    settings.oauth_userinfo_url,
                    headers={"Authorization": f"Bearer {token.json()['access_token']}"},
                )
                info.raise_for_status()
                subject = info.json()["sub"]
        except (httpx.HTTPError, KeyError, ValueError, TypeError):
            return PlainTextResponse(
                "Could not finish signing in with the institute's login. Try again later.\n",
                status_code=502,
            )
        if not isinstance(subject, str) or not subject:
            return PlainTextResponse("The login did not say who you are.\n", status_code=502)

        # Only the keyed form of the id is kept, and the cookie only carries a random value.
        cookie_value = secrets.token_urlsafe(32)
        store.save_sign_in(token_hash(cookie_value), account_id(settings.secret, subject))
        response = RedirectResponse(settings.web_url, status_code=303)
        response.delete_cookie(LOGIN_COOKIE_NAME, path=LOGIN_COOKIE_PATH)
        response.set_cookie(
            COOKIE_NAME,
            cookie_value,
            max_age=SIGN_IN_SECONDS,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https",
            path="/api",
        )
        return response

    @app.post("/api/join")
    async def join(request: Request):
        if not settings.open_join and not settings.oauth_enabled:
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

        if settings.open_join:
            try:
                store.add_member(pubkey, handle.strip().lower(), check_protected=True)
            except ValueError as error:
                return JSONResponse({"error": str(error)}, 409)
            return JSONResponse(store.member(pubkey), 201)

        # Joining needs a sign-in. The cookie proves it, and is used up by the join.
        cookie = request.cookies.get(COOKIE_NAME)
        if not cookie:
            return JSONResponse({"error": "sign in with your institute account first"}, 401)
        try:
            store.join_with_sign_in(token_hash(cookie), pubkey, handle.strip().lower())
        except PermissionError as error:
            return JSONResponse({"error": str(error)}, 401)
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 409)
        response = JSONResponse(store.member(pubkey), 201)
        response.delete_cookie(COOKIE_NAME, path="/api")
        return response

    @app.get("/api/me/hidden-posts")
    async def hidden_posts(request: Request):
        pubkey, _ = pubkey_from_header(
            request.headers.get("authorization"), str(request.url), "GET", exact_url=True
        )
        if not pubkey:
            raise HTTPException(401, "signed request required")
        return JSONResponse(store.hidden_notices(pubkey), headers={"Cache-Control": "no-store"})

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

    async def change_visibility(post_id: str, hidden: bool, reason: str = ""):
        if not store.set_hidden(post_id, hidden, reason):
            raise HTTPException(404, "post not found")
        relay.wake()  # every process's feed reader sends the new version
        return {"id": post_id, "hidden": hidden}

    async def change_slot_visibility(address: str, hidden: bool):
        if not store.set_hidden_address(address, hidden):
            raise HTTPException(404, "profile or event not found")
        relay.wake()

    @admin.post("/slots/hide")
    async def hide_slot(address: str):
        return await change_slot_visibility(address, True)

    @admin.post("/slots/unhide")
    async def unhide_slot(address: str):
        return await change_slot_visibility(address, False)

    @admin.post("/posts/{post_id}/hide")
    async def hide(post_id: str, body: HidePost | None = None):
        return await change_visibility(post_id, True, body.reason if body else "")

    @admin.post("/posts/{post_id}/unhide")
    async def unhide(post_id: str):
        return await change_visibility(post_id, False)

    @admin.post("/slots/dismiss")
    async def dismiss_slot(address: str):
        if not store.dismiss_slot(address):
            raise HTTPException(404, "report target not found")
        return {"address": address, "dismissed": True}

    @admin.post("/posts/{post_id}/dismiss")
    async def dismiss_post(post_id: str):
        if not store.dismiss_post(post_id):
            raise HTTPException(404, "report target not found")
        return {"id": post_id, "dismissed": True}

    app.include_router(admin)
    app.include_router(peer_router)
    return app


def relay_info(settings: Settings) -> dict:
    return {
        "name": settings.name,
        "description": settings.description,
        "software": "https://github.com/IMGIITRoorkee/mergefest-nostr",
        "version": __version__,
        "supported_nips": [1, 5, 11, 40, 45, 52, 77, 88, 98],
        "limitation": {
            "max_message_length": settings.max_message_bytes,
            "max_limit": settings.max_limit,
            "max_subscriptions": settings.max_subscriptions,
            "restricted_writes": True,
        },
    }
