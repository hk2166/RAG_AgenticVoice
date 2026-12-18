import asyncio

import pytest

from app.improved_query.query_rewrite import rewrite_query
from app.llm.memory import ConversationStore, Turn
from app.query_ranker.rerank import parse_ranking, rerank
from app.retrieval.store import Hit


def run(coro):
    return asyncio.run(coro)


HITS = [Hit(chunk=f"chunk {i}", score=1.0 - i / 10) for i in range(6)]


# ── Conversation memory ─────────────────────────────────────


def test_sessions_are_isolated():
    mem = ConversationStore(max_turns=3, max_sessions=10)
    mem.add("alice", "q1", "a1")
    assert mem.get("alice") == [Turn("q1", "a1")]
    assert mem.get("bob") == []


def test_history_keeps_only_recent_turns():
    mem = ConversationStore(max_turns=2, max_sessions=10)
    for i in range(5):
        mem.add("s", f"q{i}", f"a{i}")
    assert [t.question for t in mem.get("s")] == ["q3", "q4"]


def test_least_recently_used_session_is_evicted():
    mem = ConversationStore(max_turns=2, max_sessions=2)
    mem.add("a", "q", "a")
    mem.add("b", "q", "a")
    mem.get("a")  # touch a, so b is now the oldest
    mem.add("c", "q", "a")
    assert mem.get("b") == []
    assert mem.get("a") and mem.get("c")


# ── Rerank ──────────────────────────────────────────────────


def test_parse_ranking_handles_messy_output():
    assert parse_ranking("Ranking: 3, 1, 3, 9, 0", n_candidates=4) == [3, 1, 0]
    assert parse_ranking("none of them", n_candidates=4) == []


def test_rerank_keeps_top_n_in_model_order(llm):
    llm.rerank_reply = "4, 2, 0, 1"
    result = run(rerank("q", HITS, top_n=2))
    assert [h.chunk for h in result] == ["chunk 4", "chunk 2"]


def test_rerank_falls_back_to_vector_order_on_error(llm):
    llm.fail = True
    assert run(rerank("q", HITS, top_n=3)) == HITS[:3]


def test_rerank_never_returns_nothing(llm):
    llm.rerank_reply = "nothing relevant"
    assert run(rerank("q", HITS, top_n=5)) == HITS[:2]


# ── Query rewrite ───────────────────────────────────────────


def test_rewrite_sees_history_and_strips_label(llm):
    history = [Turn("list the projects", "There are two: traffic and water.")]
    assert run(rewrite_query("the second one", history)) == "the second one"
    prompt = llm.calls[-1]["messages"][0]["content"]
    assert "traffic and water" in prompt


def test_rewrite_falls_back_to_question_on_error(llm):
    llm.fail = True
    assert run(rewrite_query("what is it", [])) == "what is it"


# ── Retrieval ───────────────────────────────────────────────


def test_retrieve_still_rewrites_then_searches(llm):
    from app.ingestion.ingest import ingest_text
    from app.retrieval.library import library
    from app.retrieval.retrieve import retrieve

    library.add("pipeline-owner", ingest_text("The traffic project uses cameras at busy junctions. " * 3, "Doc"))
    hits = run(retrieve("traffic cameras", [], "pipeline-owner"))
    assert hits and "cameras" in hits[0].chunk
    assert llm.calls_for("standalone search query")  # the rewrite ran first


def test_retrieve_without_a_document_fails_fast(llm):
    from app.retrieval.retrieve import retrieve
    from app.retrieval.store import NoDocumentLoaded

    with pytest.raises(NoDocumentLoaded):
        run(retrieve("anything", [], "pipeline-owner"))
    assert llm.calls == []
