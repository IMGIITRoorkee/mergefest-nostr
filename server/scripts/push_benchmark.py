"""Measure publish-to-OK with real Web Push encryption and simulated HTTP responses."""

import argparse
import asyncio
import json
import secrets
import socket
import statistics
import tempfile
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import patch

import httpcore
import uvicorn
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from websockets.sync.client import connect

from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.events import public_key, sign_event
from chaupal.webpush import signing_keys


def measure(path, author, student, notice, posts, count, delay):
    settings = Settings(
        db_path=str(path),
        max_events_per_minute=1000,
        vapid_keys=secrets.token_urlsafe(32),
        vapid_contact="mailto:test@example.org",
    )
    app = create_app(settings)
    store = app.state.store
    store.add_member(author, "maths", "department")
    store.add_member(student, "student")
    vapid = next(iter(signing_keys(settings)))

    def subscriptions():
        for i in range(count):
            key = ec.generate_private_key(ec.SECP256R1()).public_key()
            dh = key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
            yield (
                str(i),
                f"https://fcm.googleapis.com/fcm/send/{i}",
                dh,
                secrets.token_bytes(16),
                vapid,
            )

    with store.db:
        store.db.executemany(
            "INSERT INTO push_subscriptions VALUES (?, ?, ?, ?, ?, NULL)", subscriptions()
        )
        store.db.executemany(
            "INSERT INTO push_choices(token,author) VALUES (?,?)",
            ((str(i), author) for i in range(count)),
        )
    started = threading.Event()
    done = threading.Event()
    received = set()
    last = []

    @asynccontextmanager
    async def stream(pool, method, target, *, headers, content, extensions):
        started.set()
        await asyncio.sleep(delay / 1000)
        received.add(target.target)
        if len(received) == count:
            last.append(time.perf_counter())
            done.set()
        yield httpcore.Response(201)

    def publish(ws, message):
        start = time.perf_counter()
        ws.send(message)
        ack = json.loads(ws.recv(timeout=10))
        elapsed = (time.perf_counter() - start) * 1000
        if ack[:3] != ["OK", json.loads(message)[1]["id"], True]:
            raise RuntimeError(ack)
        return elapsed

    with patch.object(httpcore.AsyncConnectionPool, "stream", stream), socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"ws://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]})
        thread.start()
        try:
            while not server.started:
                if not thread.is_alive():
                    raise RuntimeError("Server stopped")
                time.sleep(0.01)
            with connect(url) as ws, connect(url) as control:
                notice_ms = publish(ws, notice)
                accepted = time.perf_counter()
                if count and not started.wait(10):
                    raise RuntimeError("No push attempted")
                times = [publish(control, p) for p in posts]
                if count and (done.is_set() or not done.wait(90)):
                    raise RuntimeError("Check delivery overlap or increase --delay")
                print(
                    f"{count:5}   {notice_ms:8.2f}   {statistics.median(times):7.2f}   "
                    f"{sorted(times)[197]:7.2f}   "
                    f"{(last[0] - accepted) * 1000 if count else 0:9.2f}",
                    flush=True,
                )
        finally:
            server.should_exit = True
            thread.join()
            store.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--delay", type=int, default=20, help="fake push latency in milliseconds")
    args = parser.parse_args()
    department = secrets.token_hex(32)
    student = secrets.token_hex(32)
    notice = json.dumps(["EVENT", sign_event(department, 1, "Notice")])
    posts = [json.dumps(["EVENT", sign_event(student, 1, f"Control {i}")]) for i in range(200)]
    print("count   notice ms    p50 ms    p99 ms    drain ms", flush=True)
    with tempfile.TemporaryDirectory() as directory:
        for i in range(3):
            for count in (0, 5000):
                measure(
                    Path(directory) / f"{i}-{count}.db",
                    public_key(department),
                    public_key(student),
                    notice,
                    posts,
                    count,
                    args.delay,
                )
