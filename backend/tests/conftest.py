"""
Test fixtures. Everything runs offline: no embedding model download,
no Anthropic, Gemini, Groq, or Edge-TTS calls.
"""

from __future__ import annotations

import asyncio
import hashlib
import re

import numpy as np
import pytest

from app.embeddings import EMBEDDING_DIM
from app.llm import generate
from app.llm.client import LLMError
from app.retrieval.library import library


def fake_embed_one(text: str) -> np.ndarray:
    """Bag-of-words hashed into 384 dims: texts sharing words end up close together."""
    vec = np.zeros(EMBEDDING_DIM, dtype="float32")
    for word in re.findall(r"[a-z0-9]+", text.lower()):
        vec[int(hashlib.md5(word.encode()).hexdigest(), 16) % EMBEDDING_DIM] += 1.0
    return vec if vec.any() else np.ones(EMBEDDING_DIM, dtype="float32")


class FakeLLM:
    """Records every call and answers by the system prompt it was given."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.rerank_reply = "0, 1, 2"
        self.answer = "Here is the answer."
        self.fail = False
        # For streamed answers: raise after this many pieces have been sent.
        self.fail_after: int | None = None
        # Seconds between streamed pieces, to mimic a model writing.
        self.delay = 0.0

    async def __call__(self, *, model, messages, max_tokens, system=None) -> str:
        self.calls.append({"model": model, "messages": messages, "system": system})
        if self.fail:
            raise LLMError("model unavailable")
        if system and "standalone search query" in system:
            return "Search query: " + messages[-1]["content"].split("<question>")[1].split("</question>")[0]
        if system and "rank text passages" in system:
            return self.rerank_reply
        return self.answer

    async def stream(self, *, model, messages, max_tokens, system=None):
        """Streams ``answer`` one word at a time, the way stream_text does."""
        self.calls.append({"model": model, "messages": messages, "system": system})
        if self.fail:
            raise LLMError("model unavailable")
        for i, word in enumerate(re.findall(r"\S+\s*", self.answer)):
            if self.fail_after is not None and i >= self.fail_after:
                raise LLMError("stream broke")
            await asyncio.sleep(self.delay)
            yield word

    def calls_for(self, needle: str) -> list[dict]:
        return [c for c in self.calls if c["system"] and needle in c["system"]]


@pytest.fixture(autouse=True)
def offline(monkeypatch, tmp_path):
    monkeypatch.setattr(
        "app.ingestion.ingest.embed_texts",
        lambda texts: np.stack([fake_embed_one(t) for t in texts]),
    )
    monkeypatch.setattr("app.retrieval.retrieve.embed_query", lambda text: fake_embed_one(text)[None, :])

    llm = FakeLLM()
    for module in ("app.improved_query.query_rewrite", "app.query_ranker.rerank"):
        monkeypatch.setattr(f"{module}.complete", llm)
    monkeypatch.setattr("app.llm.generate.stream_text", llm.stream)

    async def fake_tts(text, voice=None):
        return b"ID3fake-mp3"

    monkeypatch.setattr("app.routes.voice.text_to_speech", fake_tts)
    monkeypatch.setattr("app.streaming.text_to_speech", fake_tts)

    library.reset(root=tmp_path / "documents")
    generate.conversations.clear()
    yield llm
    library.reset()
    generate.conversations.clear()


@pytest.fixture
def llm(offline) -> FakeLLM:
    return offline
