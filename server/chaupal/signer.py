"""NIP-46 remote signer for club keys + /api/clubs/* management HTTP API.

Runs as a separate process (`python -m chaupal.signer`) with its own encrypted SQLite DB
(`CHAUPAL_SIGNER_DB`) so the relay never holds club secret keys.

Key invariants:
- Non-members sending kind 24133 requests are silently ignored (no reply signed by the club
  key, so junk traffic cannot exhaust the club's 30/min relay rate limit).
- Per-member request rate limiting prevents a single club member from exhausting the club's
  quota.
- For `sign_event`, the signer validates kind and timestamp, overwrites any client `posted-by`
  tag with the verified requester pubkey, signs the event, and publishes it directly to the
  relay before replying. If the relay refuses the publish, the signer replies with an error
  and never returns the signed event.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import time
from collections import defaultdict, deque
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager

import uvicorn
import websockets
from fastapi import FastAPI, HTTPException, Request

from .auth import pubkey_from_header
from .events import check_event, is_int, sign_event
from .nip44 import decrypt, encrypt, get_conversation_key
from .signer_store import SignerStore

log = logging.getLogger(__name__)

NIP46_KIND = 24133
MEMBER_ALLOWED_KINDS = frozenset({1, 1068, 31922, 31923})
ADMIN_ALLOWED_KINDS = MEMBER_ALLOWED_KINDS | frozenset({0, 34550})
MAX_TIMESTAMP_SKEW = 60
DEFAULT_MEMBER_RATE_LIMIT = 5

PublishFn = Callable[[dict], Awaitable[tuple[bool, str]]]


class ClubSigner:
    """Stateless-membership NIP-46 request processor backed by SignerStore."""

    def __init__(
        self,
        store: SignerStore,
        *,
        max_requests_per_member_per_minute: int = DEFAULT_MEMBER_RATE_LIMIT,
        clock: Callable[[], float] = time.monotonic,
        now: Callable[[], float] = time.time,
    ) -> None:
        self.store = store
        self.max_requests_per_member_per_minute = max_requests_per_member_per_minute
        self.clock = clock
        self.now = now
        self._member_windows: dict[tuple[str, str], deque[float]] = defaultdict(deque)
        self._seen_events: dict[str, int] = {}

    def _within_member_limit(self, club_pubkey: str, member_pubkey: str) -> bool:
        now_mono = self.clock()
        bucket = self._member_windows[(club_pubkey, member_pubkey)]
        while bucket and bucket[0] <= now_mono - 60:
            bucket.popleft()
        if len(bucket) >= self.max_requests_per_member_per_minute:
            return False
        bucket.append(now_mono)
        return True

    def _target_club(self, event: dict) -> str | None:
        for tag in event.get("tags", []):
            if len(tag) >= 2 and tag[0] == "p":
                candidate = tag[1].lower()
                if self.store.get_club(candidate) is not None:
                    return candidate
        return None

    def _is_seen_event(self, event_id: str, now_ts: int) -> bool:
        cutoff = now_ts - (2 * MAX_TIMESTAMP_SKEW)
        stale = [eid for eid, seen_at in self._seen_events.items() if seen_at < cutoff]
        for eid in stale:
            del self._seen_events[eid]
        if event_id in self._seen_events:
            return True
        self._seen_events[event_id] = now_ts
        return False

    async def handle_event(self, event: dict, publish_fn: PublishFn) -> dict | None:
        """Process one incoming kind 24133 event. Returns a signed reply event, or None to drop."""
        if check_event(event) is not None or event.get("kind") != NIP46_KIND:
            return None

        now_ts = int(self.now())
        if abs(event["created_at"] - now_ts) > MAX_TIMESTAMP_SKEW:
            return None

        club_pubkey = self._target_club(event)
        if club_pubkey is None:
            return None

        requester = event["pubkey"].lower()
        # Live DB check on every request -> immediate revocation, and silent drop for non-members
        # so junk requests never burn the club key's relay rate-limit slots.
        role = self.store.member_role(club_pubkey, requester)
        if role is None:
            return None

        # Drop replayed kind 24133 events before counting them against the member's limit.
        if self._is_seen_event(event["id"], now_ts):
            return None

        if not self._within_member_limit(club_pubkey, requester):
            return None

        club_secret = self.store.get_secret_hex(club_pubkey)
        if club_secret is None:
            return None

        conv_key = get_conversation_key(club_secret, requester)
        try:
            plaintext = decrypt(event["content"], conv_key)
            request = json.loads(plaintext)
        except (ValueError, json.JSONDecodeError):
            return None

        if not isinstance(request, dict) or not isinstance(request.get("id"), str):
            return None

        req_id = request["id"]
        method = request.get("method")
        params = request.get("params") if isinstance(request.get("params"), list) else []

        reply = await self._dispatch(
            req_id=req_id,
            method=method,
            params=params,
            club_pubkey=club_pubkey,
            club_secret=club_secret,
            requester=requester,
            role=role,
            publish_fn=publish_fn,
        )
        encrypted_reply = encrypt(json.dumps(reply, separators=(",", ":")), conv_key)
        return sign_event(
            club_secret,
            NIP46_KIND,
            encrypted_reply,
            tags=[["p", requester]],
            created_at=int(self.now()),
        )

    async def _dispatch(
        self,
        *,
        req_id: str,
        method: object,
        params: list,
        club_pubkey: str,
        club_secret: str,
        requester: str,
        role: str,
        publish_fn: PublishFn,
    ) -> dict:
        if method == "connect":
            return {"id": req_id, "result": "ack"}
        if method == "get_public_key":
            return {"id": req_id, "result": club_pubkey}
        if method != "sign_event":
            return {"id": req_id, "error": f"unsupported method: {method}"}

        if not params:
            return {"id": req_id, "error": "missing event template"}
        raw_template = params[0]
        if isinstance(raw_template, str):
            try:
                template = json.loads(raw_template)
            except json.JSONDecodeError:
                return {"id": req_id, "error": "invalid event template JSON"}
        elif isinstance(raw_template, dict):
            template = raw_template
        else:
            return {"id": req_id, "error": "event template must be JSON object or string"}

        if not isinstance(template, dict):
            return {"id": req_id, "error": "event template must be an object"}

        kind = template.get("kind")
        if not is_int(kind):
            return {"id": req_id, "error": "kind must be an integer"}
        allowed = ADMIN_ALLOWED_KINDS if role == "admin" else MEMBER_ALLOWED_KINDS
        if kind not in allowed:
            return {"id": req_id, "error": f"kind {kind} is not allowed for role {role}"}

        content = template.get("content", "")
        if not isinstance(content, str):
            return {"id": req_id, "error": "content must be a string"}

        raw_tags = template.get("tags", [])
        if not isinstance(raw_tags, list) or not all(
            isinstance(t, list) and all(isinstance(item, str) for item in t) for t in raw_tags
        ):
            return {"id": req_id, "error": "tags must be a list of string lists"}

        now_ts = int(self.now())
        created_at = template.get("created_at", now_ts)
        if not is_int(created_at) or abs(created_at - now_ts) > MAX_TIMESTAMP_SKEW:
            return {"id": req_id, "error": "created_at is outside the allowed window"}

        # Strip any client-supplied posted-by tag and stamp the verified requester pubkey.
        clean_tags = [t for t in raw_tags if not (t and t[0] == "posted-by")]
        clean_tags.append(["posted-by", requester])

        signed = sign_event(club_secret, kind, content, tags=clean_tags, created_at=created_at)
        ok, message = await publish_fn(signed)
        if not ok:
            # Never return the signed event if the relay refused it.
            return {"id": req_id, "error": f"relay refused: {message or 'unknown error'}"}

        self.store.record_audit(signed["id"], club_pubkey, requester, kind, signed["created_at"])
        return {"id": req_id, "result": json.dumps(signed, separators=(",", ":"))}


class ClubRelayWorker:
    """Maintains one WebSocket connection per managed club to the campus relay."""

    def __init__(
        self, signer: ClubSigner, relay_ws_url: str, *, poll_interval: float = 5.0
    ) -> None:
        self.signer = signer
        self.relay_ws_url = relay_ws_url
        self.poll_interval = poll_interval
        self._tasks: dict[str, asyncio.Task] = {}
        self._poll_task: asyncio.Task | None = None
        self._stopped = False

    def _sync_clubs(self) -> None:
        for club in self.signer.store.list_clubs():
            self.ensure_club(club["pubkey"])

    def start_all(self) -> None:
        self._sync_clubs()
        if self._poll_task is None or self._poll_task.done():
            self._poll_task = asyncio.create_task(self._poll_new_clubs())

    async def _poll_new_clubs(self) -> None:
        while not self._stopped:
            await asyncio.sleep(self.poll_interval)
            try:
                self._sync_clubs()
            except Exception:
                log.exception("failed polling signer DB for new clubs")

    def ensure_club(self, club_pubkey: str) -> None:
        pk = club_pubkey.lower()
        if pk in self._tasks and not self._tasks[pk].done():
            return
        self._tasks[pk] = asyncio.create_task(self._run_club(pk))

    async def stop_all(self) -> None:
        self._stopped = True
        tasks = list(self._tasks.values())
        if self._poll_task is not None:
            tasks.append(self._poll_task)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._poll_task = None

    async def _run_club(self, club_pubkey: str) -> None:
        sub_id = f"nip46-{club_pubkey[:12]}"
        while not self._stopped:
            try:
                async with websockets.connect(self.relay_ws_url) as ws:
                    since = int(time.time()) - 10
                    await ws.send(
                        json.dumps(
                            [
                                "REQ",
                                sub_id,
                                {"kinds": [NIP46_KIND], "#p": [club_pubkey], "since": since},
                            ]
                        )
                    )
                    pending_ok: dict[str, asyncio.Future[tuple[bool, str]]] = {}

                    async def publish_and_wait(
                        signed_event: dict,
                        _ws=ws,
                        _pending=pending_ok,
                    ) -> tuple[bool, str]:
                        loop = asyncio.get_running_loop()
                        fut: asyncio.Future[tuple[bool, str]] = loop.create_future()
                        _pending[signed_event["id"]] = fut
                        await _ws.send(json.dumps(["EVENT", signed_event]))
                        try:
                            return await asyncio.wait_for(fut, timeout=10.0)
                        except asyncio.TimeoutError:
                            return False, "timed out waiting for relay OK"
                        finally:
                            _pending.pop(signed_event["id"], None)

                    async for raw in ws:
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(msg, list) or len(msg) < 2:
                            continue
                        if msg[0] == "OK" and len(msg) >= 4:
                            fut = pending_ok.get(msg[1])
                            if fut and not fut.done():
                                fut.set_result((bool(msg[2]), str(msg[3])))
                        elif msg[0] == "EVENT" and len(msg) >= 3 and isinstance(msg[2], dict):
                            asyncio.create_task(self._handle_incoming(ws, msg[2], publish_and_wait))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("signer websocket for %s disconnected: %s", club_pubkey[:12], exc)
                await asyncio.sleep(2.0)

    async def _handle_incoming(self, ws, event: dict, publish_fn: PublishFn) -> None:
        try:
            reply = await self.signer.handle_event(event, publish_fn)
            if reply is not None:
                await ws.send(json.dumps(["EVENT", reply]))
        except Exception:
            log.exception("failed handling NIP-46 request %s", event.get("id", "?"))


def _require_auth(request: Request, body: bytes | None = None) -> str:
    # Honor X-Forwarded-Proto when running behind a reverse proxy that forwards Host + scheme.
    url = str(request.url)
    forwarded_proto = request.headers.get("x-forwarded-proto")
    if forwarded_proto and url.startswith("http://") and forwarded_proto.lower() == "https":
        url = "https://" + url[len("http://") :]
    pubkey, problem = pubkey_from_header(
        request.headers.get("authorization"),
        url,
        request.method,
        exact_url=True,
        body=body,
    )
    if not pubkey:
        raise HTTPException(status_code=401, detail=problem)
    return pubkey.lower()


def create_signer_app(
    store: SignerStore,
    *,
    relay_admins: frozenset[str] = frozenset(),
    relay_ws_url: str | None = None,
    on_club_created: Callable[[str], None] | None = None,
) -> FastAPI:
    admins = frozenset(pk.lower() for pk in relay_admins)
    worker: ClubRelayWorker | None = None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        nonlocal worker
        if relay_ws_url:
            worker = ClubRelayWorker(ClubSigner(store), relay_ws_url)
            worker.start_all()
        try:
            yield
        finally:
            if worker is not None:
                await worker.stop_all()

    app = FastAPI(title="Chaupal Club Signer", lifespan=lifespan)

    def _require_club_admin_or_relay_admin(caller: str, club_pubkey: str) -> bool:
        is_relay_admin = caller in admins
        if is_relay_admin:
            return True
        if store.member_role(club_pubkey, caller) == "admin":
            return False
        raise HTTPException(status_code=403, detail="club admin or relay admin required")

    @app.get("/api/clubs/mine")
    async def my_clubs(request: Request) -> dict:
        caller = _require_auth(request)
        return {"clubs": store.clubs_for_member(caller)}

    @app.post("/api/clubs", status_code=201)
    async def create_club(request: Request) -> dict:
        body = await request.body()
        caller = _require_auth(request, body=body)
        if caller not in admins:
            raise HTTPException(status_code=403, detail="relay admin required")
        try:
            payload = json.loads(body) if body else {}
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail="invalid JSON body") from exc
        name = str(payload.get("name", "")).strip()
        initial_admins = payload.get("admins", [])
        if not isinstance(initial_admins, list):
            raise HTTPException(status_code=400, detail="admins must be a list of hex pubkeys")
        try:
            created = store.create_club(name, caller, initial_admins)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if worker is not None:
            worker.ensure_club(created["pubkey"])
        if on_club_created is not None:
            on_club_created(created["pubkey"])
        return created

    @app.get("/api/clubs/{club_pubkey}/members")
    async def list_members(club_pubkey: str, request: Request) -> dict:
        caller = _require_auth(request)
        if store.get_club(club_pubkey) is None:
            raise HTTPException(status_code=404, detail="club not found")
        _require_club_admin_or_relay_admin(caller, club_pubkey)
        return {"members": store.list_members(club_pubkey)}

    @app.post("/api/clubs/{club_pubkey}/members", status_code=201)
    async def add_member(club_pubkey: str, request: Request) -> dict:
        body = await request.body()
        caller = _require_auth(request, body=body)
        if store.get_club(club_pubkey) is None:
            raise HTTPException(status_code=404, detail="club not found")
        is_relay_admin = _require_club_admin_or_relay_admin(caller, club_pubkey)
        try:
            payload = json.loads(body) if body else {}
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail="invalid JSON body") from exc
        member_pk = str(payload.get("pubkey", "")).strip().lower()
        role = str(payload.get("role", "member")).strip().lower()
        try:
            added = store.add_member(
                club_pubkey, member_pk, role, caller, is_relay_admin=is_relay_admin
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return added

    @app.delete("/api/clubs/{club_pubkey}/members/{member_pubkey}")
    async def remove_member(club_pubkey: str, member_pubkey: str, request: Request) -> dict:
        caller = _require_auth(request)
        if store.get_club(club_pubkey) is None:
            raise HTTPException(status_code=404, detail="club not found")
        is_relay_admin = _require_club_admin_or_relay_admin(caller, club_pubkey)
        try:
            store.remove_member(club_pubkey, member_pubkey, caller, is_relay_admin=is_relay_admin)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        return {"removed": member_pubkey.lower()}

    return app


def _store_from_env() -> SignerStore:
    db_path = os.environ.get("CHAUPAL_SIGNER_DB", "signer.db")
    master_key = os.environ.get("CHAUPAL_SIGNER_KEY", "")
    if len(master_key) < 32:
        raise SystemExit(
            "CHAUPAL_SIGNER_KEY must be set to at least 32 characters. "
            'Generate one with: python -c "import secrets; print(secrets.token_hex(32))"'
        )
    try:
        return SignerStore(db_path, master_key)
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Chaupal NIP-46 club key signer")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("serve", help="Run the NIP-46 signer and /api/clubs HTTP server")

    p_create = sub.add_parser("create-club", help="Generate a new club key inside the signer")
    p_create.add_argument("--name", required=True)
    p_create.add_argument("--admin", action="append", default=[], help="Initial club admin pubkey")

    p_add = sub.add_parser("add-member", help="Add a member or admin to a club")
    p_add.add_argument("club_pubkey")
    p_add.add_argument("member_pubkey")
    p_add.add_argument("--role", choices=["member", "admin"], default="member")

    p_rm = sub.add_parser("remove-member", help="Remove a member or admin from a club")
    p_rm.add_argument("club_pubkey")
    p_rm.add_argument("member_pubkey")

    args = parser.parse_args(argv)
    store = _store_from_env()

    if args.cmd == "create-club":
        created = store.create_club(args.name, "cli", args.admin)
        print(json.dumps(created, indent=2))
        return
    if args.cmd == "add-member":
        added = store.add_member(
            args.club_pubkey, args.member_pubkey, args.role, "cli", is_relay_admin=True
        )
        print(json.dumps(added, indent=2))
        return
    if args.cmd == "remove-member":
        store.remove_member(args.club_pubkey, args.member_pubkey, "cli", is_relay_admin=True)
        print(json.dumps({"removed": args.member_pubkey.lower()}))
        return

    admins = frozenset(
        k.strip().lower() for k in os.environ.get("CHAUPAL_ADMINS", "").split(",") if k.strip()
    )
    relay_ws_url = (
        os.environ.get("CHAUPAL_RELAY_URL")
        or os.environ.get("CHAUPAL_RELAY_WS_URL")
        or "ws://127.0.0.1:8000"
    )
    port = int(os.environ.get("CHAUPAL_SIGNER_PORT", "8001"))
    host = os.environ.get("CHAUPAL_SIGNER_HOST", "127.0.0.1")
    app = create_signer_app(store, relay_admins=admins, relay_ws_url=relay_ws_url)
    uvicorn.run(app, host=host, port=port)


if __name__ == "__main__":
    main()
