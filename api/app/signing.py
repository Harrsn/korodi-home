"""HMAC-signed artwork URLs, so <img> tags can load art without the bearer token."""
from __future__ import annotations

import hashlib
import hmac
import time
from urllib.parse import urlencode

DAY = 86400


def _sig(key: str, path: str, w: int, h: int, exp: int) -> str:
    msg = f"{path}|{w}|{h}|{exp}".encode()
    return hmac.new(key.encode(), msg, hashlib.sha256).hexdigest()[:32]


def sign_art(key: str, path: str, w: int, h: int, ttl_days: int, now: float | None = None) -> str:
    """Relative URL for /v1/art. Expiry is bucketed to the day so URLs stay stable (cacheable)."""
    now = time.time() if now is None else now
    exp = (int(now) // DAY + 1 + ttl_days) * DAY
    q = urlencode({"p": path, "w": w, "h": h, "exp": exp, "sig": _sig(key, path, w, h, exp)})
    return f"/v1/art?{q}"


def verify_art(key: str, path: str, w: int, h: int, exp: int, sig: str, now: float | None = None) -> bool:
    now = time.time() if now is None else now
    if exp < now:
        return False
    return hmac.compare_digest(_sig(key, path, w, h, exp), sig)
