"""The answering agent: Claude searches the documents as often as it needs, then answers."""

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
from app.retrieval.library import library

OWNER = "agent-test-owner"

DOC = (
    "The traffic project uses cameras to time signals at busy junctions.\n\n"
    "The water project monitors reservoir levels with cheap sensors.\n\n"
    "Both projects were built by a team of four students in 2024."
)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(autouse=True)
def loaded():
    library.add(OWNER, ingest_text(DOC, "Projects"))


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
    run(generate_answer("how does the traffic project work", "s1", OWNER))
    first = llm.questions()[0]
    assert first["tools"] == [SEARCH_TOOL]
    assert SEARCH_TOOL["eager_input_streaming"] is True
    assert first["tool_choice"] is None
    assert f"at most {settings.max_searches} searches" in first["system"]


def test_searches_as_often_as_claude_asks(llm):
    llm.search_plan = [["traffic cameras"], ["water sensors", "who built them"]]
    answer = run(generate_answer("tell me about both projects and who built them", "s1", OWNER))

    assert searches(llm) == ["traffic cameras", "water sensors", "who built them"]
    assert len(llm.tool_results()) == 3
    assert answer.text == "Here is the answer."


def test_sources_are_every_passage_read_numbered_once(llm):
    # The same query twice returns the same passages; they keep their first numbers.
    llm.search_plan = [["traffic cameras"], ["traffic cameras", "water sensors"]]
    answer = run(generate_answer("q", "s1", OWNER))

    first, again, water = llm.tool_results()
    assert first["content"] == again["content"]
    chunks = [hit.chunk for hit in answer.sources]
    assert len(chunks) == len(set(chunks))
    for i, chunk in enumerate(chunks, start=1):
        assert any(f'<passage id="{i}" document="Projects">\n{chunk}\n</passage>' in r["content"] for r in (first, water))


def test_search_budget_then_answer(llm, max_searches):
    max_searches(2)
    llm.search_plan = [["a"], ["b"], ["c"], ["d"]]
    answer = run(generate_answer("q", "s1", OWNER))

    assert searches(llm) == ["a", "b"]
    agent_calls = [c for c in llm.calls if c["tools"]]
    assert [c["tool_choice"] for c in agent_calls] == [None, None, {"type": "none"}]
    assert answer.text == "Here is the answer."


def test_parallel_calls_past_the_budget_are_refused(llm, max_searches):
    max_searches(2)
    llm.search_plan = [["a", "b", "c"]]
    run(generate_answer("q", "s1", OWNER))

    results = llm.tool_results()
    assert [r.get("is_error", False) for r in results] == [False, False, True]
    assert "Search limit reached" in results[2]["content"]
    assert [c["tool_choice"] for c in llm.calls if c["tools"]][-1] == {"type": "none"}


def test_malformed_search_gets_an_error_result(llm, monkeypatch):
    searched = []

    async def spy(query, owner, doc_ids=None):
        assert owner == OWNER
        searched.append(query)
        return []

    monkeypatch.setattr(generate, "search_document", spy)
    llm.search_plan = [["BAD", "fine"]]
    run(generate_answer("q", "s1", OWNER))

    bad, fine = llm.tool_results()
    assert bad["is_error"] is True
    assert "INVALID_JSON" in bad["content"]
    assert fine["content"] == "No passages matched this query."
    assert searched == ["fine"]


def test_unknown_tool_gets_an_error_result(llm):
    llm.tool_name = "delete_everything"
    run(generate_answer("q", "s1", OWNER))
    [result] = llm.tool_results()
    assert result["is_error"] is True
    assert "Unknown tool" in result["content"]


def test_small_talk_needs_no_search(llm):
    llm.search_plan = []
    answer = run(generate_answer("thanks!", "s1", OWNER))
    assert answer.sources == []
    assert len([c for c in llm.calls if c["tools"]]) == 1


def collect(question="q"):
    async def go():
        return [e async for e in stream_answer(question, "s1", OWNER)]

    return run(go())


def test_a_note_before_a_search_is_not_part_of_the_answer(llm):
    # Read aloud, "I'll look that up." before every answer is just noise.
    llm.preamble = {0: ["I'll look ", "that up."]}

    events = collect()
    text = "".join(e.text for e in events if isinstance(e, TextDelta))
    assert text == "Here is the answer."
    assert events[-1].text == text
    # It isn't remembered as part of the answer either.
    run(generate_answer("follow up", "s1", OWNER))
    assert llm.questions()[-1]["messages"][1] == {"role": "assistant", "content": "Here is the answer."}


def test_a_longer_note_before_a_search_is_kept(llm):
    # Once a second sentence has started streaming it can't be taken back.
    llm.preamble = {0: ["Good question. ", "Let me check."]}
    text = "".join(e.text for e in collect() if isinstance(e, TextDelta))
    assert text == "Good question. Let me check. Here is the answer."


def test_an_answer_streams_once_its_second_sentence_starts(llm, monkeypatch):
    llm.search_plan = []
    llm.answer = "First sentence. Second one. Third one."
    seen: list[str] = []
    real = llm.stream_message

    async def watched(**request):
        async for item in real(**request):
            seen.append("final" if not isinstance(item, str) else "text")
            yield item

    monkeypatch.setattr(generate, "stream_message", watched)

    async def go():
        events = []
        async for event in stream_answer("q", "s1", OWNER):
            events.append((event, len(seen)))
        return events

    events = run(go())
    deltas = [(e.text, at) for e, at in events if isinstance(e, TextDelta)]
    assert "".join(t for t, _ in deltas) == "First sentence. Second one. Third one."
    # The first piece went out while the model was still writing, not after the turn ended.
    assert deltas[0][1] < seen.index("final") + 1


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
    answer = run(generate_answer("q", "s1", OWNER))
    assert answer.text == "Here is the answer."
    assert len(attempts) == 3  # the failed turn, its retry, the answer


def test_refusal_is_an_error(llm, monkeypatch):
    async def refuse(**request):
        yield Message.model_construct(stop_reason="refusal", content=[])

    monkeypatch.setattr(generate, "stream_message", refuse)
    with pytest.raises(LLMError, match="declined"):
        run(generate_answer("q", "s1", OWNER))


def test_a_truncated_turn_runs_no_search(llm, monkeypatch):
    async def truncated(**request):
        yield "Partial answer"
        yield Message.model_construct(
            stop_reason="max_tokens",
            content=[TextBlock(type="text", text="Partial answer")],
        )

    monkeypatch.setattr(generate, "stream_message", truncated)
    answer = run(generate_answer("q", "s1", OWNER))
    assert answer.text == "Partial answer"
    assert answer.sources == []


def test_stream_sends_every_passage_read_as_sources(llm):
    llm.search_plan = [["traffic cameras", "water sensors"]]
    res = TestClient(app).post("/chat/stream", json={"message": "both projects?"}, headers={"X-Client-Id": OWNER})

    events = [json.loads(line) for line in res.text.splitlines()]
    [sources] = [e["sources"] for e in events if e["type"] == "sources"]
    assert [s["id"] for s in sources] == list(range(1, len(sources) + 1))
    assert any("cameras" in s["text"] for s in sources)
    assert any("reservoir" in s["text"] for s in sources)


def test_searches_only_the_chosen_documents(llm):
    garden = library.add(OWNER, ingest_text("Tomatoes need six hours of direct sunlight every day.", "Garden"))
    llm.search_plan = [["tomatoes sunlight"]]
    answer = run(generate_answer("q", "s1", OWNER, [garden["id"]]))
    assert {hit.document for hit in answer.sources} == {"Garden"}
    assert all('document="Garden"' in r["content"] for r in llm.tool_results())


def test_no_chosen_document_fails_before_any_model_call(llm):
    from app.retrieval.store import NoDocumentLoaded

    with pytest.raises(NoDocumentLoaded):
        run(generate_answer("q", "s1", OWNER, ["0123456789ab"]))
    assert llm.calls == []
