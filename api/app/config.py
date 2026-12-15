"""Runtime configuration, from environment variables (or a .env file)."""
from __future__ import annotations

from functools import lru_cache

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # --- API -----------------------------------------------------------------------------
    api_token: str = Field(min_length=32, description="Bearer token the launcher sends.")
    art_signing_key: str = Field(min_length=32, description="HMAC key for signed artwork URLs.")
    cors_origins: str = "https://appassets.androidplatform.net"
    art_url_ttl_days: int = 7

    # --- Plex ------------------------------------------------------------------------------
    plex_url: str | None = None          # e.g. http://host.docker.internal:32400
    plex_token: str | None = None
    plex_ondeck_limit: int = 8
    plex_recent_limit: int = 16
    plex_interval: int = 60
    plex_sessions_interval: int = 10

    # --- NAS connection ----------------------------------------------------------------------
    nas_host: str | None = None          # e.g. 192.168.1.40 — enables the NAS source
    nas_name: str = "Synology NAS"
    nas_smb_port: int = 445
    nas_mount: str = "/nas"              # in-container path of the host's CIFS mount (bind, read-only)
    nas_probe_timeout: float = 3.0
    nas_interval: int = 30

    # Optional DSM enrichment (model, temperature, uptime, volume health). Needs an admin-group user.
    dsm_url: str | None = None           # e.g. https://192.168.1.40:5001
    dsm_user: str | None = None
    dsm_pass: str | None = None
    dsm_verify_tls: bool = False         # DSM ships a self-signed cert on 5001

    releases_dir: str = "/releases"     # launcher APKs + latest.json (scripts/publish-launcher.sh)

    http_timeout: float = 8.0

    @field_validator("plex_url", "dsm_url")
    @classmethod
    def _strip_slash(cls, v: str | None) -> str | None:
        return v.rstrip("/") if v else v

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def plex_enabled(self) -> bool:
        return bool(self.plex_url and self.plex_token)

    @property
    def nas_enabled(self) -> bool:
        return bool(self.nas_host)

    @property
    def dsm_enabled(self) -> bool:
        return bool(self.dsm_url and self.dsm_user and self.dsm_pass)


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
