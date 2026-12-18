"""
One shared async Anthropic client for the whole app.

Previously every module built its own synchronous client and ran it in a
thread pool. A single ``AsyncAnthropic`` instance reuses one connection pool
and keeps the event loop free without thread hops.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from functools import lru_cache
from typing import Any

import anthropic

from app.config import settings

logger = logging.getLogger(__name__)


class LLMError(RuntimeError):
    """Raised when Claude returns no usable text."""


@lru_cache(maxsize=1)
def get_client() -> anthropic.AsyncAnthropic:
    # api_key=None lets the SDK fall back to its own credential resolution.
    return anthropic.AsyncAnthropic(api_key=settings.anthropic_api_key, timeout=60.0)


async def complete(
    *,
    model: str,
    messages: list[dict[str, Any]],
    max_tokens: int,
    system: str | None = None,
) -> str:
    """Send one Messages request and return the concatenated text blocks."""
    kwargs: dict[str, Any] = {"model": model, "max_tokens": max_tokens, "messages": messages}
    if system:
        kwargs["system"] = system

    response = await get_client().messages.create(**kwargs)

    if response.stop_reason == "refusal":
        raise LLMError("The model declined to answer this request.")
    if response.stop_reason == "max_tokens":
        logger.warning("Response from %s hit max_tokens=%d and was truncated", model, max_tokens)

    text = "".join(block.text for block in response.content if block.type == "text").strip()
    if not text:
        raise LLMError("The model returned an empty response.")
    return text


async def stream_text(
    *,
    model: str,
    messages: list[dict[str, Any]],
    max_tokens: int,
    system: str | None = None,
) -> AsyncIterator[str]:
    """Send one Messages request and yield its text as the model writes it."""
    kwargs: dict[str, Any] = {"model": model, "max_tokens": max_tokens, "messages": messages}
    if system:
        kwargs["system"] = system

    wrote_text = False
    async with get_client().messages.stream(**kwargs) as stream:
        async for text in stream.text_stream:
            if text:
                wrote_text = True
                yield text
        response = await stream.get_final_message()

    if response.stop_reason == "refusal":
        raise LLMError("The model declined to answer this request.")
    if response.stop_reason == "max_tokens":
        logger.warning("Response from %s hit max_tokens=%d and was truncated", model, max_tokens)
    if not wrote_text:
        raise LLMError("The model returned an empty response.")
