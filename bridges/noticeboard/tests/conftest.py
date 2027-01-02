import json
import secrets
import socket
import threading
import time

import pytest
import uvicorn
from chaupal.app import create_app as create_relay
from chaupal.config import Settings
from chaupal.events import public_key
from chaupal.migrations import migrate

from bridge import Queue
from noticeboard import create_app as create_noticeboard


class Server:
    """A real server on a local port that a test can stop and start again."""

    def __init__(self, make_app):
        self.make_app = make_app
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            self.port = free.getsockname()[1]
        self.server = None

    def start(self):
        self.app = self.make_app()
        config = uvicorn.Config(self.app, port=self.port, log_level="critical")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)
        self.thread.start()
        deadline = time.monotonic() + 10
        while not self.server.started:
            assert time.monotonic() < deadline, "the server did not start"
            time.sleep(0.01)

    def stop(self):
        if self.server:
            self.server.should_exit = True
            self.thread.join(10)
            self.server = None
            store = getattr(self.app.state, "store", None)
            if store:
                store.close()


@pytest.fixture
def relay(tmp_path):
    """A stopped relay. Its database outlives a restart."""
    path = str(tmp_path / "relay.db")
    migrate(path)
    server = Server(lambda: create_relay(Settings(db_path=path)))
    server.url = f"ws://127.0.0.1:{server.port}"
    # In the order the relay stored them: posts sent in the same second share a date.
    server.posts = lambda: [
        json.loads(row[0])
        for row in server.app.state.store.db.execute(
            "SELECT raw FROM events WHERE kind = 1 ORDER BY rowid"
        )
    ]
    server.since = lambda since: server.app.state.store.query([{"kinds": [1], "since": since}], 500)
    server.add_member = lambda handle, key: server.app.state.store.add_member(
        public_key(key), handle, "department"
    )
    yield server
    server.stop()


@pytest.fixture
def noticeboard():
    """A stopped noticeboard."""
    server = Server(create_noticeboard)
    server.url = f"http://127.0.0.1:{server.port}/notices"
    yield server
    server.stop()


@pytest.fixture
def keys():
    return {"maths-dept": secrets.token_hex(32), "physics-dept": secrets.token_hex(32)}


@pytest.fixture
def queue(tmp_path):
    queue = Queue(tmp_path / "bridge.db")
    yield queue
    queue.close()
