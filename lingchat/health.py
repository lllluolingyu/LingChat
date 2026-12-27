"""Local-only probes shared by the service command, browser and paired phone."""

from __future__ import annotations

import asyncio
import time
from typing import TYPE_CHECKING, Any

from lingcore.config import AgentProfile
from lingcore.home.activity import HomeActivity
from lingcore.home.status import owner_health
from lingcore.model_readiness import check_model
from lingcore.sessions import SessionStore

if TYPE_CHECKING:
    from lingchat.encrypted import EncryptedMobile
    from lingchat.session import WebSession


def _storage(profile: AgentProfile, store: SessionStore | None) -> str:
    if store is None:
        return "unavailable" if profile.sessions.enabled else "disabled"
    return "readable" if store.check_readable() else "unavailable"


def _checks(profile: AgentProfile, store: SessionStore | None) -> dict[str, Any]:
    # Keep failures independent. Exception strings can include file paths or keys.
    try:
        info = owner_health(profile)
    except Exception:
        info = {}
    try:
        sessions = _storage(profile, store)
    except Exception:
        sessions = "unavailable"
    try:
        model: str = check_model(profile, "default", profile.llm).status
    except Exception:
        model = "unknown"
    return {
        "home": info.get("service", "unknown"),
        "scheduler": info.get("scheduler", "unknown"),
        "last_scan": info.get("last_scan"),
        "pending_notifications": info.get("pending_notifications"),
        "pending_after_failure": info.get("pending_after_failure"),
        "paused_deliveries": info.get("paused_deliveries"),
        "database": info.get("database", "unavailable"),
        "sessions": sessions,
        "model": model,
    }


class Health:
    """One in-flight probe per application, never a per-viewer provider request."""

    def __init__(
        self,
        profile: AgentProfile,
        store: SessionStore | None,
        channel: EncryptedMobile | None,
        sessions: dict[str, WebSession | None],
    ) -> None:
        self.profile, self.store, self.channel = profile, store, channel
        self.sessions = sessions
        self.started = time.monotonic()
        self._probe: asyncio.Task[dict[str, Any]] | None = None
        self._checked = 0.0
        self._paused_until = 0.0
        self.activity: HomeActivity | None = None

    def paused(self) -> bool:
        return time.monotonic() < self._paused_until

    @property
    def active(self) -> int:
        console = self.activity.turns if self.activity else 0
        return console + sum(
            1 for s in self.sessions.values() if s is not None and s.in_operation
        )

    @property
    def deliveries(self) -> int:
        return self.activity.deliveries if self.activity else 0

    def prepare_stop(self) -> bool:
        # No await between the check and closing admission. Fail open after a
        # bounded interval if the controlling terminal disappears.
        if self.active or self.deliveries:
            return False
        self._paused_until = time.monotonic() + 15
        if self.activity:
            self.activity.paused_until = self._paused_until
        return True

    async def report(self) -> dict[str, Any]:
        now = time.monotonic()
        if self._probe is None or (self._probe.done() and now - self._checked > 3):
            self._checked = now
            self._probe = asyncio.create_task(
                asyncio.to_thread(_checks, self.profile, self.store)
            )
        try:
            checks = await asyncio.wait_for(asyncio.shield(self._probe), 2)
        except TimeoutError:
            checks = {
                "home": "unknown",
                "scheduler": "unknown",
                "last_scan": None,
                "pending_notifications": None,
                "pending_after_failure": None,
                "paused_deliveries": None,
                "database": "unknown",
                "sessions": "unknown",
                "model": "unknown",
            }
        relay = self.channel.relay_status if self.channel else None
        healthy = (
            checks["scheduler"] == "healthy"
            and checks["database"] == "readable"
            and checks["sessions"] in ("readable", "disabled")
            and checks["model"] == "ready"
            and relay in (None, "online")
            and not checks.get("pending_after_failure")
            and not checks.get("paused_deliveries")
        )
        return {
            "status": "healthy" if healthy else "degraded",
            "server": "running",
            "uptime_seconds": int(now - self.started),
            "active_turns": self.active,
            "active_deliveries": self.deliveries,
            "relay": relay or "disabled",
            **checks,
        }
