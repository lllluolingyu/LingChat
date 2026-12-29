"""Translate provider and transport failures before a display frame is built."""

from __future__ import annotations

from lingcore.errors import diagnostic


class CliFailure(RuntimeError):
    """Only fixed, adapter-authored guidance belongs in a session."""


def cli_failure(payload: object) -> CliFailure:
    # Extract a category only. Native RPC errors can include entire requests,
    # terminal logs and expanded config even when the status is unremarkable.
    fields = payload if isinstance(payload, dict) else {}
    message = fields.get("message") if fields else payload
    text = message[:512].casefold() if isinstance(message, str) else ""
    if fields.get("code") in (401, 403) or any(
        word in text
        for word in (
            "authentication",
            "not logged in",
            "unauthorized",
            "invalid api key",
        )
    ):
        return CliFailure(
            "Authentication required. Check the CLI login on this computer."
        )
    if fields.get("code") == 429 or "rate limit" in text:
        return CliFailure("The provider rate limit was reached. Try again later.")
    return CliFailure(
        "The CLI request failed. Check its login and model settings locally."
    )


def public_error(exc: BaseException) -> str:
    if isinstance(exc, CliFailure):
        return str(exc)
    if isinstance(exc, FileNotFoundError):
        return "The backend executable or workspace is unavailable. Check the local installation."
    if isinstance(exc, TimeoutError):
        return "The backend timed out. Reconnect and try again."
    return (
        f"Backend unavailable. Check the local setup and reconnect. {diagnostic(exc)}"
    )
