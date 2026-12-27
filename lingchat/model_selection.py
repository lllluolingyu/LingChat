"""Local setup and in-session model controls shared by web and mobile."""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from fastapi import WebSocket, WebSocketDisconnect
from lingcore.agent import Agent
from lingcore.config import AgentProfile
from lingcore.errors import ConfigError

if TYPE_CHECKING:
    from lingcore.model_readiness import ModelReadiness


def start_options(name: str | None = None) -> dict[str, Any]:
    # The minimum supported LingCore (0.8.1) only has in-session switching.
    if not hasattr(Agent, "model_readiness"):
        return {}
    from lingcore.model_readiness import ModelStart

    # Only choose_start can supply a name, after checking explicit consent.
    return {"model_start": ModelStart(name, confirm_history=name is not None)}


def _options(results: Iterable[ModelReadiness]) -> list[dict[str, Any]]:
    # Never forward local diagnostic text, account IDs, keys or addresses.
    return [
        {
            "name": item.name,
            "backend": item.backend,
            "status": item.status,
            **({"model": item.model} if item.model else {}),
        }
        for item in results
    ]


async def choose_start(
    ws: WebSocket, session: str, profile: AgentProfile, error: ConfigError
) -> str | None:
    """Wait for an explicit setup action, without allocating a live Agent."""
    mobile = getattr(ws.state, "mobile", False)
    choices: list[dict[str, Any]] = []
    local: dict[str, str] = {}
    hint = "Check the profile with lingcore doctor and restart the server."
    history = False
    if hasattr(Agent, "model_readiness"):
        from lingcore.model_readiness import ModelUnavailable, model_readiness

        if isinstance(error, ModelUnavailable):
            items = await asyncio.to_thread(model_readiness, profile)
            choices = _options(items)
            for item in items:
                if item.name == error.name:
                    local["unavailable"] = item.name
                    if item.key_env:
                        local["key_env"] = item.key_env
            history = error.history
            hint = str(error)
            for choice in choices:
                if choice["name"] == error.name and choice["status"] == "ready":
                    # A saved alias may have been repointed. The replacement
                    # still has to pass Core's destination check under its lease.
                    choice["status"] = "changed"
    frame: dict[str, Any] = {
        "type": "model_setup",
        "session": session,
        "choices": choices,
        "has_history": history,
    }
    if mobile:
        frame["profile_id"] = getattr(ws.state, "mobile_profile_id", None)
    else:
        frame.update(local, hint=hint)
    allowed = {item["name"] for item in choices if item["status"] == "ready"}
    while not getattr(ws.state, "revoked", False):
        await ws.send_json(frame)
        try:
            msg = await ws.receive_json()
        except ValueError:
            continue
        if getattr(ws.state, "revoked", False):
            break
        if msg == {"type": "retry_setup"}:
            return None
        if (
            isinstance(msg, dict)
            and msg.get("type") == "select_model"
            and not msg.keys() - {"type", "name", "effort", "confirm_history"}
            and msg.get("effort") is None
            and msg.get("confirm_history") is True
            and isinstance(msg.get("name"), str)
            and msg["name"] in allowed
        ):
            return str(msg["name"])
        frame["rejected"] = True
    raise WebSocketDisconnect(4401)


def _selectable(agent: Agent | None) -> bool:
    current = getattr(agent, "current_model", None)
    return bool(
        agent is not None
        and current is not None
        and agent.supports_model_selection
        and (len(agent.available_models()) > 1 or current.efforts)
    )


async def picker(agent: Agent | None) -> dict[str, Any] | None:
    if agent is None or not _selectable(agent):
        return None
    options = {}
    if hasattr(agent, "model_readiness"):
        options["choices"] = _options(await asyncio.to_thread(agent.model_readiness))
    current = agent.current_model
    return {
        "names": list(agent.available_models()),
        "name": current.name,
        "model": current.model,
        "backend": current.backend,
        "efforts": list(current.efforts),
        "effort": current.effort,
        **options,
    }


async def select_model(
    agent: Agent | None, msg: dict[str, Any], *, busy: bool, mobile: bool = False
) -> dict[str, Any]:
    """Return authoritative state even on rejection. Never echo credentials or inputs."""
    error: str | None = None
    name = msg.get("name")
    effort = msg.get("effort")
    if busy:
        error = "Wait for the current turn to finish."
    elif (
        agent is None
        or not _selectable(agent)
        or msg.keys() - {"type", "name", "effort", "confirm_history"}
        or not isinstance(msg.get("confirm_history", False), bool)
        or not isinstance(name, str)
        or (effort is not None and not isinstance(effort, str))
    ):
        error = "Invalid or unavailable model selection."
    else:
        try:
            await agent.switch_model(
                name, effort, confirm_history=msg.get("confirm_history") is True
            )
        except ConfigError as exc:
            error = (
                "Could not switch. Check model access and settings on your computer."
                if mobile
                else str(exc)
            )
        except Exception:
            error = "The model selection could not be completed."
    return {"type": "model_state", "picker": await picker(agent), "error": error}
