"""Encrypted Web Push to browser-owned endpoints only."""

import asyncio
import base64
import ipaddress
import re
import socket
import time
from contextlib import AsyncExitStack
from email.utils import parsedate_to_datetime
from urllib.parse import urlsplit

import http_ece
import httpcore
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from py_vapid import Vapid02

ENDPOINT = re.compile(
    r"https://(?:(?:fcm\.googleapis\.com(?::443)?/(?:fcm/send|wp)"
    r"|updates\.push\.services\.mozilla\.com(?::443)?/wpush/v[12]"
    r"|web\.push\.apple\.com(?::443)?)/[A-Za-z0-9_:-]+={0,2}"
    r"|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.notify\.windows\.com(?::443)?"
    r"/w/\?token=(?:[A-Za-z0-9_+./=-]|%[0-9A-Fa-f]{2})+)"
)
TTL = 3600


def decode(value: str, size: int) -> bytes:
    if not re.fullmatch(r"[A-Za-z0-9_-]+={0,2}", value):
        raise ValueError
    raw = base64.urlsafe_b64decode(value + "===")
    if len(raw) != size:
        raise ValueError
    return raw


def signing_keys(settings):
    keys = {}
    if settings.vapid_keys:
        for value in settings.vapid_keys.split(","):
            try:
                decode(value.strip(), 32)
                key = Vapid02.from_raw(value.strip().encode())
                key.sign({"sub": settings.vapid_contact, "aud": "https://web.push.apple.com"})
                raw = key.public_key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
                public = base64.urlsafe_b64encode(raw)
                keys[public.decode().rstrip("=")] = key
            except Exception:
                raise SystemExit("Check CHAUPAL_VAPID_KEYS and CHAUPAL_VAPID_CONTACT") from None
    return keys


async def resolve(host):
    records = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    addresses = [ipaddress.ip_address(record[4][0]) for record in records]
    if not addresses or any(not ip.is_global or ip.is_multicast for ip in addresses):
        raise ValueError("Invalid push service address")
    return str(addresses[0])


def retry_delay(headers):
    value = dict(headers).get("retry-after", "")
    if value.isdecimal():
        return min(int(value), TTL)
    try:
        return max(0, parsedate_to_datetime(value).timestamp() - time.time())
    except (TypeError, ValueError, OverflowError):
        return 0


class WebPush(AsyncExitStack):
    def __init__(self, keys, contact):
        super().__init__()
        self.keys = keys
        self.contact = contact
        self.pools = {}

    async def send(self, row, event_id):
        if not ENDPOINT.fullmatch(row["endpoint"]):
            raise ValueError("Invalid push endpoint")
        url = urlsplit(row["endpoint"])
        host = url.hostname
        address = await resolve(host)
        # Pool per provider so a shared IP cannot reuse another host's TLS connection.
        if host not in self.pools:
            self.pools[host] = await self.enter_async_context(httpcore.AsyncConnectionPool())
        headers = self.keys[row["vapid"]].sign(
            {"sub": self.contact, "aud": "https://" + host, "exp": int(time.time()) + 3600}
        )
        payload = http_ece.encrypt(
            event_id.encode(),
            private_key=ec.generate_private_key(ec.SECP256R1()),
            dh=row["p256dh"],
            auth_secret=row["auth"],
        )
        # Windows push channels identify the subscription in the query string.
        path = url.path + ("?" + url.query if url.query else "")
        target = httpcore.URL(scheme="https", host=address, target=path)
        async with self.pools[host].stream(
            "POST",
            target,
            headers={
                **headers,
                "Host": host,
                "Content-Type": "application/octet-stream",
                "Content-Encoding": "aes128gcm",
                "TTL": str(TTL),
            },
            content=payload,
            extensions={"sni_hostname": host},
        ) as response:
            headers = [(k.decode().lower(), v.decode("latin1")) for k, v in response.headers]
            return response.status, retry_delay(headers)
