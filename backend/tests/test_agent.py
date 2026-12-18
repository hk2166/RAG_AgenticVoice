"""The answering agent: Claude searches the document as often as it needs, then answers."""

import asyncio
import dataclasses
import json

import pytest
from anthropic.types import Message, TextBlock
from fastapi.testclient import TestClient

from app.config import settings
from app.ingestion.ingest import ingest_text
from app.llm import generate
from app.llm.client import LLMError
from app.llm.generate import SEARCH_TOOL, TextDelta, generate_answer, stream_answer
from app.main import app

DOC = (
    "The traffic project uses cameras to time signals at busy junctions.\n\n"
    "The water project monitors reservoir levels with cheap sensors.\n\n"
    "Both projects were built by a team of four students in 2024."
)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(autouse=True)
def loaded():
    ingest_text(DOC, "Projects")


@pytest.fixture
def max_searches(monkeypatch):
    def set_to(n: int):
        monkeypatch.setattr(generate, "settings", dataclasses.replace(settings, max_searches=n))

    return set_to


def searches(llm) -> list[str]:
    """The queries the agent searched for, in order."""
    calls = [c for c in llm.calls if c["tools"]]
    return [
        block.input["query"]
        for m in calls[-1]["messages"]
        if m["role"] == "assistant" and not isinstance(m["content"], str)
        for block in m["content"]
        if block.type == "tool_use" and "query" in block.input
    ]


def test_claude_gets_the_search_tool(llm):
    run(generate_answer("how does the traffic project work", "s1"))
    first = llm.questions()[0]
    assert first["tools"] == [SEARCH_TOOL]
    assert SEARCH_TOOL["eager_input_streaming"] is True
    assert first["tool_choice"] is None
    assert f"at most {settings.max_searches} searches" in first["system"]


def test_searches_as_often_as_claude_asks(llm):
    llm.search_plan = [["traffic cameras"], ["water sensors", "who built them"]]
    answer = run(generate_answer("tell me about both projects and who built them", "s1"))

    assert searches(llm) == ["traffic cameras", "water sensors", "who built them"]
    assert len(llm.tool_results()) == 3
    assert answer.text == "Here is the answer."


def test_sources_are_every_passage_read_numbered_once(llm):
    # The same query twice returns the same passages; they keep their first numbers.
    llm.search_plan = [["traffic cameras"], ["traffic cameras", "water sensors"]]
    answer = run(generate_answer("q", "s1"))

    first, again, water = llm.tool_results()
    assert first["content"] == again["content"]
    chunks = [hit.chunk for hit in answer.sources]
    assert len(chunks) == len(set(chunks))
    for i, chunk in enumerate(chunks, start=1):
        assert any(f'<passage id="{i}">\n{chunk}\n</passage>' in r["content"] for r in (first, water))


def test_search_budget_then_answer(llm, max_searches):
    max_searches(2)
    llm.search_plan = [["a"], ["b"], ["c"], ["d"]]
    answer = run(generate_answer("q", "s1"))

    assert searches(llm) == ["a", "b"]
    agent_calls = [c for c in llm.calls if c["tools"]]
    assert [c["tool_choice"] for c in agent_calls] == [None, None, {"type": "none"}]
    assert answer.text == "Here is the answer."


def test_parallel_calls_past_the_budget_are_refused(llm, max_searches):
    max_searches(2)
    llm.search_plan = [["a", "b", "c"]]
    run(generate_answer("q", "s1"))

    results = llm.tool_results()
    assert [r.get("is_error", False) for r in results] == [False, False, True]
    assert "Search limit reached" in results[2]["content"]
    assert [c["tool_choice"] for c in llm.calls if c["tools"]][-1] == {"type": "none"}


def test_malformed_search_gets_an_error_result(llm, monkeypatch):
    searched = []

    async def spy(query):
        searched.append(query)
        return []

    monkeypatch.setattr(generate, "search_document", spy)
    llm.search_plan = [["BAD", "fine"]]
    run(generate_answer("q", "s1"))

    bad, fine = llm.tool_results()
    assert bad["is_error"] is True
    assert "INVALID_JSON" in bad["content"]
    assert fine["content"] == "No passages matched this query."
    assert searched == ["fine"]


def test_unknown_tool_gets_an_error_result(llm):
    llm.tool_name = "delete_everything"
    run(generate_answer("q", "s1"))
    [result] = llm.tool_results()
    assert result["is_error"] is True
    assert "Unknown tool" in result["content"]


def test_small_talk_needs_no_search(llm):
    llm.search_plan = []
    answer = run(generate_answer("thanks!", "s1"))
    assert answer.sources == []
    assert len([c for c in llm.calls if c["tools"]]) == 1


def test_text_from_every_turn_streams_in_order(llm):
    llm.preamble = {0: ["Let me check."]}

    async def collect():
        return [e async for e in stream_answer("q", "s1")]

    events = run(collect())
    text = "".join(e.text for e in events if isinstance(e, TextDelta))
    assert text == "Let me check. Here is the answer."
    assert events[-1].text == text


def test_unparseable_tool_json_is_sent_again(llm, monkeypatch):
    real = llm.stream_message
    attempts = []

    async def flaky(**request):
        attempts.append(1)
        if len(attempts) == 1:
            raise ValueError("Unable to parse tool parameter JSON")
            yield  # pragma: no cover
        async for item in real(**request):
            yield item

    monkeypatch.setattr(generate, "stream_message", flaky)
    answer = run(generate_answer("q", "s1"))
    assert answer.text == "Here is the answer."
    assert len(attempts) == 3  # the failed turn, its retry, the answer


def test_refusal_is_an_error(llm, monkeypatch):
    async def refuse(**request):
        yield Message.model_construct(stop_reason="refusal", content=[])

    monkeypatch.setattr(generate, "stream_message", refuse)
    with pytest.raises(LLMError, match="declined"):
        run(generate_answer("q", "s1"))


def test_a_truncated_turn_runs_no_search(llm, monkeypatch):
    async def truncated(**request):
        yield "Partial answer"
        yield Message.model_construct(
            stop_reason="max_tokens",
            content=[TextBlock(type="text", text="Partial answer")],
        )

    monkeypatch.setattr(generate, "stream_message", truncated)
    answer = run(generate_answer("q", "s1"))
    assert answer.text == "Partial answer"
    assert answer.sources == []


def test_stream_sends_every_passage_read_as_sources(llm):
    llm.search_plan = [["traffic cameras", "water sensors"]]
    res = TestClient(app).post("/chat/stream", json={"message": "both projects?"})

    events = [json.loads(line) for line in res.text.splitlines()]
    [sources] = [e["sources"] for e in events if e["type"] == "sources"]
    assert [s["id"] for s in sources] == list(range(1, len(sources) + 1))
    assert any("cameras" in s["text"] for s in sources)
    assert any("reservoir" in s["text"] for s in sources)
