import asyncio
import time

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from app import signing
from app.collectors import nas, plex
from app.config import Settings
from app.main import create_app

TOKEN = "t" * 40
KEY = "k" * 40


def settings(**kw) -> Settings:
    base = dict(api_token=TOKEN, art_signing_key=KEY, _env_file=None)
    base.update(kw)
    return Settings(**base)


def sign(path, w, h):
    return signing.sign_art(KEY, path, w, h, 7)


# ---- signing ---------------------------------------------------------------------------

def test_sign_roundtrip_and_tamper():
    url = signing.sign_art(KEY, "/library/metadata/1/thumb/2", 300, 450, 7)
    q = dict(httpx.URL(url).params)
    assert signing.verify_art(KEY, q["p"], 300, 450, int(q["exp"]), q["sig"])
    assert not signing.verify_art(KEY, q["p"], 301, 450, int(q["exp"]), q["sig"])
    assert not signing.verify_art(KEY, "/library/metadata/9", 300, 450, int(q["exp"]), q["sig"])
    assert not signing.verify_art(KEY, q["p"], 300, 450, int(q["exp"]), q["sig"], now=int(q["exp"]) + 1)


def test_signed_urls_are_stable_within_a_day():
    a = signing.sign_art(KEY, "/library/x", 10 * 16, 16, 7, now=1_700_000_000)
    b = signing.sign_art(KEY, "/library/x", 10 * 16, 16, 7, now=1_700_000_000 + 3600)
    assert a == b


# ---- plex ------------------------------------------------------------------------------

EPISODE = {
    "type": "episode", "ratingKey": "101", "title": "Pilot", "grandparentTitle": "Severance",
    "parentIndex": 1, "index": 1, "duration": 3_000_000, "viewOffset": 1_500_000,
    "grandparentThumb": "/library/metadata/100/thumb/1", "grandparentArt": "/library/metadata/100/art/1",
    "addedAt": 1700000000,
}
MOVIE = {"type": "movie", "ratingKey": "7", "title": "Arrival", "year": 2016,
         "thumb": "/library/metadata/7/thumb/1", "art": "/library/metadata/7/art/1"}
SEASON = {"type": "season", "ratingKey": "55", "title": "Season 2", "parentTitle": "Andor",
          "thumb": "/library/metadata/55/thumb/1", "parentArt": "/library/metadata/50/art/1"}


def test_plex_normalize_episode():
    item = plex.normalize(EPISODE, sign)
    assert item["title"] == "Severance"
    assert item["subtitle"] == "S1 · E1 · Pilot"
    assert item["progress"] == pytest.approx(0.5)
    assert item["poster"].startswith("/v1/art?") and "metadata%2F100%2Fthumb" in item["poster"]


def test_plex_normalize_movie_season_and_unknown():
    assert plex.normalize(MOVIE, sign)["subtitle"] == "2016"
    s = plex.normalize(SEASON, sign)
    assert (s["title"], s["subtitle"]) == ("Andor", "Season 2")
    assert s["backdrop"] is not None
    assert plex.normalize({"type": "photo", "title": "x"}, sign) is None


def test_plex_rejects_non_library_art_paths():
    item = plex.normalize({**MOVIE, "thumb": "http://evil/x.png"}, sign)
    assert item["poster"] is None


@respx.mock
@pytest.mark.asyncio
async def test_plex_collect():
    respx.get("http://plex:32400/identity").respond(json={"MediaContainer": {"machineIdentifier": "abc123"}})
    respx.get("http://plex:32400/library/onDeck").respond(json={"MediaContainer": {"Metadata": [EPISODE]}})
    respx.get("http://plex:32400/library/recentlyAdded").respond(
        json={"MediaContainer": {"Metadata": [MOVIE, {"type": "clip"}, SEASON]}})
    async with httpx.AsyncClient() as c:
        out = await plex.collect(c, "http://plex:32400", "tok", sign, 4, 10)
    assert [i["title"] for i in out["onDeck"]] == ["Severance"]
    assert out["server"]["machineIdentifier"] == "abc123"
    assert out["onDeck"][0]["uri"] == "plex://server://abc123/com.plexapp.plugins.library/library/metadata/101"
    assert [i["title"] for i in out["recentlyAdded"]] == ["Arrival", "Andor"]
    assert all(c.request.headers["X-Plex-Token"] == "tok" for c in respx.calls)


def test_deep_link_rejects_bad_keys():
    assert plex.deep_link(None, "1") is None
    assert plex.deep_link("abc", "1/../x") is None
    assert plex.deep_link("abc", "42").endswith("/library/metadata/42")


SESSION_EP = {**EPISODE, "sessionKey": "7", "User": {"title": "alex"},
              "Player": {"title": "SHIELD Android TV", "platform": "Android", "state": "paused", "local": True},
              "Session": {"bandwidth": 8000}, "TranscodeSession": {"videoDecision": "transcode"}}
SESSION_TRACK = {"type": "track", "ratingKey": "900", "title": "Song", "grandparentTitle": "Artist",
                 "parentTitle": "Album", "parentThumb": "/library/metadata/899/thumb/1", "duration": 200000,
                 "viewOffset": 50000, "User": {"title": "sam"}, "Player": {"title": "iPhone", "state": "playing"}}


@respx.mock
@pytest.mark.asyncio
async def test_sessions_collect_orders_and_caches_identity():
    ident = respx.get("http://plex:32400/identity").respond(json={"MediaContainer": {"machineIdentifier": "abc"}})
    respx.get("http://plex:32400/status/sessions").respond(
        json={"MediaContainer": {"Metadata": [SESSION_EP, SESSION_TRACK, {"type": "photo"}]}})
    cache = {}
    async with httpx.AsyncClient() as c:
        out = await plex.collect_sessions(c, "http://plex:32400", "tok", sign, cache)
        await plex.collect_sessions(c, "http://plex:32400", "tok", sign, cache)
    assert ident.call_count == 1
    assert [s["state"] for s in out] == ["playing", "paused"]
    track, ep = out
    assert (track["title"], track["subtitle"], track["user"]) == ("Song", "Artist · Album", "sam")
    assert "w=300&h=300" in track["poster"]
    assert ep["user"] == "alex" and ep["player"] == "SHIELD Android TV" and ep["transcode"] == "transcode"
    assert ep["uri"].endswith("/library/metadata/101") and ep["progress"] == pytest.approx(0.5)


@respx.mock
@pytest.mark.asyncio
async def test_sessions_empty_server():
    respx.get("http://plex:32400/identity").respond(json={"MediaContainer": {"machineIdentifier": "abc"}})
    respx.get("http://plex:32400/status/sessions").respond(json={"MediaContainer": {"size": 0}})
    async with httpx.AsyncClient() as c:
        assert await plex.collect_sessions(c, "http://plex:32400", "tok", sign, {}) == []


# ---- nas -------------------------------------------------------------------------------

STORAGE = {
    "volumes": [{"id": "volume_1", "vol_path": "/volume1", "status": "normal",
                 "size": {"total": "7999999999999", "used": "4000000000000"}}],
    "disks": [{"name": "Drive 1", "status": "normal", "smart_status": "normal", "temp": 34}],
}


@respx.mock
@pytest.mark.asyncio
async def test_dsm_relogs_on_session_expiry():
    login = respx.post("https://nas:5001/webapi/entry.cgi").mock(side_effect=[
        httpx.Response(200, json={"success": True, "data": {"sid": "s1"}}),
        httpx.Response(200, json={"success": True, "data": {"sid": "s2"}}),
    ])

    def entry(request):
        api = request.url.params["api"]
        sid = request.url.params["_sid"]
        if api == "SYNO.DSM.Info" and sid == "s1":
            return httpx.Response(200, json={"success": False, "error": {"code": 119}})
        if api == "SYNO.DSM.Info":
            return httpx.Response(200, json={"success": True, "data": {
                "model": "DS920+", "temperature": 41, "uptime": 86400, "version_string": "DSM 7.2.2"}})
        return httpx.Response(200, json={"success": True, "data": STORAGE})

    respx.get("https://nas:5001/webapi/entry.cgi").mock(side_effect=entry)
    async with httpx.AsyncClient() as c:
        out = await nas.dsm_details(nas.DsmClient(c, "https://nas:5001", "u", "p"))
    assert login.call_count == 2
    assert out["model"] == "DS920+" and out["healthy"] is True
    assert out["volumes"][0]["usedBytes"] == 4_000_000_000_000


@respx.mock
@pytest.mark.asyncio
async def test_nas_permission_error_is_explained():
    respx.post("https://nas:5001/webapi/entry.cgi").respond(json={"success": True, "data": {"sid": "s"}})

    def entry(request):
        if request.url.params["api"] == "SYNO.DSM.Info":
            return httpx.Response(200, json={"success": True, "data": {"model": "DS920+"}})
        return httpx.Response(200, json={"success": False, "error": {"code": 105}})

    respx.get("https://nas:5001/webapi/entry.cgi").mock(side_effect=entry)
    async with httpx.AsyncClient() as c:
        with pytest.raises(nas.DsmError, match="administrators group"):
            await nas.dsm_details(nas.DsmClient(c, "https://nas:5001", "u", "p"))


# ---- NAS connection --------------------------------------------------------------------

def _mountinfo(tmp_path, entries):
    p = tmp_path / "mountinfo"
    p.write_text("".join(
        f"{i} 1 0:{i} / {mp} rw,relatime - {fs} {src} rw\n" for i, (mp, fs, src) in enumerate(entries, 30)))
    return str(p)


def test_mount_info_takes_topmost_entry(tmp_path):
    mi = _mountinfo(tmp_path, [("/nas", "ext4", "/dev/sda1"), ("/nas", "cifs", "//192.168.1.40/media"), ("/other", "cifs", "x")])
    assert nas.mount_info("/nas", mi) == {"fstype": "cifs", "source": "//192.168.1.40/media"}
    assert nas.mount_info("/missing", mi) is None


async def _smb_server():
    async def handle(reader, writer):
        writer.close()
    return await asyncio.start_server(handle, "127.0.0.1", 0)


@pytest.mark.asyncio
async def test_nas_connected(tmp_path):
    srv = await _smb_server()
    port = srv.sockets[0].getsockname()[1]
    share = tmp_path / "share"
    share.mkdir()
    mi = _mountinfo(tmp_path, [(str(share), "cifs", "//192.168.1.40/media")])
    async with srv:
        out = await nas.collect("127.0.0.1", port, str(share), 2.0, "Synology NAS", nas.MountProbe(), None, mi)
    assert out["status"] == "connected"
    assert out["smb"]["reachable"] and out["smb"]["latencyMs"] is not None
    assert out["mount"]["mounted"] and out["mount"]["totalBytes"] > 0
    assert out["dsm"] is None


@pytest.mark.asyncio
async def test_nas_not_mounted_and_unreachable(tmp_path):
    srv = await _smb_server()
    port = srv.sockets[0].getsockname()[1]
    mi = _mountinfo(tmp_path, [("/nas", "ext4", "/dev/sda1")])  # plain bind, share not mounted
    async with srv:
        out = await nas.collect("127.0.0.1", port, "/nas", 2.0, "NAS", nas.MountProbe(), None, mi)
    assert out["status"] == "not_mounted" and out["mount"]["totalBytes"] is None
    out = await nas.collect("127.0.0.1", 1, "/nas", 0.5, "NAS", nas.MountProbe(), None, mi)
    assert out["status"] == "unreachable"


@pytest.mark.asyncio
async def test_nas_stale_mount_times_out(tmp_path, monkeypatch):
    srv = await _smb_server()
    port = srv.sockets[0].getsockname()[1]
    share = tmp_path / "share"
    share.mkdir()
    mi = _mountinfo(tmp_path, [(str(share), "cifs", "//192.168.1.40/media")])
    monkeypatch.setattr(nas, "_statvfs", lambda p: time.sleep(1.5) or {})
    probe = nas.MountProbe()
    async with srv:
        out = await nas.collect("127.0.0.1", port, str(share), 0.3, "NAS", probe, None, mi)
        assert out["status"] == "stale" and "stale" in out["mount"]["error"]
        again = await nas.collect("127.0.0.1", port, str(share), 0.3, "NAS", probe, None, mi)
        assert "still hung" in again["mount"]["error"]   # no pile-up of blocked threads
        await asyncio.sleep(1.5)
        monkeypatch.setattr(nas, "_statvfs", lambda p: {"totalBytes": 10, "freeBytes": 4, "usedBytes": 6})
        ok = await nas.collect("127.0.0.1", port, str(share), 0.3, "NAS", probe, None, mi)
    assert ok["status"] == "connected" and ok["mount"]["usedBytes"] == 6


# ---- HTTP API --------------------------------------------------------------------------

def test_summary_requires_token_and_reports_sources():
    app = create_app(settings(plex_url="http://plex:32400", plex_token="x"), start_collectors=False)
    with TestClient(app) as client:
        assert client.get("/healthz").json()["ok"] is True
        assert client.get("/v1/summary").status_code == 401
        assert client.get("/v1/summary", headers={"Authorization": "Bearer nope"}).status_code == 401
        app.state.store.plex.success({"onDeck": [], "recentlyAdded": []})
        r = client.get("/v1/summary", headers={"Authorization": f"Bearer {TOKEN}"})
        assert r.status_code == 200
        body = r.json()
        assert body["sources"]["plex"]["ok"] is True
        assert body["sources"]["nas"]["enabled"] is False
        assert "servers" not in body and "servers" not in body["sources"]
        assert body["nowPlaying"] is None or body["nowPlaying"] == []   # sessions not polled yet
        assert body["sources"]["sessions"]["enabled"] is True
        assert r.headers["cache-control"] == "no-store"


def test_cors_preflight_for_launcher_origin():
    app = create_app(settings(), start_collectors=False)
    with TestClient(app) as client:
        r = client.options("/v1/summary", headers={
            "Origin": "https://appassets.androidplatform.net",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "authorization"})
        assert r.headers["access-control-allow-origin"] == "https://appassets.androidplatform.net"
        r = client.options("/v1/summary", headers={
            "Origin": "https://evil.example", "Access-Control-Request-Method": "GET"})
        assert "access-control-allow-origin" not in r.headers


@respx.mock
def test_art_proxy_checks_signature_and_streams_image():
    respx.get("http://plex:32400/photo/:/transcode").respond(
        content=b"\xff\xd8jpeg", headers={"content-type": "image/jpeg"})
    app = create_app(settings(plex_url="http://plex:32400", plex_token="x"), start_collectors=False)
    with TestClient(app) as client:
        url = signing.sign_art(KEY, "/library/metadata/1/thumb/2", 300, 450, 7)
        r = client.get(url)
        assert r.status_code == 200 and r.content == b"\xff\xd8jpeg"
        assert "immutable" in r.headers["cache-control"]
        bad = url.replace("w=300", "w=301")
        assert client.get(bad).status_code == 403
        forged = signing.sign_art(KEY, "/:/prefs", 300, 450, 7)
        assert client.get(forged).status_code == 404


# ---- 0.6: item details, external art, releases ---------------------------------------------

SHOW = {"type": "show", "ratingKey": "100", "title": "Severance", "year": 2022, "summary": "Work-life balance.",
        "contentRating": "TV-MA", "audienceRating": 8.7, "thumb": "/library/metadata/100/thumb/1",
        "art": "/library/metadata/100/art/1", "leafCount": 19, "viewedLeafCount": 10,
        "Genre": [{"tag": "Drama"}, {"tag": "Mystery"}],
        "Role": [{"tag": "Adam Scott", "role": "Mark", "thumb": "https://metadata-static.plex.tv/people/abc.jpg"},
                 {"tag": "No Photo", "role": "X", "thumb": "http://evil.example/x.jpg"}]}
SEASONS = [{"type": "season", "ratingKey": "101", "index": 1, "title": "Season 1", "leafCount": 9,
            "viewedLeafCount": 9, "viewCount": 1, "thumb": "/library/metadata/101/thumb/1"},
           {"type": "season", "ratingKey": "102", "index": 2, "title": "Season 2", "leafCount": 10,
            "thumb": "/library/metadata/102/thumb/1"}]


@respx.mock
@pytest.mark.asyncio
async def test_item_detail_show_with_seasons_and_cast():
    respx.get("http://plex:32400/library/metadata/100").respond(json={"MediaContainer": {"Metadata": [SHOW]}})
    respx.get("http://plex:32400/library/metadata/100/children").respond(json={"MediaContainer": {"Metadata": SEASONS}})
    async with httpx.AsyncClient() as c:
        d = await plex.item_detail(c, "http://plex:32400", "tok", sign, "abc", "100")
    assert d["title"] == "Severance" and d["genres"] == ["Drama", "Mystery"] and d["rating"] == 8.7
    assert d["cast"][0]["photo"] and "metadata-static" in d["cast"][0]["photo"]
    assert d["cast"][1]["photo"] is None                       # non-allowlisted host never gets signed
    assert [s["index"] for s in d["children"]] == [1, 2] and d["children"][0]["watched"] is True
    assert d["children"][1]["uri"].endswith("/metadata/102") and d["showKey"] == "100"


@respx.mock
@pytest.mark.asyncio
async def test_item_detail_episode_and_missing():
    ep = {**EPISODE, "summary": "Pilot.", "thumb": "/library/metadata/101/thumb/9",
          "grandparentRatingKey": 100, "parentRatingKey": 110}
    respx.get("http://plex:32400/library/metadata/101").respond(json={"MediaContainer": {"Metadata": [ep]}})
    respx.get("http://plex:32400/library/metadata/999").respond(status_code=404)
    async with httpx.AsyncClient() as c:
        d = await plex.item_detail(c, "http://plex:32400", "tok", sign, "abc", "101")
        assert d["show"] == {"ratingKey": "100", "title": "Severance"} and d["still"] and d["children"] == []
        assert d["showKey"] == "100"
        with pytest.raises(KeyError):
            await plex.item_detail(c, "http://plex:32400", "tok", sign, "abc", "999")


def test_art_allowlist():
    assert plex.art_path_allowed("/library/metadata/1/thumb/2")
    assert plex.art_path_allowed("https://metadata-static.plex.tv/a.jpg")
    assert not plex.art_path_allowed("https://evil.example/a.jpg")
    assert not plex.art_path_allowed("/library/../:/prefs")
    assert not plex.art_path_allowed(None)


@respx.mock
def test_item_endpoint_validates_and_caches():
    respx.get("http://plex:32400/identity").respond(json={"MediaContainer": {"machineIdentifier": "abc"}})
    meta = respx.get("http://plex:32400/library/metadata/100").respond(json={"MediaContainer": {"Metadata": [SHOW]}})
    respx.get("http://plex:32400/library/metadata/100/children").respond(json={"MediaContainer": {"Metadata": SEASONS}})
    app = create_app(settings(plex_url="http://plex:32400", plex_token="x"), start_collectors=False)
    auth = {"Authorization": f"Bearer {TOKEN}"}
    with TestClient(app) as client:
        assert client.get("/v1/plex/item/100").status_code == 401
        assert client.get("/v1/plex/item/abc", headers=auth).status_code == 400
        r = client.get("/v1/plex/item/100", headers=auth)
        assert r.status_code == 200 and r.json()["uri"].startswith("plex://server://abc/")
        client.get("/v1/plex/item/100", headers=auth)
        assert meta.call_count == 1                            # second hit served from cache


def test_launcher_release_endpoints(tmp_path):
    apk = tmp_path / "korodi-home-0.6.0-release.apk"
    apk.write_bytes(b"PK\x03\x04fake-apk")
    import hashlib, json as _json
    sha = hashlib.sha256(apk.read_bytes()).hexdigest()
    (tmp_path / "latest.json").write_text(_json.dumps({"versionName": "0.6.0", "file": apk.name, "sha256": sha}))
    app = create_app(settings(releases_dir=str(tmp_path)), start_collectors=False)
    auth = {"Authorization": f"Bearer {TOKEN}"}
    with TestClient(app) as client:
        assert client.get("/v1/launcher/apk").status_code == 401
        latest = client.get("/v1/launcher/latest", headers=auth).json()
        assert latest == {"versionName": "0.6.0", "sha256": sha, "size": apk.stat().st_size}
        r = client.get("/v1/launcher/apk", headers=auth)
        assert r.content == apk.read_bytes() and r.headers["x-content-sha256"] == sha
        assert client.get("/v1/summary", headers=auth).json()["launcher"]["versionName"] == "0.6.0"
        (tmp_path / "latest.json").write_text(_json.dumps({"versionName": "9", "file": "../../etc/passwd", "sha256": "x"}))
        assert client.get("/v1/launcher/latest", headers=auth).status_code == 404


def test_publish_script(tmp_path):
    import subprocess, shutil, json as _json, pathlib
    root = tmp_path / "api"
    (root / "scripts").mkdir(parents=True)
    shutil.copy(pathlib.Path(__file__).parent.parent / "scripts" / "publish-launcher.sh", root / "scripts")
    apk = tmp_path / "korodi-home-1.2.3-release.apk"
    apk.write_bytes(b"apk")
    out = subprocess.run([str(root / "scripts" / "publish-launcher.sh"), str(apk)], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    meta = _json.loads((root / "releases" / "latest.json").read_text())
    assert meta["versionName"] == "1.2.3" and meta["file"] == apk.name
    bad = tmp_path / "evil.apk"; bad.write_bytes(b"x")
    assert subprocess.run([str(root / "scripts" / "publish-launcher.sh"), str(bad)], capture_output=True).returncode != 0
