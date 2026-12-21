"""A stand-in for the institute's login, for trying sign-in on your own computer.

Run it with:

    python -m chaupal.fake_provider

It listens on port 9000. Open the page, pick one of the made-up accounts (no passwords), and it
sends you back to Chaupal the way a real provider would. It checks the client id, the redirect
address and the PKCE verifier, so the server is tested against something that behaves like a
real provider. Don't use it on a server anyone else can reach.
"""

import base64
import hashlib
import html
import secrets
import time
from urllib.parse import parse_qs, urlencode

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

CLIENT_ID = "chaupal-dev"
CLIENT_SECRET = "chaupal-dev-secret"
REDIRECT_URI = "http://localhost:8000/api/auth/callback"
# Made-up accounts. The ids are opaque to Chaupal, like the institute's would be.
ACCOUNTS = {
    "fake-0001": "Test student one",
    "fake-0002": "Test student two",
    "fake-0003": "Test student three",
}
CODE_SECONDS = 60


def create_provider(registered_redirect: str = REDIRECT_URI) -> FastAPI:
    """The provider app. `registered_redirect` is the one address it will send people back to."""
    app = FastAPI(title="Fake institute login")
    codes: dict[str, dict] = {}
    tokens: dict[str, str] = {}

    def check_client(client_id: str, redirect_uri: str) -> None:
        if client_id != CLIENT_ID or redirect_uri != registered_redirect:
            raise HTTPException(400, "unknown client or redirect address")

    @app.get("/authorize", response_class=HTMLResponse)
    async def authorize(
        client_id: str,
        redirect_uri: str,
        state: str,
        code_challenge: str,
        code_challenge_method: str = "",
        response_type: str = "",
        scope: str = "",
    ):
        check_client(client_id, redirect_uri)
        if response_type != "code" or code_challenge_method != "S256" or not code_challenge:
            raise HTTPException(400, "this login needs the code flow with PKCE (S256)")
        query = urlencode(
            {
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "state": state,
                "code_challenge": code_challenge,
            }
        )
        buttons = "".join(
            f'<li><a href="/login-as?{query}&account={account}">{html.escape(name)}</a></li>'
            for account, name in ACCOUNTS.items()
        )
        return (
            "<!doctype html><title>Fake institute login</title>"
            "<h1>Fake institute login</h1><p>Pick an account. No password is needed.</p>"
            f"<ul>{buttons}</ul>"
        )

    @app.get("/login-as")
    async def login_as(
        client_id: str,
        redirect_uri: str,
        state: str,
        code_challenge: str,
        account: str,
    ):
        check_client(client_id, redirect_uri)
        if account not in ACCOUNTS:
            raise HTTPException(400, "unknown account")
        code = secrets.token_urlsafe(24)
        codes[code] = {
            "account": account,
            "challenge": code_challenge,
            "redirect_uri": redirect_uri,
            "expires": time.time() + CODE_SECONDS,
        }
        return RedirectResponse(f"{redirect_uri}?{urlencode({'code': code, 'state': state})}", 303)

    @app.post("/token")
    async def token(request: Request):
        # Read the form by hand, so the provider needs no extra packages.
        form = {key: values[0] for key, values in parse_qs((await request.body()).decode()).items()}
        auth = request.headers.get("authorization", "")
        client_ok = auth == "Basic " + base64.b64encode(
            f"{CLIENT_ID}:{CLIENT_SECRET}".encode()
        ).decode() or (
            form.get("client_id") == CLIENT_ID and form.get("client_secret") == CLIENT_SECRET
        )
        if not client_ok:
            return JSONResponse({"error": "invalid_client"}, 401)
        grant = codes.pop(str(form.get("code", "")), None)  # single use
        if (
            form.get("grant_type") != "authorization_code"
            or grant is None
            or grant["expires"] < time.time()
            or grant["redirect_uri"] != form.get("redirect_uri")
        ):
            return JSONResponse({"error": "invalid_grant"}, 400)
        digest = hashlib.sha256(str(form.get("code_verifier", "")).encode("ascii")).digest()
        if base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii") != grant["challenge"]:
            return JSONResponse({"error": "invalid_grant", "error_description": "PKCE"}, 400)
        access = secrets.token_urlsafe(24)
        tokens[access] = grant["account"]
        return {"access_token": access, "token_type": "Bearer", "expires_in": 300}

    @app.get("/userinfo")
    async def userinfo(request: Request):
        auth = request.headers.get("authorization", "")
        account = tokens.get(auth.removeprefix("Bearer ")) if auth.startswith("Bearer ") else None
        if account is None:
            return JSONResponse({"error": "invalid_token"}, 401)
        return {"sub": account, "name": ACCOUNTS[account]}

    return app


def main() -> None:
    import uvicorn

    uvicorn.run(create_provider(), host="127.0.0.1", port=9000)


if __name__ == "__main__":
    main()
