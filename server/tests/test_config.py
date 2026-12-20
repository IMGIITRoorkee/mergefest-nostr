import pytest

from chaupal.config import Settings

NUMBER_SETTINGS = [
    ("CHAUPAL_MAX_MESSAGE_BYTES", "max_message_bytes"),
    ("CHAUPAL_MAX_LIMIT", "max_limit"),
    ("CHAUPAL_MAX_FUTURE_SECONDS", "max_future_seconds"),
    ("CHAUPAL_MAX_QUEUE", "max_queue"),
]


@pytest.mark.parametrize(
    ("env_var", "attr", "default"),
    [
        ("CHAUPAL_MAX_MESSAGE_BYTES", "max_message_bytes", 64 * 1024),
        ("CHAUPAL_MAX_LIMIT", "max_limit", 500),
        ("CHAUPAL_MAX_FUTURE_SECONDS", "max_future_seconds", 15 * 60),
        ("CHAUPAL_MAX_QUEUE", "max_queue", 256),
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


def test_optional_contact_default_and_blank(monkeypatch):
    monkeypatch.delenv("CHAUPAL_CONTACT", raising=False)
    assert Settings.from_env().contact is None

    monkeypatch.setenv("CHAUPAL_CONTACT", "   ")
    assert Settings.from_env().contact is None


def test_optional_contact_set(monkeypatch):
    monkeypatch.setenv("CHAUPAL_CONTACT", "  admin@chaupal.in  ")
    assert Settings.from_env().contact == "admin@chaupal.in"


def test_optional_pubkey_default_and_blank(monkeypatch):
    monkeypatch.delenv("CHAUPAL_PUBKEY", raising=False)
    assert Settings.from_env().pubkey is None

    monkeypatch.setenv("CHAUPAL_PUBKEY", "   ")
    assert Settings.from_env().pubkey is None


def test_optional_pubkey_valid(monkeypatch):
    pubkey = "a" * 64
    monkeypatch.setenv("CHAUPAL_PUBKEY", pubkey)
    assert Settings.from_env().pubkey == pubkey


@pytest.mark.parametrize(
    "bad_pubkey",
    ["not-a-pubkey", "a" * 63, "a" * 65, "g" * 64, "npub1" + "a" * 58],
)
def test_optional_pubkey_invalid(monkeypatch, bad_pubkey):
    monkeypatch.setenv("CHAUPAL_PUBKEY", bad_pubkey)
    with pytest.raises(SystemExit) as exc_info:
        Settings.from_env()
    assert "CHAUPAL_PUBKEY" in str(exc_info.value)