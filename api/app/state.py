"""In-memory cache of the latest result from each collector."""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any


@dataclass
class SourceState:
    enabled: bool
    data: Any = None
    ok: bool = False
    error: str | None = None
    updated_at: float | None = None      # last successful refresh (epoch seconds)
    attempted_at: float | None = None    # last attempt, success or not

    def success(self, data: Any) -> None:
        now = time.time()
        self.data = data
        self.ok = True
        self.error = None
        self.updated_at = now
        self.attempted_at = now

    def failure(self, error: str) -> None:
        # Keep the last good data; the client shows it as stale.
        self.ok = False
        self.error = error[:300]
        self.attempted_at = time.time()

    def status(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "ok": self.ok,
            "error": self.error,
            "updatedAt": self.updated_at,
        }


@dataclass
class Store:
    plex: SourceState
    sessions: SourceState
    nas: SourceState
    started_at: float = field(default_factory=time.time)
