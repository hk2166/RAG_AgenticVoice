import asyncio

import pytest
from fastapi.testclient import TestClient

from app.llm import overview
from app.llm.overview import describe_document, parse_overview
from app.main import app

DOC = (
    "The traffic project uses cameras to time signals at busy junctions.\n\n"
    "The water project monitors reservoir levels with cheap sensors.\n\n"
    "Both projects were built by a team of four students in 2024."
)


@pytest.fixture
def client():
    return TestClient(app)


def test_ingest_text_returns_summary_and_suggestions(client, llm):
    res = client.post("/ingest/text", json={"text": DOC, "title": "Projects"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["summary"] == "A report on two student projects. It covers traffic and water."
    assert body["suggestions"] == [
        "Who built the projects?",
        "How does the traffic project work?",
        "What does the water project measure?",
    ]

    call = llm.calls_for("describe a document")[-1]
    assert "cameras" in call["messages"][0]["content"]


def test_document_status_keeps_the_overview(client):
    client.post("/ingest/text", json={"text": DOC, "title": "Projects"})
    status = client.get("/api/document").json()
    assert status["loaded"] is True
    assert status["summary"].startswith("A report")
    assert len(status["suggestions"]) == 3


def test_overview_failure_still_indexes(client, llm, caplog):
    llm.overview_fail = True
    res = client.post("/ingest/text", json={"text": DOC, "title": "Projects"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["status"] == "success"
    assert body["chunks"] >= 1
    assert body["summary"] == ""
    assert body["suggestions"] == []
    assert client.get("/api/document").json()["loaded"] is True
    assert "Could not summarize" in caplog.text


def test_unparseable_overview_still_indexes(client, llm):
    llm.overview_reply = "Sure! This document is about projects."
    body = client.post("/ingest/text", json={"text": DOC}).json()
    assert body["status"] == "success"
    assert (body["summary"], body["suggestions"]) == ("", [])


def test_slow_overview_times_out(monkeypatch):
    async def never(**kwargs):
        await asyncio.sleep(10)

    monkeypatch.setattr(overview, "complete", never)
    monkeypatch.setattr(overview, "TIMEOUT_SECONDS", 0.01)
    assert asyncio.run(describe_document(DOC)) == {"summary": "", "suggestions": []}


def test_parse_overview_tolerates_fences_and_trims_questions():
    reply = (
        "```json\n"
        '{"summary": "Two  sentences\\n here. Yes.", '
        '"questions": ["A?", "A?", "B?", " ", 3, "C?", "D?", "E?"]}\n'
        "```"
    )
    assert parse_overview(reply) == {"summary": "Two sentences here. Yes.", "suggestions": ["A?", "B?", "C?", "D?"]}


@pytest.mark.parametrize("reply", ["no json here", "[1, 2]", '{"summary": 5, "questions": "x"}'])
def test_parse_overview_rejects_unusable_replies(reply):
    with pytest.raises(ValueError):
        parse_overview(reply)


def test_long_documents_are_cut_before_the_model_call(llm):
    asyncio.run(describe_document("word " * 10_000))
    sent = llm.calls_for("describe a document")[-1]["messages"][0]["content"]
    assert len(sent) < overview.MAX_CHARS + 100
