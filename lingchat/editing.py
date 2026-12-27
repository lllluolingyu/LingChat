"""Shared edit handling for the two LingCore browser backends."""

from __future__ import annotations

import logging
from collections.abc import Callable

from lingcore.agent import Agent
from lingcore.errors import ConfigError
from lingcore.message import Message


class EditRejected(ValueError):
    """A safe, displayable failure before the history change committed."""


async def rebuild_for_edit(
    previous: Agent, seq: int, text: str, build: Callable[[], Agent]
) -> tuple[Agent, Message]:
    if not hasattr(previous, "rebuild_for_edit"):
        raise EditRejected("Update LingCore to edit saved messages safely.")

    def prepare(original: Message) -> Agent:
        if not text.strip() and not original.attachments:
            raise EditRejected("an edited message cannot be empty")
        return build()

    try:
        return await previous.rebuild_for_edit(seq, prepare)
    except EditRejected:
        raise
    except ConfigError:
        # Model and plugin errors can contain local paths and private settings.
        raise EditRejected(
            "The chat is unchanged. Check the profile and model settings, "
            "then try the edit again."
        ) from None
    except Exception:
        raise EditRejected(
            "Could not edit this message. The chat is unchanged."
        ) from None


async def close_replaced_agent(previous: Agent) -> None:
    try:
        await previous.aclose()
    except Exception:
        # Ownership has already moved. A shutdown error cannot reject the edit.
        logging.getLogger(__name__).warning("Could not close the replaced agent")
