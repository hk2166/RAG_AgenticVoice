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
from anthropic.types import Message, TextBlock, ToolUseBlock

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
        self.overview_reply = (
            '{"summary": "A report on two student projects. It covers traffic and water.", '
            '"questions": ["Who built the projects?", "How does the traffic project work?", '
            '"What does the water project measure?"]}'
        )
        self.overview_fail = False
        self.fail = False
        # For streamed answers: raise after this many pieces have been sent.
        self.fail_after: int | None = None
        # Seconds between streamed pieces, to mimic a model writing.
        self.delay = 0.0
        # The answering agent's searches, one list of queries per turn (None = the question).
        self.search_plan: list[list[str | None]] = [[None]]
        # Text written before a turn's searches, by turn.
        self.preamble: dict[int, list[str]] = {}
        self.tool_name = "search_document"
        self.stop_reason = "end_turn"

    async def __call__(self, *, model, messages, max_tokens, system=None) -> str:
        self.calls.append({"model": model, "messages": messages, "system": system, "tools": None})
        if system and "describe a document" in system:
            if self.overview_fail:
                raise LLMError("overview model unavailable")
            return self.overview_reply
        if self.fail:
            raise LLMError("model unavailable")
        if system and "standalone search query" in system:
            return "Search query: " + messages[-1]["content"].split("<question>")[1].split("</question>")[0]
        if system and "rank text passages" in system:
            return self.rerank_reply
        return self.answer

    async def stream_message(self, *, model, messages, max_tokens, system=None, tools=None, tool_choice=None):
        """
        Plays the answering agent, the way stream_message streams a real turn:
        text pieces, then the final Message.

        Each turn after the question runs the next entry of ``search_plan`` (a
        list of queries; ``None`` means the user's question). Once the plan is
        used up, or searching is switched off, it writes ``answer``.
        """
        self.calls.append(
            {"model": model, "messages": list(messages), "system": system, "tools": tools, "tool_choice": tool_choice}
        )
        if self.fail:
            raise LLMError("model unavailable")

        turn = sum(1 for m in messages if m["role"] == "assistant" and not isinstance(m["content"], str))
        searching_allowed = (tool_choice or {}).get("type") != "none"
        if searching_allowed and turn < len(self.search_plan):
            question = messages[-1]["content"] if turn == 0 else None
            for text in self.preamble.get(turn, []):
                yield text
            yield Message.model_construct(
                stop_reason="tool_use",
                content=[TextBlock(type="text", text=t) for t in self.preamble.get(turn, [])]
                + [
                    ToolUseBlock(type="tool_use", id=f"toolu_{turn}_{i}", name=self.tool_name,
                                 input={"query": q or question} if q != "BAD" else {"q": 1})
                    for i, q in enumerate(self.search_plan[turn])
                ],
            )
            return

        for i, word in enumerate(re.findall(r"\S+\s*", self.answer)):
            if self.fail_after is not None and i >= self.fail_after:
                raise LLMError("stream broke")
            await asyncio.sleep(self.delay)
            yield word
        yield Message.model_construct(stop_reason=self.stop_reason, content=[TextBlock(type="text", text=self.answer)])

    def calls_for(self, needle: str) -> list[dict]:
        return [c for c in self.calls if c["system"] and needle in c["system"]]

    def questions(self) -> list[dict]:
        """The answering agent's first turn for each question (before any search)."""
        return [c for c in self.calls if c["tools"] and isinstance(c["messages"][-1]["content"], str)]

    def tool_results(self) -> list[dict]:
        """Every search result the answering agent was given, in order."""
        last = [c for c in self.calls if c["tools"]][-1]["messages"]
        return [
            block for m in last if m["role"] == "user" and isinstance(m["content"], list) for block in m["content"]
        ]


@pytest.fixture(autouse=True)
def offline(monkeypatch, tmp_path):
    monkeypatch.setattr(
        "app.ingestion.ingest.embed_texts",
        lambda texts: np.stack([fake_embed_one(t) for t in texts]),
    )
    monkeypatch.setattr("app.retrieval.retrieve.embed_query", lambda text: fake_embed_one(text)[None, :])

    llm = FakeLLM()
    for module in ("app.improved_query.query_rewrite", "app.query_ranker.rerank", "app.llm.overview"):
        monkeypatch.setattr(f"{module}.complete", llm)
    monkeypatch.setattr("app.llm.generate.stream_message", llm.stream_message)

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
