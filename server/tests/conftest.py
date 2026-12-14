import secrets
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.events import public_key


@pytest.fixture
def settings(tmp_path):
    return Settings(db_path=str(tmp_path / "test.db"))


@pytest.fixture
def app(settings):
    app = create_app(settings)
    yield app
    app.state.store.close()


@pytest.fixture
def clock(app):
    """The rate limiter's clock, stopped. Move it on with clock.return_value += seconds."""
    clock = Mock(return_value=0.0)
    app.state.relay.rate_limiter.clock = clock
    return clock


@pytest.fixture
def client(app):
    return TestClient(app)


@pytest.fixture
def store(app):
    return app.state.store


@pytest.fixture
def new_key():
    """Make a fresh secret key (hex). Call it as new_key()."""
    return lambda: secrets.token_hex(32)


@pytest.fixture
def member_key(store, new_key):
    """The secret key of a member called 'meera'."""
    secret = new_key()
    store.add_member(public_key(secret), "meera")
    return secret
