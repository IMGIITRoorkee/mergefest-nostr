"""The primary's private backup snapshot and rate-limited uploads."""

import asyncio
import hashlib
import json

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from .auth import pubkey_from_header

BATCH_SIZE = 100


def check_transport(request: Request) -> None:
    if not request.app.state.settings.sync_pubkey:
        raise HTTPException(403, "backup access disabled")
    if request.url.scheme != "https" and (
        not request.client or request.client.host not in ("127.0.0.1", "::1")
    ):
        raise HTTPException(403, "backup access requires HTTPS")


router = APIRouter(prefix="/api/sync", dependencies=[Depends(check_transport)])


def encode(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def etag(data: bytes) -> str:
    return f'"{hashlib.sha256(data).hexdigest()}"'


def require_peer(request: Request, body: bytes | None = None) -> None:
    key = request.app.state.settings.sync_pubkey
    pubkey, _ = pubkey_from_header(
        request.headers.get("authorization"),
        str(request.url),
        request.method,
        exact_url=True,
        body=body,
    )
    if pubkey != key:
        raise HTTPException(403, "backup access required")


@router.get("/snapshot")
async def snapshot(request: Request):
    require_peer(request)
    store = request.app.state.store
    # It writes the first time, to give this database its id.
    data = encode(await store.write(lambda: store.backup_snapshot(primary=True)))
    headers = {"ETag": etag(data), "Cache-Control": "private, no-store"}
    if request.headers.get("if-none-match") == headers["ETag"]:
        return Response(status_code=304, headers=headers)
    return Response(data, media_type="application/json", headers=headers)


def fits_message(event: object, limit: int) -> bool:
    try:
        return len(encode(["EVENT", event])) <= limit
    except (ValueError, RecursionError):
        return False


@router.post("/events")
async def upload(request: Request):
    relay = request.app.state.relay
    limit = relay.settings.max_message_bytes
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > BATCH_SIZE * limit:
            raise HTTPException(413, "batch too large")
        body.extend(chunk)
    require_peer(request, bytes(body))
    try:
        events = json.loads(body)
    except (ValueError, RecursionError):
        raise HTTPException(400, "invalid batch") from None
    if not isinstance(events, list) or not 1 <= len(events) <= BATCH_SIZE:
        raise HTTPException(400, "expected 1 to 100 events")
    if not await relay.store.write(relay.store.allow_import, len(events), BATCH_SIZE):
        raise HTTPException(429, "peer rate limit", headers={"Retry-After": "1"})

    results = []
    for event in events:
        if not fits_message(event, limit):
            result = (False, "invalid: event too large or malformed")
        elif (
            isinstance(event, dict)
            and isinstance(event.get("kind"), int)
            and 20000 <= event["kind"] < 30000
        ):
            result = (False, "invalid: ephemeral event")
        else:
            result = await relay.post(event)
            await asyncio.sleep(0)
        results.append(result)
        if relay.metrics:
            relay.metrics.event(*result)
    return results
