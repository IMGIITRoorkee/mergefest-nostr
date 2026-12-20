"""Settings, read from environment variables so they can change without editing code."""

import os
from dataclasses import dataclass

from .events import HEX_64


def _flag(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


def _positive_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise SystemExit(f'{name} must be a whole number above 0, not "{raw}"') from None
    if value <= 0:
        raise SystemExit(f'{name} must be a whole number above 0, not "{raw}"')
    return value


def _optional_str(name: str) -> str | None:
    raw = os.environ.get(name)
    if raw is None:
        return None
    value = raw.strip()
    return value or None


def _optional_pubkey(name: str) -> str | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    value = raw.strip().lower()
    if not HEX_64.fullmatch(value):
        raise SystemExit(
            f'{name} must be a 64-character hex public key (not npub), got "{raw}"'
        ) from None
    return value


@dataclass
class Settings:
    # Where the SQLite database lives.
    db_path: str = "chaupal.db"
    # Shown to clients in the relay information document (NIP-11).
    name: str = "Chaupal"
    description: str = "A campus square on Nostr. Anyone can read; only members can post."
    contact: str | None = None
    pubkey: str | None = None
    # Lets anyone become a member through POST /api/join. Handy on your own computer;
    # a real deployment would turn it off and verify people some other way.
    open_join: bool = True
    # Messages bigger than this are refused.
    max_message_bytes: int = 64 * 1024
    # The most events one filter can ask for.
    max_limit: int = 500
    # Events dated further than this in the future are refused.
    max_future_seconds: int = 15 * 60
    # A client with more new events than this waiting to be sent is disconnected.
    max_queue: int = 256
    # Events one key can post in a minute. One connection gets the same, whatever keys it uses.
    max_events_per_minute: int = 30
    # Subscriptions one connection can have open, and filters one REQ can have.
    max_subscriptions: int = 20
    max_filters: int = 10

    # Comma-separated hex public keys. No admins unless explicitly configured.
    admins: frozenset[str] = frozenset()
    sync_pubkey: str = ""

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            sync_pubkey=os.getenv("CHAUPAL_SYNC_PUBKEY", "").strip().lower(),
            admins=frozenset(
                key.strip().lower()
                for key in os.getenv("CHAUPAL_ADMINS", "").split(",")
                if key.strip()
            ),
            db_path=os.environ.get("CHAUPAL_DB", cls.db_path),
            name=os.environ.get("CHAUPAL_NAME", cls.name),
            description=os.environ.get("CHAUPAL_DESCRIPTION", cls.description),
            contact=_optional_str("CHAUPAL_CONTACT"),
            pubkey=_optional_pubkey("CHAUPAL_PUBKEY"),
            open_join=_flag("CHAUPAL_OPEN_JOIN", cls.open_join),
            max_message_bytes=_positive_int("CHAUPAL_MAX_MESSAGE_BYTES", cls.max_message_bytes),
            max_limit=_positive_int("CHAUPAL_MAX_LIMIT", cls.max_limit),
            max_future_seconds=_positive_int("CHAUPAL_MAX_FUTURE_SECONDS", cls.max_future_seconds),
            max_queue=_positive_int("CHAUPAL_MAX_QUEUE", cls.max_queue),
            max_events_per_minute=_positive_int(
                "CHAUPAL_MAX_EVENTS_PER_MINUTE", cls.max_events_per_minute
            ),
            max_subscriptions=_positive_int("CHAUPAL_MAX_SUBSCRIPTIONS", cls.max_subscriptions),
            max_filters=_positive_int("CHAUPAL_MAX_FILTERS", cls.max_filters),
        )
