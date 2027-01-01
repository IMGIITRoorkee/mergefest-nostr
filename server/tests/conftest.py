import secrets

import pytest
from fastapi.testclient import TestClient

from chaupal.app import create_app
from chaupal.config import Settings
from chaupal.events import public_key
from chaupal.migrations import migrate


@pytest.fixture
def settings(tmp_path):
    path = str(tmp_path / "test.db")
    migrate(path)
    return Settings(db_path=path)


@pytest.fixture
def app(settings):
    app = create_app(settings)
    yield app
    app.state.store.close()


@pytest.fixture
def client(app):
    # Inside "with", all its connections share one event loop, as they do on a real server.
    with TestClient(app) as client:
        yield client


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
