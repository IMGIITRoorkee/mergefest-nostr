from fastapi.testclient import TestClient

from chaupal.app import create_app
from chaupal.config import Settings


class Clock:
    def __init__(self, now: float = 1000.0):
        self.now = now

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_req_rate_limit_per_connection_and_other_clients_keep_working(store):
    clock = Clock()
    settings = Settings(db_path=store.path, max_reqs=3, max_process_reqs=10, req_window_seconds=5)
    app = create_app(settings)
    app.state.relay.clock = clock

    with TestClient(app) as client:
        with client.websocket_connect("/") as noisy, client.websocket_connect("/") as normal:
            for i in range(5):
                noisy.send_json(["REQ", f"sub-{i}", {}])
            for i in range(5):
                reply = noisy.receive_json()
                if i < 3:
                    assert reply == ["EOSE", f"sub-{i}"]
                else:
                    assert reply[:2] == ["CLOSED", f"sub-{i}"]
                    assert reply[2].startswith("rate-limited:")

            # Another client on the same process still gets answers.
            normal.send_json(["REQ", "ok", {}])
            assert normal.receive_json() == ["EOSE", "ok"]

            # Once the window elapses on the controllable clock, noisy can query again.
            clock.advance(5.0)
            noisy.send_json(["REQ", "after-window", {}])
            assert noisy.receive_json() == ["EOSE", "after-window"]


def test_replacing_open_subscription_with_same_id_counts_toward_limit(store):
    clock = Clock()
    settings = Settings(db_path=store.path, max_reqs=2, max_process_reqs=10, req_window_seconds=5)
    app = create_app(settings)
    app.state.relay.clock = clock

    with TestClient(app) as client, client.websocket_connect("/") as ws:
        ws.send_json(["REQ", "same", {}])
        assert ws.receive_json() == ["EOSE", "same"]

        # Replacing "same" uses the second slot.
        ws.send_json(["REQ", "same", {}])
        assert ws.receive_json() == ["EOSE", "same"]

        # Third REQ with the same id is refused and closes the subscription.
        ws.send_json(["REQ", "same", {}])
        reply = ws.receive_json()
        assert reply[:2] == ["CLOSED", "same"]
        assert reply[2].startswith("rate-limited:")
        assert "same" not in next(iter(app.state.relay.clients)).subscriptions


def test_req_rate_limit_per_process_across_connections(store):
    clock = Clock()
    settings = Settings(db_path=store.path, max_reqs=10, max_process_reqs=3, req_window_seconds=5)
    app = create_app(settings)
    app.state.relay.clock = clock

    with TestClient(app) as client:
        with client.websocket_connect("/") as a, client.websocket_connect("/") as b:
            a.send_json(["REQ", "a1", {}])
            assert a.receive_json() == ["EOSE", "a1"]
            a.send_json(["REQ", "a2", {}])
            assert a.receive_json() == ["EOSE", "a2"]

            b.send_json(["REQ", "b1", {}])
            assert b.receive_json() == ["EOSE", "b1"]

            # Process budget (3) is exhausted even though b only used 1 of its 10 connection slots.
            b.send_json(["REQ", "b2", {}])
            reply = b.receive_json()
            assert reply[:2] == ["CLOSED", "b2"]
            assert reply[2].startswith("rate-limited:")

            clock.advance(5.0)
            b.send_json(["REQ", "b3", {}])
            assert b.receive_json() == ["EOSE", "b3"]
