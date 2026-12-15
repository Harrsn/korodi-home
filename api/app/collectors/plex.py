"""Plex: On Deck and Recently Added, normalized for the launcher."""
from __future__ import annotations

from typing import Any, Callable

import httpx

ArtSigner = Callable[[str, int, int], str]

POSTER = (300, 450)
BACKDROP = (1280, 720)


def _headers(token: str) -> dict[str, str]:
    return {
        "Accept": "application/json",
        "X-Plex-Token": token,
        "X-Plex-Product": "Korodi Home",
        "X-Plex-Client-Identifier": "korodi-home-api",
    }


# Plex serves local art under /library/; cast photos and some posters come from Plex's metadata CDN.
EXTERNAL_ART_PREFIXES = ("https://metadata-static.plex.tv/", "https://image.tmdb.org/")


def art_path_allowed(path: str | None) -> bool:
    if not path or ".." in path or len(path) > 512:
        return False
    return path.startswith("/library/") or path.startswith(EXTERNAL_ART_PREFIXES)


def _art(sign: ArtSigner, path: str | None, size: tuple[int, int]) -> str | None:
    if not art_path_allowed(path):
        return None
    return sign(path, *size)


def deep_link(machine_id: str | None, rating_key: str | None) -> str | None:
    """URI the Plex Android/Android TV app accepts via ACTION_VIEW."""
    if not machine_id or not rating_key or not str(rating_key).isdigit():
        return None
    return f"plex://server://{machine_id}/com.plexapp.plugins.library/library/metadata/{rating_key}"


def normalize(m: dict[str, Any], sign: ArtSigner, machine_id: str | None = None) -> dict[str, Any] | None:
    """Map a Plex Metadata entry to the launcher's item shape. Returns None for unsupported types."""
    kind = m.get("type")
    duration = m.get("duration")
    offset = m.get("viewOffset")
    progress = None
    if duration and offset:
        progress = max(0.0, min(1.0, offset / duration))

    if kind == "episode":
        season, ep = m.get("parentIndex"), m.get("index")
        code = " · ".join(p for p in (f"S{season}" if season is not None else "", f"E{ep}" if ep is not None else "") if p)
        title = m.get("grandparentTitle") or m.get("title") or "Episode"
        subtitle = " · ".join(p for p in (code, m.get("title")) if p)
        poster = m.get("grandparentThumb") or m.get("parentThumb") or m.get("thumb")
        backdrop = m.get("grandparentArt") or m.get("art")
    elif kind == "movie":
        title = m.get("title") or "Movie"
        subtitle = str(m["year"]) if m.get("year") else None
        poster = m.get("thumb")
        backdrop = m.get("art")
    elif kind == "season":
        title = m.get("parentTitle") or m.get("title") or "Season"
        subtitle = m.get("title")
        poster = m.get("thumb") or m.get("parentThumb")
        backdrop = m.get("art") or m.get("parentArt")
    elif kind == "show":
        title = m.get("title") or "Show"
        subtitle = str(m["year"]) if m.get("year") else None
        poster = m.get("thumb")
        backdrop = m.get("art")
    elif kind == "track":
        title = m.get("title") or "Track"
        subtitle = " · ".join(p for p in (m.get("grandparentTitle"), m.get("parentTitle")) if p) or None
        poster = m.get("parentThumb") or m.get("thumb") or m.get("grandparentThumb")
        backdrop = m.get("grandparentArt") or m.get("art")
    else:
        return None

    rating_key = str(m.get("ratingKey", ""))
    show_key = m.get("grandparentRatingKey") if kind == "episode" else m.get("parentRatingKey") if kind == "season" else None
    return {
        "ratingKey": rating_key,
        "showKey": str(show_key) if show_key else (rating_key if kind == "show" else None),
        "uri": deep_link(machine_id, rating_key),
        "type": kind,
        "title": title,
        "subtitle": subtitle,
        "year": m.get("year"),
        "progress": progress,
        "durationMs": duration,
        "viewOffsetMs": offset,
        "addedAt": m.get("addedAt"),
        "poster": _art(sign, poster, POSTER),
        "backdrop": _art(sign, backdrop, BACKDROP),
    }


def _items(payload: dict[str, Any], sign: ArtSigner, limit: int, machine_id: str | None) -> list[dict[str, Any]]:
    metadata = (payload.get("MediaContainer") or {}).get("Metadata") or []
    out = []
    for m in metadata:
        item = normalize(m, sign, machine_id)
        if item:
            out.append(item)
        if len(out) >= limit:
            break
    return out


async def collect(client: httpx.AsyncClient, url: str, token: str, sign: ArtSigner,
                  ondeck_limit: int, recent_limit: int) -> dict[str, Any]:
    h = _headers(token)
    ident = await client.get(f"{url}/identity", headers=h)
    ident.raise_for_status()
    machine_id = (ident.json().get("MediaContainer") or {}).get("machineIdentifier")
    ondeck = await client.get(f"{url}/library/onDeck", headers=h,
                              params={"X-Plex-Container-Start": 0, "X-Plex-Container-Size": ondeck_limit})
    ondeck.raise_for_status()
    recent = await client.get(f"{url}/library/recentlyAdded", headers=h,
                              params={"X-Plex-Container-Start": 0, "X-Plex-Container-Size": recent_limit * 2})
    recent.raise_for_status()
    return {
        "server": {"machineIdentifier": machine_id},
        "onDeck": _items(ondeck.json(), sign, ondeck_limit, machine_id),
        "recentlyAdded": _items(recent.json(), sign, recent_limit, machine_id),
    }


async def fetch_art(client: httpx.AsyncClient, url: str, token: str, path: str, w: int, h: int) -> httpx.Response:
    """Ask Plex's photo transcoder for a resized image."""
    return await client.get(
        f"{url}/photo/:/transcode",
        params={"url": path, "width": w, "height": h, "minSize": 1, "upscale": 1, "X-Plex-Token": token},
        headers={"Accept": "image/*"},
    )


SQUARE = (300, 300)


def normalize_session(m: dict[str, Any], sign: ArtSigner, machine_id: str | None) -> dict[str, Any] | None:
    """A /status/sessions entry: the item plus who is watching, where, and how."""
    item = normalize(m, sign, machine_id)
    if item is None:
        return None
    if m.get("type") == "track":
        thumb = m.get("parentThumb") or m.get("thumb")
        item["poster"] = _art(sign, thumb, SQUARE)
    user = m.get("User") or {}
    player = m.get("Player") or {}
    session = m.get("Session") or {}
    transcode = m.get("TranscodeSession") or {}
    decision = (transcode.get("videoDecision") or transcode.get("audioDecision") or "direct play") if transcode else "direct play"
    item.update({
        "sessionKey": str(m.get("sessionKey") or session.get("id") or item["ratingKey"]),
        "user": user.get("title"),
        "player": player.get("title") or player.get("product"),
        "platform": player.get("platform"),
        "state": player.get("state") or "playing",      # playing | paused | buffering
        "local": bool(player.get("local")),
        "transcode": decision,                          # "transcode" | "copy" | "direct play"
        "bandwidthKbps": session.get("bandwidth"),
    })
    return item


async def machine_identifier(client: httpx.AsyncClient, url: str, token: str) -> str | None:
    r = await client.get(f"{url}/identity", headers=_headers(token))
    r.raise_for_status()
    return (r.json().get("MediaContainer") or {}).get("machineIdentifier")


async def collect_sessions(client: httpx.AsyncClient, url: str, token: str, sign: ArtSigner,
                           cache: dict[str, Any]) -> list[dict[str, Any]]:
    """Currently playing streams on the server. `cache` keeps the machine identifier between polls."""
    if not cache.get("machine_id"):
        cache["machine_id"] = await machine_identifier(client, url, token)
    r = await client.get(f"{url}/status/sessions", headers=_headers(token))
    r.raise_for_status()
    metadata = (r.json().get("MediaContainer") or {}).get("Metadata") or []
    out = [s for s in (normalize_session(m, sign, cache["machine_id"]) for m in metadata) if s]
    order = {"playing": 0, "buffering": 1, "paused": 2}
    out.sort(key=lambda s: order.get(s["state"], 3))
    return out


# ---- Item details -------------------------------------------------------------------------

STILL = (480, 270)
PHOTO = (200, 200)


def _tags(m: dict[str, Any], field: str, limit: int) -> list[str]:
    return [t.get("tag") for t in (m.get(field) or [])[:limit] if t.get("tag")]


def _child(c: dict[str, Any], sign: ArtSigner, machine_id: str | None) -> dict[str, Any] | None:
    kind = c.get("type")
    duration, offset = c.get("duration"), c.get("viewOffset")
    base = {
        "ratingKey": str(c.get("ratingKey", "")),
        "type": kind,
        "index": c.get("index"),
        "title": c.get("title"),
        "watched": bool(c.get("viewCount")),
        "progress": max(0.0, min(1.0, offset / duration)) if duration and offset else None,
        "durationMs": duration,
        "uri": deep_link(machine_id, str(c.get("ratingKey", ""))),
    }
    if kind == "season":
        base.update({
            "subtitle": f"{c.get('leafCount', 0)} episodes" if c.get("leafCount") is not None else None,
            "poster": _art(sign, c.get("thumb") or c.get("parentThumb"), POSTER),
            "leafCount": c.get("leafCount"),
            "viewedLeafCount": c.get("viewedLeafCount"),
        })
    elif kind == "episode":
        base.update({
            "subtitle": f"S{c.get('parentIndex')} · E{c.get('index')}" if c.get("index") is not None else None,
            "still": _art(sign, c.get("thumb"), STILL),
            "summary": (c.get("summary") or "")[:400] or None,
            "airDate": c.get("originallyAvailableAt"),
        })
    else:
        return None
    return base


async def item_detail(client: httpx.AsyncClient, url: str, token: str, sign: ArtSigner,
                      machine_id: str | None, rating_key: str) -> dict[str, Any]:
    h = _headers(token)
    r = await client.get(f"{url}/library/metadata/{rating_key}", headers=h)
    if r.status_code == 404:
        raise KeyError(rating_key)
    r.raise_for_status()
    items = (r.json().get("MediaContainer") or {}).get("Metadata") or []
    if not items:
        raise KeyError(rating_key)
    m = items[0]
    kind = m.get("type")
    detail = normalize(m, sign, machine_id) or {
        "ratingKey": rating_key, "type": kind, "title": m.get("title"), "subtitle": None,
        "poster": _art(sign, m.get("thumb"), POSTER), "backdrop": _art(sign, m.get("art"), BACKDROP),
        "uri": deep_link(machine_id, rating_key),
    }
    detail.update({
        "summary": m.get("summary") or None,
        "tagline": m.get("tagline") or None,
        "contentRating": m.get("contentRating"),
        "rating": m.get("audienceRating") or m.get("rating"),
        "studio": m.get("studio"),
        "airDate": m.get("originallyAvailableAt"),
        "genres": _tags(m, "Genre", 4),
        "directors": _tags(m, "Director", 2),
        "cast": [{"name": c.get("tag"), "role": c.get("role"), "photo": _art(sign, c.get("thumb"), PHOTO)}
                 for c in (m.get("Role") or [])[:12] if c.get("tag")],
        "watched": bool(m.get("viewCount")),
        "leafCount": m.get("leafCount"),
        "viewedLeafCount": m.get("viewedLeafCount"),
        "children": [],
    })
    if kind == "episode":
        detail["still"] = _art(sign, m.get("thumb"), STILL)
        detail["show"] = {"ratingKey": str(m.get("grandparentRatingKey") or ""), "title": m.get("grandparentTitle")}
        detail["season"] = {"ratingKey": str(m.get("parentRatingKey") or ""), "index": m.get("parentIndex")}
    if kind == "season":
        detail["show"] = {"ratingKey": str(m.get("parentRatingKey") or ""), "title": m.get("parentTitle")}
    if kind in ("show", "season"):
        cr = await client.get(f"{url}/library/metadata/{rating_key}/children", headers=h)
        cr.raise_for_status()
        kids = (cr.json().get("MediaContainer") or {}).get("Metadata") or []
        detail["children"] = [c for c in (_child(k, sign, machine_id) for k in kids) if c]
    return detail
