"""Settings, read from environment variables so they can change without editing code."""

import os
from dataclasses import dataclass, field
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


def _public_url() -> str | None:
    value = os.environ.get("CHAUPAL_PUBLIC_URL")
    if value is None:
        return None
    try:
        parsed = urlsplit(value)
        valid = parsed.scheme in ("ws", "wss") and parsed.hostname and parsed.port != 0
    except ValueError:
        valid = False
    if not valid or any(char.isspace() for char in value) or parsed.fragment:
        raise SystemExit(f'CHAUPAL_PUBLIC_URL must be a ws:// or wss:// URL, not "{value}"')
    return value


@dataclass
class Settings:
    # Where the SQLite database lives.
    db_path: str = "chaupal.db"
    # Shown to clients in the relay information document (NIP-11).
    name: str = "Chaupal"
    description: str = "A campus square on Nostr. Anyone can read; only members can post."
    public_url: str | None = None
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
    # How often background housekeeping runs (seconds), and max events deleted per batch.
    housekeeping_interval: int = 300
    housekeeping_batch_size: int = 100

    # Comma-separated hex public keys. No admins unless explicitly configured.
    admins: frozenset[str] = frozenset()
    sync_pubkey: str = ""
    metrics_token: str = field(default="", repr=False)

    # Sign-in with the institute's account (OAuth2 with PKCE). Used only when open_join is off.
    # All of these must be set for it to work; see CONTRIBUTING.md.
    oauth_authorize_url: str = ""
    oauth_token_url: str = ""
    oauth_userinfo_url: str = ""
    oauth_client_id: str = ""
    oauth_client_secret: str = ""
    # Where the provider sends people back to: this server's /api/auth/callback.
    oauth_redirect_uri: str = ""
    # Where the browser goes after signing in, normally the web app.
    web_url: str = "/"
    # Keys the institute account ids before they're stored, so the database alone can't
    # match them back to people. It must never change: every stored id would stop matching.
    secret: str = ""

    @property
    def oauth_enabled(self) -> bool:
        return all(
            [
                self.oauth_authorize_url,
                self.oauth_token_url,
                self.oauth_userinfo_url,
                self.oauth_client_id,
                self.oauth_client_secret,
                self.oauth_redirect_uri,
            ]
        )

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            metrics_token=os.getenv("CHAUPAL_METRICS_TOKEN", "").strip(),
            sync_pubkey=os.getenv("CHAUPAL_SYNC_PUBKEY", "").strip().lower(),
            admins=frozenset(
                key.strip().lower()
                for key in os.getenv("CHAUPAL_ADMINS", "").split(",")
                if key.strip()
            ),
            db_path=os.environ.get("CHAUPAL_DB", cls.db_path),
            name=os.environ.get("CHAUPAL_NAME", cls.name),
            description=os.environ.get("CHAUPAL_DESCRIPTION", cls.description),
            public_url=_public_url(),
            open_join=_flag("CHAUPAL_OPEN_JOIN", cls.open_join),
            max_message_bytes=_positive_int("CHAUPAL_MAX_MESSAGE_BYTES", cls.max_message_bytes),
            max_limit=_positive_int("CHAUPAL_MAX_LIMIT", cls.max_limit),
            max_future_seconds=_positive_int("CHAUPAL_MAX_FUTURE_SECONDS", cls.max_future_seconds),
            max_queue=_positive_int("CHAUPAL_MAX_QUEUE", cls.max_queue),
            oauth_authorize_url=os.environ.get("CHAUPAL_OAUTH_AUTHORIZE_URL", ""),
            oauth_token_url=os.environ.get("CHAUPAL_OAUTH_TOKEN_URL", ""),
            oauth_userinfo_url=os.environ.get("CHAUPAL_OAUTH_USERINFO_URL", ""),
            oauth_client_id=os.environ.get("CHAUPAL_OAUTH_CLIENT_ID", ""),
            oauth_client_secret=os.environ.get("CHAUPAL_OAUTH_CLIENT_SECRET", ""),
            oauth_redirect_uri=os.environ.get("CHAUPAL_OAUTH_REDIRECT_URI", ""),
            web_url=os.environ.get("CHAUPAL_WEB_URL", cls.web_url),
            secret=os.environ.get("CHAUPAL_SECRET", ""),
            max_events_per_minute=_positive_int(
                "CHAUPAL_MAX_EVENTS_PER_MINUTE", cls.max_events_per_minute
            ),
            max_subscriptions=_positive_int("CHAUPAL_MAX_SUBSCRIPTIONS", cls.max_subscriptions),
            max_filters=_positive_int("CHAUPAL_MAX_FILTERS", cls.max_filters),
            housekeeping_interval=_positive_int(
                "CHAUPAL_HOUSEKEEPING_INTERVAL", cls.housekeeping_interval
            ),
            housekeeping_batch_size=_positive_int(
                "CHAUPAL_HOUSEKEEPING_BATCH_SIZE", cls.housekeeping_batch_size
            ),
        )

    def check(self) -> None:
        """Refuse settings that would let sign-in run unsafely."""
        if self.oauth_enabled and len(self.secret) < 32:
            raise SystemExit(
                "CHAUPAL_SECRET must be set to at least 32 characters when sign-in is configured. "
                'Generate one with: python -c "import secrets; print(secrets.token_hex(32))". '
                "Keep it: changing it makes every linked account look new."
            )
