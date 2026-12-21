"""Sign-in with the institute's account: the OAuth2 pieces that don't touch HTTP.

The server is the OAuth client, using the authorization code flow with PKCE (RFC 7636): the
verifier never leaves the server, so a stolen code is no use on its own.
"""

import base64
import hashlib
import hmac
import secrets

# How long a sign-in can take from start to finish, and how long the cookie it leaves lasts.
SIGN_IN_SECONDS = 10 * 60
COOKIE_NAME = "chaupal_signin"
# Set when a sign-in starts, and checked when it comes back, so a callback opened in another
# browser (for example one someone sent you) can't finish someone else's sign-in.
LOGIN_COOKIE_NAME = "chaupal_login"
LOGIN_COOKIE_PATH = "/api/auth"


def new_state() -> str:
    return secrets.token_urlsafe(32)


def new_verifier() -> str:
    return secrets.token_urlsafe(64)


def challenge_for(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def account_id(secret: str, provider_subject: str) -> str:
    """The stored form of the institute's id for a person. The provider's id is opaque to us."""
    return hmac.new(secret.encode(), provider_subject.encode(), hashlib.sha256).hexdigest()


def token_hash(token: str) -> str:
    """The cookie value is random; only its hash is kept, so reading the database is not enough."""
    return hashlib.sha256(token.encode("ascii")).hexdigest()
