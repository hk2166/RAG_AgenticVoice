"""
One streamed answer as a sequence of JSON-ready events.

    {"type": "delta",   "text": "..."}                         as the model writes
    {"type": "audio",   "index": 0, "text": "...", "audio_base64": "..."}
    {"type": "sources", "sources": [{"id", "text", "score"}, ...]}
    {"type": "done",    "answer": "..."}

Deltas come first, then sources (as soon as the text is complete), then done.
Audio events, when speech was asked for, come one per sentence, in order,
interleaved with the rest: each sentence starts synthesizing the moment it is
complete, so the first clip can play while the model is still writing.
"""

from __future__ import annotations

import asyncio
import base64
import logging
from collections.abc import AsyncIterator
from typing import Any

from app.llm.generate import Answer, TextDelta, sources_payload, stream_answer
from app.tts.synthesize import SentenceSplitter, text_to_speech

logger = logging.getLogger(__name__)

# Edge-TTS opens a websocket per clip; a few at once is plenty for a short answer.
_MAX_PARALLEL_CLIPS = 3

_FINISHED = object()


async def answer_events(
    question: str,
    session_id: str,
    owner: str,
    *,
    doc_ids: list[str] | None = None,
    speak: bool,
    voice: str | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """
    Yield the events for one answer. An error before the first event is raised
    as is, so the caller can still turn it into an HTTP error response.
    """
    events: asyncio.Queue[Any] = asyncio.Queue()
    clips: asyncio.Queue[asyncio.Task | None] = asyncio.Queue()
    limit = asyncio.Semaphore(_MAX_PARALLEL_CLIPS)

    async def synthesize(sentence: str) -> tuple[str, bytes]:
        async with limit:
            return sentence, await text_to_speech(sentence, voice)

    def start_clips(sentences: list[str]) -> None:
        for sentence in sentences:
            clips.put_nowait(asyncio.create_task(synthesize(sentence)))

    async def write() -> str:
        splitter = SentenceSplitter()
        try:
            async for event in stream_answer(question, session_id, owner, doc_ids):
                if isinstance(event, TextDelta):
                    await events.put({"type": "delta", "text": event.text})
                    if speak:
                        start_clips(splitter.feed(event.text))
                elif isinstance(event, Answer):
                    if speak:
                        start_clips(splitter.flush())
                    await events.put({"type": "sources", "sources": sources_payload(event.sources)})
                    return event.text
            raise AssertionError("stream_answer ended without an Answer")
        finally:
            clips.put_nowait(None)

    async def say() -> None:
        index = 0
        while (clip := await clips.get()) is not None:
            try:
                sentence, audio = await clip
            except Exception:
                # One missing sentence is better than a failed answer: the text is on screen.
                logger.warning("Speech synthesis failed for one sentence; skipping it", exc_info=True)
                continue
            await events.put(
                {
                    "type": "audio",
                    "index": index,
                    "text": sentence,
                    "audio_base64": base64.b64encode(audio).decode("ascii"),
                }
            )
            index += 1

    async def run() -> None:
        speaker = asyncio.create_task(say())
        try:
            answer = await write()
            await speaker
            await events.put({"type": "done", "answer": answer})
        except BaseException as exc:
            speaker.cancel()
            await events.put(exc)
            if not isinstance(exc, Exception):
                raise
        finally:
            await events.put(_FINISHED)

    runner = asyncio.create_task(run())
    try:
        while (item := await events.get()) is not _FINISHED:
            if isinstance(item, BaseException):
                raise item
            yield item
    finally:
        # The client went away or something failed: stop the model and any synthesis still running.
        runner.cancel()
        while not clips.empty():
            clip = clips.get_nowait()
            if clip is not None:
                clip.cancel()
