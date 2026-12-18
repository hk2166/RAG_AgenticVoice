import asyncio
import base64
import json

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.tts.synthesize import SentenceSplitter

from .test_api import ALICE, DOC

ANSWER = (
    "The traffic project uses cameras at busy junctions. "
    "It times the signals from what they see. "
    "Four students built it in 2024."
)


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def loaded(client):
    assert client.post("/ingest/text", json={"text": DOC, "title": "Projects"}).status_code == 200


def stream(client, **body) -> list[dict]:
    res = client.post("/chat/stream", json={"message": "how does it work", **body}, headers=ALICE)
    assert res.status_code == 200, res.text
    assert res.headers["content-type"].startswith("application/x-ndjson")
    return [json.loads(line) for line in res.text.splitlines() if line]


# ── Sentence splitting ──────────────────────────────────────


def test_splitter_emits_sentences_as_they_complete():
    splitter = SentenceSplitter(min_chars=10)
    assert splitter.feed("The first sentence is") == []
    assert splitter.feed(" here. And the sec") == ["The first sentence is here."]
    assert splitter.feed("ond one! Third") == ["And the second one!"]
    assert splitter.flush() == ["Third"]
    assert splitter.flush() == []


def test_splitter_keeps_decimals_and_joins_short_sentences():
    splitter = SentenceSplitter(min_chars=25)
    assert splitter.feed("It has 2.4 megawatts. Yes. Short one. ") == ["It has 2.4 megawatts. Yes."]
    assert splitter.flush() == ["Short one."]


def test_splitter_handles_quotes_after_the_full_stop():
    splitter = SentenceSplitter(min_chars=5)
    assert splitter.feed('She said "go now." Then left. ') == ['She said "go now."', "Then left."]


# ── /chat/stream ────────────────────────────────────────────


def test_stream_sends_text_then_sources_then_done(client, loaded, llm):
    llm.answer = ANSWER
    events = stream(client)

    types = [e["type"] for e in events]
    assert types[-2:] == ["sources", "done"]
    assert set(types[:-2]) == {"delta"}
    assert len(types) > 3  # the answer arrived in several pieces

    assert "".join(e["text"] for e in events if e["type"] == "delta") == ANSWER
    assert events[-1]["answer"] == ANSWER
    assert events[-2]["sources"][0]["id"] == 1
    assert "cameras" in events[-2]["sources"][0]["text"]


def test_stream_speaks_each_sentence_in_order(client, loaded, llm, monkeypatch):
    llm.answer = ANSWER

    async def slow_for_short_text(text, voice=None):
        # Shorter sentences finish first, so order must come from the stream, not timing.
        await asyncio.sleep(0.2 / len(text))
        return f"mp3:{text}".encode()

    monkeypatch.setattr("app.streaming.text_to_speech", slow_for_short_text)
    events = stream(client, tts=True)

    audio = [e for e in events if e["type"] == "audio"]
    assert [e["index"] for e in audio] == [0, 1, 2]
    assert [e["text"] for e in audio] == [
        "The traffic project uses cameras at busy junctions.",
        "It times the signals from what they see.",
        "Four students built it in 2024.",
    ]
    assert base64.b64decode(audio[0]["audio_base64"]) == b"mp3:" + audio[0]["text"].encode()
    assert events[-1]["type"] == "done"


def test_first_clip_is_sent_before_the_text_is_finished(client, loaded, llm):
    llm.answer = ANSWER
    llm.delay = 0.01
    events = stream(client, tts=True)
    types = [e["type"] for e in events]
    assert types.index("audio") < types.index("sources")


def test_stream_without_speech_sends_no_audio(client, loaded, llm):
    llm.answer = ANSWER
    assert not [e for e in stream(client) if e["type"] == "audio"]


def test_a_failed_sentence_is_skipped(client, loaded, llm, monkeypatch):
    llm.answer = ANSWER

    async def flaky(text, voice=None):
        if text.startswith("It times"):
            raise RuntimeError("tts down")
        return b"mp3"

    monkeypatch.setattr("app.streaming.text_to_speech", flaky)
    audio = [e for e in stream(client, tts=True) if e["type"] == "audio"]
    assert [e["index"] for e in audio] == [0, 1]
    assert [e["text"][:8] for e in audio] == ["The traf", "Four stu"]


def test_stream_records_history(client, loaded, llm):
    stream(client)
    stream(client)
    messages = llm.questions()[-1]["messages"]
    assert messages[0] == {"role": "user", "content": "how does it work"}
    assert messages[1] == {"role": "assistant", "content": "Here is the answer."}


def test_stream_before_upload_is_a_json_error(client, llm):
    res = client.post("/chat/stream", json={"message": "hi"}, headers=ALICE)
    assert res.status_code == 409
    assert "Upload" in res.json()["error"]


def test_failure_before_any_text_is_a_json_error(client, loaded, llm):
    llm.fail = True
    res = client.post("/chat/stream", json={"message": "hi"}, headers=ALICE)
    assert res.status_code == 502
    assert res.json() == {"error": "model unavailable"}


def test_failure_mid_stream_ends_with_an_error_event(client, loaded, llm):
    llm.answer = ANSWER
    llm.fail_after = 10  # two words into the second sentence, so text has gone out
    events = stream(client, tts=True)
    types = [e["type"] for e in events]
    assert types[0] == "delta" and types.count("delta") >= 2  # what was written before the failure
    assert events[-1] == {"type": "error", "error": "stream broke"}
    assert not [e for e in events if e["type"] in ("sources", "done")]


def test_failure_before_any_text_is_a_plain_error(client, loaded, llm):
    llm.answer = ANSWER
    llm.fail_after = 3  # still inside the first sentence, which is held back
    res = client.post("/chat/stream", json={"message": "how does it work"}, headers=ALICE)
    assert res.status_code == 502
    assert res.json() == {"error": "stream broke"}


def test_empty_message_rejected(client, loaded):
    assert client.post("/chat/stream", json={"message": "  "}).status_code == 400


def test_stream_answers_only_from_the_callers_documents(client, llm):
    mine = {"X-Client-Id": "client-mine-0001"}
    theirs = {"X-Client-Id": "client-theirs-01"}
    doc = client.post("/ingest/text", json={"text": DOC, "title": "Projects"}, headers=mine).json()

    res = client.post("/chat/stream", json={"message": "hi"}, headers=theirs)
    assert res.status_code == 409

    switched_off = client.post("/chat/stream", json={"message": "hi", "documents": []}, headers=mine)
    assert switched_off.status_code == 409

    res = client.post("/chat/stream", json={"message": "hi", "documents": [doc["id"]]}, headers=mine)
    assert res.status_code == 200
    sources = [e for e in map(json.loads, res.text.splitlines()) if e["type"] == "sources"][0]["sources"]
    assert {s["document"] for s in sources} == {"Projects"}
