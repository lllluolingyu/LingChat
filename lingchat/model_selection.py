"""Local setup and in-session model controls shared by web and mobile."""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from lingcore.agent import Agent
from lingcore.config import AgentProfile
from lingcore.errors import ConfigError
from lingcore.model_readiness import (
    ModelReadiness,
    ModelStart,
    ModelUnavailable,
    display_model,
)


def _options(results: Iterable[ModelReadiness]) -> list[dict[str, Any]]:
    # Never forward local diagnostic text, account IDs, keys or addresses.
    return [
        {
            "name": item.name,
            "backend": item.backend,
            "status": item.status,
            **({"provider": item.provider} if item.provider else {}),
            **({"model": item.model} if item.model else {}),
        }
        for item in results
    ]


async def choose_start(
    ws: WebSocket, session: str, profile: AgentProfile, error: ConfigError
) -> ModelStart | None:
    """Wait for an explicit setup action, without allocating a live Agent."""
    mobile = getattr(ws.state, "mobile", False)
    choices: list[dict[str, Any]] = []
    local: dict[str, str] = {}
    hint = "Check the profile with lingcore doctor and restart the server."
    history = False
    consent = False
    allowed: dict[str, ModelReadiness] = {}
    if isinstance(error, ModelUnavailable):
        items = await asyncio.to_thread(error.choices, profile)
        consent = error.requires_consent
        choices = _options(items)
        for item in items:
            if item.ready and (consent or item.name != error.name):
                allowed[item.name] = item
            if not consent and item.name == error.name:
                local["unavailable"] = item.name
                if item.key_env:
                    local["key_env"] = item.key_env
        history = error.history
        hint = str(error)
        for choice in choices:
            if (
                not consent
                and choice["name"] == error.name
                and choice["status"] == "ready"
            ):
                # A saved alias may have been repointed. The replacement
                # still has to pass Core's destination check under its lease.
                choice["status"] = "changed"
    frame: dict[str, Any] = {
        "type": "model_setup",
        "session": session,
        "choices": choices,
        "has_history": history,
        "requires_consent": consent,
    }
    if isinstance(error, ModelUnavailable) and error.destination_reason:
        frame["destination_reason"] = error.destination_reason
    if mobile:
        frame["profile_id"] = getattr(ws.state, "mobile_profile_id", None)
    else:
        frame.update(local, hint=hint)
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
            return allowed[msg["name"]].confirmed_start()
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
    choices = _options(await asyncio.to_thread(agent.model_readiness))
    current = agent.current_model
    return {
        "names": list(agent.available_models()),
        "name": current.name,
        "model": display_model(current.model) or current.name,
        "backend": current.backend,
        "efforts": list(current.efforts),
        "effort": current.effort,
        "choices": choices,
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
