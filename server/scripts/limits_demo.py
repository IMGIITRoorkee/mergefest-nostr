"""Start a relay, post too fast and open too many subscriptions, and print what comes back.

    python scripts/limits_demo.py

Everything happens in a temporary folder, with a made-up member and a fresh key, and the
relay's default limits (30 events a minute, 20 subscriptions, 10 filters).
"""

import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from websockets.sync.client import connect

from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.store import Store

SERVER = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def show(reply: list) -> str:
    if reply[0] == "OK":
        reply = [reply[0], reply[1][:8] + "…", *reply[2:]]
    return json.dumps(reply, ensure_ascii=False)


def main() -> None:
    with tempfile.TemporaryDirectory() as folder:
        db = os.path.join(folder, "demo.db")
        secret = secrets.token_hex(32)
        migrate(db)
        store = Store(db)
        store.add_member(public_key(secret), "demo")
        store.close()

        port = free_port()
        relay = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "chaupal.app:create_app", "--factory"]
            + ["--port", str(port), "--log-level", "warning"],
            cwd=SERVER,
            env={**os.environ, "CHAUPAL_DB": db},
        )
        try:
            for _ in range(50):
                try:
                    ws = connect(f"ws://127.0.0.1:{port}")
                    break
                except OSError:
                    time.sleep(0.1)
            with ws:
                print("Posting 35 notes as fast as possible:")
                for i in range(1, 36):
                    ws.send(json.dumps(["EVENT", sign_event(secret, 1, f"note {i}")]))
                    reply = json.loads(ws.recv())
                    if i <= 2 or i >= 30:
                        print(f"  {i:2}: {show(reply)}")
                    elif i == 3:
                        print("  ...")

                print("\nThe same key from a second connection:")
                with connect(f"ws://127.0.0.1:{port}") as other:
                    other.send(json.dumps(["EVENT", sign_event(secret, 1, "note 36")]))
                    print(f"      {show(json.loads(other.recv()))}")

                print("\nOpening 22 subscriptions:")
                for i in range(1, 23):
                    ws.send(json.dumps(["REQ", f"sub{i}", {"kinds": [1], "limit": 0}]))
                    reply = json.loads(ws.recv())
                    if i <= 1 or i >= 20:
                        print(f"  {i:2}: {show(reply)}")
                    elif i == 2:
                        print("  ...")

                print("\nReplacing sub1, then a REQ with 11 filters:")
                ws.send(json.dumps(["REQ", "sub1", {"kinds": [7], "limit": 0}]))
                print(f"      {show(json.loads(ws.recv()))}")
                ws.send(json.dumps(["REQ", "sub2", *[{"kinds": [k]} for k in range(11)]]))
                print(f"      {show(json.loads(ws.recv()))}")
        finally:
            relay.terminate()
            relay.wait()


if __name__ == "__main__":
    main()
