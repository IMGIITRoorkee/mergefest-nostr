import pytest

from chaupal.config import Settings

NUMBER_SETTINGS = [
    ("CHAUPAL_MAX_MESSAGE_BYTES", "max_message_bytes"),
    ("CHAUPAL_MAX_LIMIT", "max_limit"),
    ("CHAUPAL_MAX_FUTURE_SECONDS", "max_future_seconds"),
    ("CHAUPAL_MAX_QUEUE", "max_queue"),
    ("CHAUPAL_HOUSEKEEPING_INTERVAL", "housekeeping_interval"),
    ("CHAUPAL_HOUSEKEEPING_BATCH_SIZE", "housekeeping_batch_size"),
]


@pytest.mark.parametrize(
    ("env_var", "attr", "default"),
    [
        ("CHAUPAL_MAX_MESSAGE_BYTES", "max_message_bytes", 64 * 1024),
        ("CHAUPAL_MAX_LIMIT", "max_limit", 500),
        ("CHAUPAL_MAX_FUTURE_SECONDS", "max_future_seconds", 15 * 60),
        ("CHAUPAL_MAX_QUEUE", "max_queue", 256),
        ("CHAUPAL_HOUSEKEEPING_INTERVAL", "housekeeping_interval", 300),
        ("CHAUPAL_HOUSEKEEPING_BATCH_SIZE", "housekeeping_batch_size", 100),
    ],
)
def test_default_number_setting(monkeypatch, env_var, attr, default):
    monkeypatch.delenv(env_var, raising=False)
    assert getattr(Settings.from_env(), attr) == default


@pytest.mark.parametrize(("env_var", "attr"), NUMBER_SETTINGS)
def test_good_number_setting(monkeypatch, env_var, attr):
    monkeypatch.setenv(env_var, "42")
    settings = Settings.from_env()
    assert getattr(settings, attr) == 42


@pytest.mark.parametrize(("env_var", "_attr"), NUMBER_SETTINGS)
@pytest.mark.parametrize("bad_value", ["lots", "0", "-5"])
def test_bad_number_setting(monkeypatch, env_var, _attr, bad_value):
    monkeypatch.setenv(env_var, bad_value)
    with pytest.raises(SystemExit) as exc_info:
        Settings.from_env()
    message = str(exc_info.value)
    assert env_var in message
    assert bad_value in message


def test_public_url_setting(monkeypatch):
    monkeypatch.delenv("CHAUPAL_PUBLIC_URL", raising=False)
    assert Settings.from_env().public_url is None
    for url in ("ws://localhost:8000", "wss://relay.example.org/nostr"):
        monkeypatch.setenv("CHAUPAL_PUBLIC_URL", url)
        assert Settings.from_env().public_url == url


@pytest.mark.parametrize("bad_value", ["https://relay.example.org", "ws://", "wss://host:bad"])
def test_bad_public_url_setting(monkeypatch, bad_value):
    monkeypatch.setenv("CHAUPAL_PUBLIC_URL", bad_value)
    with pytest.raises(SystemExit) as exc_info:
        Settings.from_env()
    assert str(exc_info.value) == (
        f'CHAUPAL_PUBLIC_URL must be a ws:// or wss:// URL, not "{bad_value}"'
    )
