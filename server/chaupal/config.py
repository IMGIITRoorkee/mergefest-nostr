"""Settings, read from environment variables so they can change without editing code."""

import os
from dataclasses import dataclass
from urllib.parse import urlsplit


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


@dataclass
class Settings:
    # Where the SQLite database lives.
    db_path: str = "chaupal.db"
    # Shown to clients in the relay information document (NIP-11).
    name: str = "Chaupal"
    description: str = "A campus square on Nostr. Anyone can read; only members can post."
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
    scheduled_max_horizon_seconds: int = 30 * 24 * 60 * 60
    scheduled_max_pending_per_author: int = 20
    upstream_relay_url: str | None = None
    upstream_relay_timeout_seconds: int = 10
    scheduler_clock_synchronized: bool = False

    # Comma-separated hex public keys. No admins unless explicitly configured.
    admins: frozenset[str] = frozenset()

    def validate_upstream_relay_url(self) -> str:
        url = (self.upstream_relay_url or "").strip()
        try:
            parsed = urlsplit(url)
            hostname = parsed.hostname
            port = parsed.port
        except ValueError:
            hostname = None
            port = None
            parsed = urlsplit("")
        if parsed.scheme not in ("wss", "ws") or not hostname:
            raise ValueError("CHAUPAL_UPSTREAM_RELAY_URL must be a ws:// or wss:// URL")
        if port == 0:
            raise ValueError("upstream relay URL must use a valid port")
        if parsed.username or parsed.password or parsed.fragment:
            raise ValueError("upstream relay URL must not contain credentials or a fragment")
        if parsed.scheme == "ws" and hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("unencrypted ws:// is allowed only for loopback test relays")
        return url

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            admins=frozenset(
                key.strip().lower()
                for key in os.getenv("CHAUPAL_ADMINS", "").split(",")
                if key.strip()
            ),
            db_path=os.environ.get("CHAUPAL_DB", cls.db_path),
            name=os.environ.get("CHAUPAL_NAME", cls.name),
            description=os.environ.get("CHAUPAL_DESCRIPTION", cls.description),
            open_join=_flag("CHAUPAL_OPEN_JOIN", cls.open_join),
            max_message_bytes=_positive_int("CHAUPAL_MAX_MESSAGE_BYTES", cls.max_message_bytes),
            max_limit=_positive_int("CHAUPAL_MAX_LIMIT", cls.max_limit),
            max_future_seconds=_positive_int("CHAUPAL_MAX_FUTURE_SECONDS", cls.max_future_seconds),
            max_queue=_positive_int("CHAUPAL_MAX_QUEUE", cls.max_queue),
            scheduled_max_horizon_seconds=_positive_int(
                "CHAUPAL_SCHEDULED_MAX_HORIZON_SECONDS", cls.scheduled_max_horizon_seconds
            ),
            scheduled_max_pending_per_author=_positive_int(
                "CHAUPAL_SCHEDULED_MAX_PENDING", cls.scheduled_max_pending_per_author
            ),
            upstream_relay_url=os.environ.get("CHAUPAL_UPSTREAM_RELAY_URL"),
            upstream_relay_timeout_seconds=_positive_int(
                "CHAUPAL_UPSTREAM_RELAY_TIMEOUT_SECONDS", cls.upstream_relay_timeout_seconds
            ),
            scheduler_clock_synchronized=_flag("CHAUPAL_CLOCK_SYNCHRONIZED", False),
        )
