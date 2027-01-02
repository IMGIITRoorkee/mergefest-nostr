"""Run four relay processes on one database, kill one in the middle of a burst, and count.

    python scripts/multiprocess_demo.py [--events 400]

Each process gets a subscriber and a publisher. The publishers take turns posting; halfway
through, process 4 is killed with SIGKILL. At the end it prints, for every surviving
subscriber, how many events arrived, and whether any accepted event was missing or repeated.
Everything happens in a temporary folder, with a made-up member and fresh keys.
Set CHAUPAL_METRICS_TOKEN to also scrape the first worker before the sockets close.
"""

import argparse
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

import httpx
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from chaupal.events import public_key, sign_event
from chaupal.migrations import migrate
from chaupal.store import Store

SERVER = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start(db: str, port: int) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "chaupal.app:create_app", "--factory"]
        + ["--port", str(port), "--log-level", "warning"],
        cwd=SERVER,
        env={**os.environ, "CHAUPAL_DB": db},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def wait_ready(port: int) -> None:
    deadline = time.monotonic() + 20
    while True:
        try:
            with connect(f"ws://127.0.0.1:{port}", open_timeout=1):
                return
        except OSError:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.1)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--events", type=int, default=400)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        db = str(Path(tmp) / "relay.db")
        secret = secrets.token_hex(32)
        migrate(db)
        store = Store(db)
        store.add_member(public_key(secret), "demo")
        store.close()

        ports = [free_port() for _ in range(4)]
        processes = [start(db, port) for port in ports]
        stack.callback(lambda: [p.kill() for p in processes if p.poll() is None])
        for port in ports:
            wait_ready(port)
        print(f"started 4 relay processes: pids {', '.join(str(p.pid) for p in processes)}")

        def open_socket(port):
            return stack.enter_context(connect(f"ws://127.0.0.1:{port}"))

        subscribers = []
        for port in ports:
            ws = open_socket(port)
            ws.send(json.dumps(["REQ", "all", {"kinds": [1]}]))
            assert json.loads(ws.recv(timeout=5)) == ["EOSE", "all"]
            subscribers.append(ws)
        publishers = [open_socket(port) for port in ports]

        events = [sign_event(secret, 1, f"burst {i}") for i in range(args.events)]
        accepted, refused, failed = set(), 0, 0
        kill_at = args.events // 2
        for i, event in enumerate(events):
            if i == kill_at:
                processes[3].send_signal(signal.SIGKILL)
                print(f"killed process 4 (pid {processes[3].pid}) after {i} events were sent")
            try:
                publishers[i % 4].send(json.dumps(["EVENT", event]))
                ok = json.loads(publishers[i % 4].recv(timeout=5))
            except (ConnectionClosed, OSError, TimeoutError):
                failed += 1
                continue
            if ok[2] is True:
                accepted.add(event["id"])
            else:
                refused += 1

        print(f"sent {len(events)} events: {len(accepted)} got OK true, {refused} got OK false,")
        print(f"  {failed} couldn't be sent because their process was dead")

        sent_ids = {event["id"] for event in events}
        print()
        print("subscriber   received  unique  missing (OK true)  repeated  unknown")
        all_good = True
        for n, ws in enumerate(subscribers[:3], start=1):
            got = []
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and not accepted <= set(got):
                try:
                    message = json.loads(ws.recv(timeout=deadline - time.monotonic()))
                except TimeoutError:
                    break
                if message[0] == "EVENT":
                    got.append(message[2]["id"])
            # Wait a moment longer in case anything arrives a second time.
            settle = time.monotonic() + 1
            while time.monotonic() < settle:
                try:
                    message = json.loads(ws.recv(timeout=settle - time.monotonic()))
                except TimeoutError:
                    break
                if message[0] == "EVENT":
                    got.append(message[2]["id"])
            missing = len(accepted - set(got))
            repeated = len(got) - len(set(got))
            unknown = len(set(got) - sent_ids)
            all_good &= not (missing or repeated or unknown)
            print(
                f"process {n}    {len(got):8}  {len(set(got)):6}  "
                f"{missing:17}  {repeated:8}  {unknown:7}"
            )
        print()
        print(
            "every accepted event reached every surviving subscriber exactly once"
            if all_good
            else "SOMETHING WAS LOST OR REPEATED"
        )
        if token := os.getenv("CHAUPAL_METRICS_TOKEN", "").strip():
            response = httpx.get(
                f"http://127.0.0.1:{ports[0]}/metrics",
                headers={"Authorization": f"Bearer {token}"},
                trust_env=False,
            )
            response.raise_for_status()
            print("\nProcess 1 /metrics")
            print(response.text, end="")
        sys.exit(0 if all_good else 1)


if __name__ == "__main__":
    main()
