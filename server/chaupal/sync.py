"""Run on the backup to reconcile its database with the primary relay."""

import argparse
import base64
import hashlib
import json
import os
import sqlite3
import sys
import time
from contextlib import closing
from urllib.parse import urlsplit

import httpx
from websockets.exceptions import WebSocketException
from websockets.sync.client import connect

from .auth import HTTP_AUTH_KIND
from .config import Settings
from .events import check_event, check_expiration, sign_event
from .negentropy import Negentropy
from .nip77 import IDLE_SECONDS, MAX_ROUNDS, MAX_SCAN
from .peer import BATCH_SIZE, encode, etag, fits_message
from .registrations import CapacityError
from .store import REPORT_KIND, AccessError, Store


def authorization(secret: str, url: str, method: str, body: bytes | None) -> str:
    tags = [["u", url], ["method", method]]
    if body is not None:
        tags.append(["payload", hashlib.sha256(body).hexdigest()])
    event = sign_event(secret, HTTP_AUTH_KIND, "", tags)
    return "Nostr " + base64.b64encode(encode(event)).decode()


def batches(ids):
    ordered = sorted(ids)
    for i in range(0, len(ordered), BATCH_SIZE):
        yield ordered[i : i + BATCH_SIZE]


class Sync:
    def __init__(self, store: Store, settings: Settings, secret: str):
        self.store = store
        self.settings = settings
        self.secret = secret
        self.received = self.sent = self.skipped = 0
        self.messages = self.bytes = 0

    def request(self, http, path, body=None, **headers):
        method = "GET" if body is None else "POST"
        request = http.build_request(method, path, content=body, headers=headers)
        request.headers["Authorization"] = authorization(
            self.secret, str(request.url), method, body
        )
        response = http.send(request)
        self.messages += 2
        self.bytes += len(request.content) + len(response.content)
        return response

    def send(self, ws, *message):
        data = encode(message)
        self.messages += 1
        self.bytes += len(data)
        ws.send(data.decode())

    def receive(self, ws):
        data = ws.recv(timeout=IDLE_SECONDS)
        if not isinstance(data, str):
            raise ValueError("expected a text frame")
        self.messages += 1
        self.bytes += len(data.encode())
        message = json.loads(data)
        if not isinstance(message, list) or len(message) < 2:
            raise ValueError("malformed relay response")
        return message

    def skip(self, reason: str, count: int = 1) -> None:
        self.skipped += count
        print(f"Skipped {count} event(s): {reason}", file=sys.stderr)

    def save(self, event, *, private=False):
        problem = check_event(event, self.settings.max_future_seconds) or check_expiration(
            event, self.store.now()
        )
        if problem:
            self.skip(problem)
        elif not fits_message(event, self.settings.max_message_bytes):
            self.skip("message too large")
        elif 20000 <= event["kind"] < 30000:
            self.skip("ephemeral event")
        elif private != (event["kind"] == REPORT_KIND or self.store.is_event_hidden(event)):
            self.skip("event does not belong in this channel")
        else:
            try:
                if self.store.add_event(event):
                    self.received += 1
            except (CapacityError, AccessError) as error:
                self.skip(str(error))

    def snapshot(self, http):
        local = self.store.backup_snapshot()
        response = self.request(
            http, "/api/sync/snapshot", **{"If-None-Match": etag(encode(local))}
        )
        if response.status_code == 304:
            return []
        response.raise_for_status()
        if etag(response.content) != response.headers.get("etag"):
            raise ValueError("incomplete backup snapshot")
        remote = response.json()
        fields = ("members", "bans", "reserved", "hidden", "hidden_slots", "private")
        if not isinstance(remote, dict) or not all(isinstance(remote.get(k), list) for k in fields):
            raise ValueError("invalid backup snapshot")
        self.store.apply_directory(remote)
        for event in remote["private"]:
            self.save(event, private=True)
        known = {
            e.get("id")
            for e in remote["private"]
            if isinstance(e, dict) and isinstance(e.get("id"), str)
        }
        return [e for e in local["private"] if e["kind"] == REPORT_KIND and e["id"] not in known]

    def differences(self, ws):
        peer = Negentropy(self.store.negentropy_items({}, MAX_SCAN))
        have, need = set(), set()
        self.send(ws, "NEG-OPEN", "s", {}, peer.initiate().hex())
        try:
            for round_index in range(MAX_ROUNDS):
                reply = self.receive(ws)
                # Stay a public reader even if the primary offers NIP-42.
                if round_index == 0 and reply[0] == "AUTH":
                    reply = self.receive(ws)
                if len(reply) == 3 and reply[:2] == ["NEG-ERR", "s"]:
                    raise ValueError(f"reconciliation refused: {reply[2]}")
                if len(reply) != 3 or reply[:2] != ["NEG-MSG", "s"]:
                    raise ValueError("expected NEG-MSG")
                frame, extra, missing = peer.reconcile(bytes.fromhex(reply[2]))
                have.update(key.hex() for key in extra)
                need.update(key.hex() for key in missing)
                if len(need) > MAX_SCAN:
                    raise ValueError("too many missing events")
                if frame is None:
                    return have, need
                self.send(ws, "NEG-MSG", "s", frame.hex())
            raise ValueError("too many reconciliation rounds")
        finally:
            self.send(ws, "NEG-CLOSE", "s")

    def download(self, ws, ids):
        for batch in batches(ids):
            pending = set(batch)
            while pending:
                before = len(pending)
                sub = f"r{self.messages}"
                self.send(ws, "REQ", sub, {"ids": sorted(pending)})
                for _ in range(2 * BATCH_SIZE + 1):
                    message = self.receive(ws)
                    if message == ["EOSE", sub]:
                        break
                    if message[0] != "EVENT" or len(message) != 3:
                        raise ValueError("expected EVENT or EOSE")
                    if message[1] != sub:
                        continue
                    event = message[2]
                    key = event.get("id") if isinstance(event, dict) else None
                    if not isinstance(key, str) or key not in pending:
                        self.skip("unrequested event")
                        continue
                    pending.remove(key)
                    self.save(event)
                else:
                    raise ValueError("too many replies without EOSE")
                self.send(ws, "CLOSE", sub)
                # A primary may cap each REQ below the batch size.
                if len(pending) == before:
                    self.skip("requested IDs unavailable on primary", before)
                    break

    def upload(self, http, events):
        if not events:
            return
        body = encode(events)
        for attempt in range(4):
            response = self.request(http, "/api/sync/events", body)
            if response.status_code != 429 or attempt == 3:
                break
            time.sleep(2**attempt)
        response.raise_for_status()
        results = response.json()
        if len(results) != len(events):
            raise ValueError("incomplete upload response")
        for accepted, reason in results:
            if not accepted:
                self.skip(reason)
            elif not reason:
                self.sent += 1

    def run(self, primary: str) -> None:
        url = urlsplit(primary)
        if (
            url.scheme not in ("ws", "wss")
            or not url.hostname
            or url.username is not None
            or url.path not in ("", "/")
            or url.query
            or url.fragment
        ):
            raise ValueError("expected a relay URL such as wss://relay.example")
        if url.scheme == "ws" and url.hostname not in ("127.0.0.1", "::1", "localhost"):
            raise ValueError("use wss:// outside loopback")
        base = url._replace(scheme="https" if url.scheme == "wss" else "http").geturl()
        with httpx.Client(base_url=base, timeout=IDLE_SECONDS, trust_env=False) as http:
            reports = self.snapshot(http)
            with connect(primary, max_size=max(65536, 2 * self.settings.max_message_bytes)) as ws:
                have, need = self.differences(ws)
                self.download(ws, need)
            for batch in batches(have):
                self.upload(http, self.store.query([{"ids": batch}], BATCH_SIZE))
            for i in range(0, len(reports), BATCH_SIZE):
                self.upload(http, reports[i : i + BATCH_SIZE])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("primary", help="primary WebSocket URL")
    args = parser.parse_args()
    secret = os.getenv("CHAUPAL_SYNC_SECRET")
    if not secret:
        parser.error("set CHAUPAL_SYNC_SECRET to the backup peer's secret key")
    settings = Settings.from_env()
    try:
        with closing(Store(settings.db_path)) as store:
            sync = Sync(store, settings, secret)
            sync.run(args.primary)
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        sqlite3.Error,
        WebSocketException,
        httpx.HTTPError,
    ) as error:
        print(f"Sync failed: {error}", file=sys.stderr)
        return 1
    print(
        f"Received {sync.received}, sent {sync.sent}, skipped {sync.skipped}. "
        f"{sync.messages} messages, {sync.bytes} bytes (HTTP bodies and WebSocket text)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
