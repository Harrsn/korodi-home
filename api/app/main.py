"""korodi-home-api: homelab data for the Korodi Home launcher."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import random
import secrets
import time
from contextlib import asynccontextmanager
from typing import Any, Awaitable, Callable

import httpx
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

from . import signing
from .collectors import nas as nas_collector
from .collectors import plex as plex_collector
from .config import Settings, get_settings
from .state import SourceState, Store

log = logging.getLogger("korodi-home-api")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

VERSION = "0.6.0"
MAX_ART_DIM = 1920
DETAIL_TTL = 60
_RATING_KEY = re.compile(r"^\d{1,12}$")
_APK_NAME = re.compile(r"^korodi-home-(\d+\.\d+\.\d+)-release\.apk$")


def read_latest_release(releases_dir: str) -> dict[str, Any] | None:
    """latest.json written by scripts/publish-launcher.sh, validated against the file on disk."""
    try:
        with open(os.path.join(releases_dir, "latest.json"), encoding="utf-8") as f:
            meta = json.load(f)
        name = meta.get("file", "")
        if not _APK_NAME.match(name):
            return None
        path = os.path.join(releases_dir, name)
        size = os.path.getsize(path)
        return {"versionName": meta["versionName"], "sha256": meta["sha256"], "size": size, "_path": path}
    except (OSError, ValueError, KeyError):
        return None


def _error_text(e: Exception) -> str:
    if isinstance(e, httpx.HTTPStatusError):
        return f"HTTP {e.response.status_code} from {e.request.url.host}"
    if isinstance(e, httpx.HTTPError):
        return f"{type(e).__name__} talking to {getattr(e.request, 'url', '?')}"
    return str(e) or type(e).__name__


async def _poll(name: str, state: SourceState, interval: int, fn: Callable[[], Awaitable[Any]],
                wake: asyncio.Event) -> None:
    """Run a collector forever, with jitter, keeping the last good result on failure."""
    await asyncio.sleep(random.uniform(0, 2))
    while True:
        try:
            state.success(await fn())
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 — collectors must never kill the loop
            state.failure(_error_text(e))
            log.warning("%s collector failed: %s", name, state.error)
        try:
            await asyncio.wait_for(wake.wait(), timeout=interval * random.uniform(0.9, 1.1))
        except asyncio.TimeoutError:
            pass
        wake.clear()


def create_app(settings: Settings | None = None, start_collectors: bool = True) -> FastAPI:
    settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        timeout = httpx.Timeout(settings.http_timeout)
        app.state.http = httpx.AsyncClient(timeout=timeout, follow_redirects=True)
        app.state.dsm_http = httpx.AsyncClient(timeout=timeout, verify=settings.dsm_verify_tls)
        app.state.wake = asyncio.Event()
        tasks: list[asyncio.Task] = []
        store: Store = app.state.store

        if start_collectors:

            if settings.plex_enabled:
                tasks.append(asyncio.create_task(_poll(
                    "plex", store.plex, settings.plex_interval,
                    lambda: plex_collector.collect(app.state.http, settings.plex_url, settings.plex_token, sign,
                                                   settings.plex_ondeck_limit, settings.plex_recent_limit),
                    app.state.wake)))
                session_cache: dict[str, Any] = app.state.plex_meta
                tasks.append(asyncio.create_task(_poll(
                    "sessions", store.sessions, settings.plex_sessions_interval,
                    lambda: plex_collector.collect_sessions(app.state.http, settings.plex_url, settings.plex_token,
                                                            sign, session_cache),
                    app.state.wake)))
            if settings.nas_enabled:
                dsm = (nas_collector.DsmClient(app.state.dsm_http, settings.dsm_url, settings.dsm_user, settings.dsm_pass)
                       if settings.dsm_enabled else None)
                probe = nas_collector.MountProbe()
                tasks.append(asyncio.create_task(_poll(
                    "nas", store.nas, settings.nas_interval,
                    lambda: nas_collector.collect(settings.nas_host, settings.nas_smb_port, settings.nas_mount,
                                                  settings.nas_probe_timeout, settings.nas_name, probe, dsm),
                    app.state.wake)))
        log.info("korodi-home-api %s up: plex=%s nas=%s dsm=%s", VERSION,
                 settings.plex_enabled, settings.nas_enabled, settings.dsm_enabled)
        try:
            yield
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await app.state.http.aclose()
            await app.state.dsm_http.aclose()

    def sign(path: str, w: int, h: int) -> str:
        return signing.sign_art(settings.art_signing_key, path, w, h, settings.art_url_ttl_days)

    app = FastAPI(title="korodi-home-api", version=VERSION, lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings
    app.state.plex_meta = {}            # machine identifier, shared with the sessions collector
    app.state.detail_cache = {}         # rating key -> (fetched_at, detail)
    app.state.store = Store(
        plex=SourceState(enabled=settings.plex_enabled),
        sessions=SourceState(enabled=settings.plex_enabled),
        nas=SourceState(enabled=settings.nas_enabled),
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization"],
        max_age=86400,
    )

    def require_token(request: Request) -> None:
        auth = request.headers.get("authorization", "")
        scheme, _, token = auth.partition(" ")
        if scheme.lower() != "bearer" or not secrets.compare_digest(token.strip(), settings.api_token):
            raise HTTPException(status_code=401, detail="unauthorized", headers={"WWW-Authenticate": "Bearer"})

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"ok": True, "version": VERSION}

    @app.get("/v1/summary", dependencies=[Depends(require_token)])
    async def summary() -> JSONResponse:
        store: Store = app.state.store
        body = {
            "version": VERSION,
            "generatedAt": time.time(),
            "sources": {
                "plex": store.plex.status(),
                "sessions": store.sessions.status(),
                "nas": store.nas.status(),
            },
            "plex": store.plex.data,
            "nowPlaying": store.sessions.data if store.sessions.ok else ([] if store.sessions.enabled else None),
            "nas": store.nas.data,
            "launcher": _public_release(),
        }
        return JSONResponse(body, headers={"Cache-Control": "no-store"})

    def _public_release() -> dict[str, Any] | None:
        rel = read_latest_release(settings.releases_dir)
        return {k: v for k, v in rel.items() if not k.startswith("_")} if rel else None

    @app.get("/v1/launcher/latest", dependencies=[Depends(require_token)])
    async def launcher_latest() -> dict[str, Any]:
        rel = _public_release()
        if not rel:
            raise HTTPException(status_code=404, detail="no release published")
        return rel

    @app.get("/v1/launcher/apk", dependencies=[Depends(require_token)])
    async def launcher_apk() -> FileResponse:
        rel = read_latest_release(settings.releases_dir)
        if not rel:
            raise HTTPException(status_code=404, detail="no release published")
        return FileResponse(rel["_path"], media_type="application/vnd.android.package-archive",
                            filename=os.path.basename(rel["_path"]),
                            headers={"Cache-Control": "no-store", "X-Content-SHA256": rel["sha256"]})

    @app.get("/v1/plex/item/{rating_key}", dependencies=[Depends(require_token)])
    async def plex_item(rating_key: str) -> JSONResponse:
        if not settings.plex_enabled:
            raise HTTPException(status_code=404, detail="plex not configured")
        if not _RATING_KEY.match(rating_key):
            raise HTTPException(status_code=400, detail="bad rating key")
        now = time.time()
        hit = app.state.detail_cache.get(rating_key)
        if hit and now - hit[0] < DETAIL_TTL:
            return JSONResponse(hit[1], headers={"Cache-Control": "no-store"})
        meta = app.state.plex_meta
        try:
            if not meta.get("machine_id"):
                meta["machine_id"] = await plex_collector.machine_identifier(
                    app.state.http, settings.plex_url, settings.plex_token)
            detail = await plex_collector.item_detail(app.state.http, settings.plex_url, settings.plex_token,
                                                      sign, meta.get("machine_id"), rating_key)
        except KeyError:
            raise HTTPException(status_code=404, detail="not found")
        except httpx.HTTPError as e:
            raise HTTPException(status_code=502, detail=_error_text(e))
        if len(app.state.detail_cache) > 200:
            app.state.detail_cache.clear()
        app.state.detail_cache[rating_key] = (now, detail)
        return JSONResponse(detail, headers={"Cache-Control": "no-store"})

    @app.post("/v1/refresh", dependencies=[Depends(require_token)], status_code=202)
    async def refresh() -> dict[str, bool]:
        app.state.wake.set()
        return {"queued": True}

    @app.get("/v1/art")
    async def art(
        p: str = Query(max_length=512),
        w: int = Query(ge=16, le=MAX_ART_DIM),
        h: int = Query(ge=16, le=MAX_ART_DIM),
        exp: int = Query(),
        sig: str = Query(max_length=64),
    ) -> Response:
        if not settings.plex_enabled or not plex_collector.art_path_allowed(p):
            raise HTTPException(status_code=404)
        if not signing.verify_art(settings.art_signing_key, p, w, h, exp, sig):
            raise HTTPException(status_code=403, detail="bad or expired signature")
        try:
            r = await plex_collector.fetch_art(app.state.http, settings.plex_url, settings.plex_token, p, w, h)
        except httpx.HTTPError:
            raise HTTPException(status_code=502, detail="plex unreachable")
        if r.status_code != 200:
            raise HTTPException(status_code=404 if r.status_code == 404 else 502)
        ctype = r.headers.get("content-type", "image/jpeg")
        if not ctype.startswith("image/"):
            raise HTTPException(status_code=502)
        return Response(content=r.content, media_type=ctype,
                        headers={"Cache-Control": "public, max-age=86400, immutable"})

    return app

