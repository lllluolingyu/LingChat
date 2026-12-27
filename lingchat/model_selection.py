"""Session controls shared by the browser clients and paired mobile viewers."""

from __future__ import annotations

from typing import Any

from lingcore.agent import Agent
from lingcore.errors import ConfigError


def picker(agent: Agent | None) -> dict[str, Any] | None:
    current = getattr(agent, "current_model", None)
    if agent is None or current is None or not agent.supports_model_selection:
        return None
    names = agent.available_models()
    if len(names) < 2 and not current.efforts:
        return None
    return {
        "names": list(names),
        "name": current.name,
        "model": current.model,
        "backend": current.backend,
        "efforts": list(current.efforts),
        "effort": current.effort,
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
        or picker(agent) is None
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
            # Local diagnostics may name private config paths or env variables.
            error = (
                "Could not switch. Check model access and settings on your computer."
                if mobile
                else str(exc)
            )
        except Exception:
            error = "The model selection could not be completed."
    return {"type": "model_state", "picker": picker(agent), "error": error}
