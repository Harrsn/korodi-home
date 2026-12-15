"""NAS connection: SMB reachability, the host's CIFS mount of the share, and optional DSM details."""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any

import httpx

_CIFS_TYPES = {"cifs", "smb3", "smbfs"}

# DSM error codes that mean "log in again".
_SESSION_ERRORS = {106, 107, 119}
_PERMISSION_ERRORS = {105}


class DsmError(RuntimeError):
    def __init__(self, api: str, code: int | None):
        self.code = code
        hint = ""
        if code in _PERMISSION_ERRORS:
            hint = " (permission denied: storage stats need a DSM user in the administrators group)"
        elif code == 400:
            hint = " (bad username or password)"
        elif code == 403 or code == 404:
            hint = " (2-step verification is on for this user; use an account without it)"
        super().__init__(f"{api} failed with DSM error {code}{hint}")


def _num(v: Any) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


class DsmClient:
    def __init__(self, client: httpx.AsyncClient, url: str, user: str, password: str):
        self.client = client
        self.url = url
        self.user = user
        self.password = password
        self.sid: str | None = None

    async def _login(self) -> None:
        r = await self.client.post(f"{self.url}/webapi/entry.cgi", data={
            "api": "SYNO.API.Auth", "version": "6", "method": "login",
            "account": self.user, "passwd": self.password,
            "session": "KorodiHome", "format": "sid",
        })
        r.raise_for_status()
        body = r.json()
        if not body.get("success"):
            raise DsmError("SYNO.API.Auth", (body.get("error") or {}).get("code"))
        self.sid = body["data"]["sid"]

    async def call(self, api: str, version: int, method: str, **params: Any) -> dict[str, Any]:
        for attempt in (1, 2):
            if not self.sid:
                await self._login()
            r = await self.client.get(f"{self.url}/webapi/entry.cgi", params={
                "api": api, "version": version, "method": method, "_sid": self.sid, **params,
            })
            r.raise_for_status()
            body = r.json()
            if body.get("success"):
                return body.get("data") or {}
            code = (body.get("error") or {}).get("code")
            if code in _SESSION_ERRORS and attempt == 1:
                self.sid = None
                continue
            raise DsmError(api, code)
        raise DsmError(api, None)


def parse_volumes(storage: dict[str, Any]) -> list[dict[str, Any]]:
    out = []
    for v in storage.get("volumes") or []:
        size = v.get("size") or {}
        total, used = _num(size.get("total")), _num(size.get("used"))
        out.append({
            "id": v.get("id") or v.get("vol_path"),
            "path": v.get("vol_path"),
            "status": v.get("status"),
            "totalBytes": total,
            "usedBytes": used,
        })
    return out


def parse_disks(storage: dict[str, Any]) -> list[dict[str, Any]]:
    return [{
        "name": d.get("name") or d.get("id"),
        "status": d.get("status"),
        "smart": d.get("smart_status"),
        "temperatureC": _num(d.get("temp")),
    } for d in storage.get("disks") or []]


async def dsm_details(dsm: DsmClient) -> dict[str, Any]:
    info = await dsm.call("SYNO.DSM.Info", 2, "getinfo")
    storage = await dsm.call("SYNO.Storage.CGI.Storage", 1, "load_info")
    volumes = parse_volumes(storage)
    disks = parse_disks(storage)
    unhealthy = [v for v in volumes if (v.get("status") or "normal") != "normal"]
    unhealthy += [d for d in disks if (d.get("status") or "normal") not in ("normal", "initialized")]
    return {
        "model": info.get("model"),
        "dsmVersion": info.get("version_string"),
        "temperatureC": _num(info.get("temperature")),
        "uptimeSeconds": _num(info.get("uptime")),
        "healthy": not unhealthy,
        "volumes": volumes,
        "disks": disks,
    }


async def smb_reachable(host: str, port: int, timeout: float) -> float | None:
    """TCP connect time to the SMB port in ms, or None if unreachable."""
    start = time.perf_counter()
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
    except (OSError, asyncio.TimeoutError):
        return None
    latency = (time.perf_counter() - start) * 1000
    writer.close()
    try:
        await writer.wait_closed()
    except OSError:
        pass
    return round(latency, 1)


def mount_info(path: str, mountinfo: str = "/proc/self/mountinfo") -> dict[str, Any] | None:
    """The topmost mount at `path` from mountinfo: {fstype, source}. None if nothing is mounted there."""
    found = None
    try:
        with open(mountinfo, encoding="utf-8") as f:
            for line in f:
                left, _, right = line.partition(" - ")
                fields = left.split()
                if len(fields) < 5:
                    continue
                mountpoint = fields[4].replace("\\040", " ")
                if mountpoint != path:
                    continue
                rf = right.split()
                found = {"fstype": rf[0] if rf else None, "source": rf[1] if len(rf) > 1 else None}
    except OSError:
        return None
    return found


def _statvfs(path: str) -> dict[str, int]:
    st = os.statvfs(path)
    total = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    return {"totalBytes": total, "freeBytes": free, "usedBytes": total - st.f_bfree * st.f_frsize}


class MountProbe:
    """statvfs on a CIFS mount can hang when the server vanishes; never let probes pile up."""

    def __init__(self) -> None:
        self._busy = False

    async def usage(self, path: str, timeout: float) -> dict[str, int] | None:
        if self._busy:
            raise TimeoutError("previous mount check is still hung")
        self._busy = True
        task = asyncio.get_running_loop().run_in_executor(None, _statvfs, path)
        try:
            return await asyncio.wait_for(asyncio.shield(task), timeout)
        except asyncio.TimeoutError:
            task.add_done_callback(lambda _: setattr(self, "_busy", False))
            raise TimeoutError("mount did not respond (stale CIFS mount?)") from None
        except OSError:
            self._busy = False
            return None
        finally:
            if task.done():
                self._busy = False


async def collect(host: str, port: int, mount_path: str, timeout: float, name: str,
                  probe: MountProbe, dsm: DsmClient | None,
                  mountinfo: str = "/proc/self/mountinfo") -> dict[str, Any]:
    latency = await smb_reachable(host, port, timeout)

    mi = mount_info(mount_path, mountinfo)
    mounted = bool(mi and (mi.get("fstype") or "").lower() in _CIFS_TYPES)
    usage = None
    mount_error = None
    if mounted:
        try:
            usage = await probe.usage(mount_path, timeout)
        except TimeoutError as e:
            mount_error = str(e)

    dsm_data = None
    dsm_error = None
    if dsm is not None:
        try:
            dsm_data = await dsm_details(dsm)
        except Exception as e:  # noqa: BLE001 — DSM is optional enrichment
            dsm_error = str(e)[:200]

    reachable = latency is not None
    if not reachable:
        status = "unreachable"
    elif not mounted:
        status = "not_mounted"
    elif mount_error:
        status = "stale"
    elif dsm_data and not dsm_data["healthy"]:
        status = "degraded"
    else:
        status = "connected"

    return {
        "name": name,
        "host": host,
        "status": status,
        "smb": {"reachable": reachable, "latencyMs": latency, "port": port},
        "mount": {
            "mounted": mounted,
            "source": (mi or {}).get("source"),
            "fstype": (mi or {}).get("fstype"),
            "error": mount_error,
            **(usage or {"totalBytes": None, "freeBytes": None, "usedBytes": None}),
        },
        "dsm": dsm_data,
        "dsmError": dsm_error,
    }
