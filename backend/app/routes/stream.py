from __future__ import annotations

import json
import logging
from collections.abc import AsyncIterator
from typing import Any

import anthropic
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse

from app.llm.client import LLMError
from app.retrieval.store import NoDocumentLoaded
from app.routes.deps import client_id, session_id
from app.routes.voice import ChatRequest
from app.streaming import answer_events
from app.tts.voices import is_known_voice

logger = logging.getLogger(__name__)

router = APIRouter()


def _error_message(exc: Exception) -> str:
    """The same messages the JSON error handlers in main.py give, for errors mid-stream."""
    if isinstance(exc, (LLMError, NoDocumentLoaded)):
        return str(exc)
    if isinstance(exc, anthropic.RateLimitError):
        return "The language model is rate limited. Please try again shortly."
    if isinstance(exc, anthropic.APIError):
        return "The language model is unavailable right now. Please try again."
    return "Something went wrong on the server. Check the server logs for details."


async def _ndjson(first: dict[str, Any], rest: AsyncIterator[dict[str, Any]]) -> AsyncIterator[str]:
    yield json.dumps(first) + "\n"
    try:
        async for event in rest:
            yield json.dumps(event) + "\n"
    except Exception as exc:
        # The status line has already gone out, so the error travels as the last event.
        logger.warning("Answer stream failed", exc_info=exc)
        yield json.dumps({"type": "error", "error": _error_message(exc)}) + "\n"


@router.post("/chat/stream")
async def chat_stream(
    req: ChatRequest,
    sid: str = Depends(session_id),
    owner: str = Depends(client_id),
):
    """
    Text question in, newline-delimited JSON events out: the answer as it is
    written, then its sources, with one MP3 clip per sentence when ``tts`` is
    true. See ``app.streaming`` for the events.
    """
    message = req.message.strip()
    if not message:
        raise HTTPException(status_code=400, detail="Message is empty.")

    # Checked before the answer is written, so a bad voice doesn't waste a model call.
    if req.voice is not None and not is_known_voice(req.voice):
        raise HTTPException(status_code=422, detail=f"Unknown voice {req.voice!r}. Pick one from /api/voices.")
    events = answer_events(message, sid, owner, doc_ids=req.documents, speak=req.tts, voice=req.voice)
    # Wait for the first event before answering, so that errors before any text
    # (no document, a bad API key) still get a proper status code and JSON body.
    first = await anext(events)
    return StreamingResponse(
        _ndjson(first, events),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
