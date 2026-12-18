import base64

import pytest
from fastapi.testclient import TestClient

from app.main import app

DOC = (
    "The traffic project uses cameras to time signals at busy junctions.\n\n"
    "The water project monitors reservoir levels with cheap sensors.\n\n"
    "Both projects were built by a team of four students in 2024."
)
ALICE = {"X-Session-Id": "alice-session-0001"}
BOB = {"X-Session-Id": "bob-session-00002"}


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def loaded(client):
    res = client.post("/ingest/text", json={"text": DOC, "title": "Projects"})
    assert res.status_code == 200, res.text
    return res.json()


def test_health(client):
    assert client.get("/api/health").json() == {"status": "ok"}


def test_chat_before_upload_is_a_clear_error(client, llm):
    res = client.post("/chat", json={"message": "hi"}, headers=ALICE)
    assert res.status_code == 409
    assert "Upload" in res.json()["error"]
    assert llm.calls == []  # no model call wasted


def test_ingest_text_then_document_status(client, loaded):
    assert loaded["status"] == "success"
    assert loaded["title"] == "Projects"
    docs = client.get("/api/documents").json()["documents"]
    assert [d["title"] for d in docs] == ["Projects"]
    assert docs[0]["id"] == loaded["id"]


def test_ingest_text_too_short(client):
    res = client.post("/ingest/text", json={"text": "short"})
    assert res.status_code == 400
    assert "minimum 50" in res.json()["error"]


def test_ingest_rejects_non_pdf(client):
    res = client.post("/ingest", files={"file": ("notes.txt", b"hello", "text/plain")})
    assert res.status_code == 400
    assert res.json() == {"error": "Only PDF files are supported."}


def test_chat_answers_with_retrieved_context(client, loaded, llm):
    res = client.post("/chat", json={"message": "how does the traffic project work"}, headers=ALICE)
    assert res.status_code == 200
    assert res.json()["answer"] == "Here is the answer."

    [result] = llm.tool_results()
    assert result["tool_use_id"] == "toolu_0_0"
    assert "<passage" in result["content"]
    assert "cameras" in result["content"]


def test_chat_returns_the_passages_it_answered_from(client, llm):
    # Long enough to split into several chunks.
    long_doc = "\n\n".join(f"The {topic} project detail. " * 40 for topic in ("traffic", "water", "solar"))
    client.post("/ingest/text", json={"text": long_doc, "title": "Long"}, headers=ALICE)
    llm.rerank_reply = "1, 0"
    res = client.post("/chat", json={"message": "how does the traffic project work"}, headers=ALICE)
    sources = res.json()["sources"]

    assert [s["id"] for s in sources] == [1, 2]
    assert all(set(s) == {"id", "text", "score", "document"} for s in sources)
    assert {s["document"] for s in sources} == {"Long"}
    assert all(isinstance(s["score"], float) for s in sources)

    # Each source is the passage the model saw under the same number.
    [result] = llm.tool_results()
    for source in sources:
        assert f'<passage id="{source["id"]}" document="Long">\n{source["text"]}\n</passage>' in result["content"]


def test_chat_with_tts_returns_audio(client, loaded):
    res = client.post("/chat", json={"message": "who built it", "tts": True}, headers=ALICE)
    assert base64.b64decode(res.json()["audio_base64"]) == b"ID3fake-mp3"


def test_history_is_per_session(client, loaded, llm):
    client.post("/chat", json={"message": "alice secret question"}, headers=ALICE)
    client.post("/chat", json={"message": "bob question"}, headers=BOB)

    bob_messages = llm.questions()[-1]["messages"]
    assert len(bob_messages) == 1  # no history leaked from Alice
    assert "alice secret" not in str(bob_messages)

    client.post("/chat", json={"message": "follow up"}, headers=ALICE)
    alice_messages = llm.questions()[-1]["messages"]
    assert alice_messages[0] == {"role": "user", "content": "alice secret question"}
    assert alice_messages[1]["role"] == "assistant"


def test_adding_a_document_keeps_the_conversation(client, loaded, llm):
    client.post("/chat", json={"message": "first"}, headers=ALICE)
    client.post("/ingest/text", json={"text": DOC + " Extra sentence for a new document."}, headers=ALICE)
    client.post("/chat", json={"message": "second"}, headers=ALICE)
    assert len(llm.questions()[-1]["messages"]) == 3  # the first question and answer, then this one


GARDEN = (
    "Tomatoes need six hours of direct sunlight every day.\n\n"
    "Basil grows well next to tomatoes and keeps pests away."
)


def _passages(llm) -> str:
    """Every passage the last answer's searches returned."""
    return "\n".join(r["content"] for r in llm.tool_results())


def test_answers_draw_on_every_document_by_default(client, loaded, llm):
    client.post("/ingest/text", json={"text": GARDEN, "title": "Garden"})
    llm.rerank_reply = "0, 1, 2, 3, 4"

    client.post("/chat", json={"message": "tomatoes sunlight and the traffic project cameras"})
    prompt = _passages(llm)
    assert 'document="Garden"' in prompt and 'document="Projects"' in prompt


def test_answers_can_be_limited_to_chosen_documents(client, loaded, llm):
    garden = client.post("/ingest/text", json={"text": GARDEN, "title": "Garden"}).json()
    llm.rerank_reply = "0, 1, 2, 3, 4"

    res = client.post("/chat", json={"message": "traffic cameras tomatoes", "documents": [garden["id"]]})
    assert res.status_code == 200
    prompt = _passages(llm)
    assert 'document="Garden"' in prompt and "Projects" not in prompt


def test_choosing_no_matching_documents_is_a_clear_error(client, loaded, llm):
    llm.calls.clear()  # adding the document wrote its overview
    res = client.post("/chat", json={"message": "hi", "documents": ["0123456789ab"]})
    assert res.status_code == 409
    assert llm.calls == []


def test_library_has_a_limit(client, monkeypatch):
    from app.retrieval import library as library_module

    monkeypatch.setattr(library_module.library, "_max_per_owner", 2)
    assert client.post("/ingest/text", json={"text": DOC, "title": "One"}).status_code == 200
    assert client.post("/ingest/text", json={"text": GARDEN, "title": "Two"}).status_code == 200
    res = client.post("/ingest/text", json={"text": DOC, "title": "Three"})
    assert res.status_code == 409
    assert "Remove one" in res.json()["error"]


def test_documents_belong_to_their_owner(client, llm):
    ann = {"X-Client-Id": "ann-browser-0001"}
    ben = {"X-Client-Id": "ben-browser-0002"}
    res = client.post("/ingest/text", json={"text": DOC, "title": "Ann's notes"}, headers=ann)
    assert res.status_code == 200

    assert client.get("/api/documents", headers=ann).json()["documents"][0]["title"] == "Ann's notes"
    assert client.get("/api/documents", headers=ben).json() == {"documents": []}

    res = client.post("/chat", json={"message": "traffic project"}, headers=ben)
    assert res.status_code == 409  # Ben never sees Ann's document
    assert client.post("/chat", json={"message": "traffic project"}, headers=ann).status_code == 200


def test_document_survives_a_restart(client, llm):
    from app.retrieval.library import library

    owner = {"X-Client-Id": "restart-browser-01"}
    client.post("/ingest/text", json={"text": DOC, "title": "Kept"}, headers=owner)
    library.reset()  # what a restart does to memory; the files stay

    assert client.get("/api/documents", headers=owner).json()["documents"][0]["title"] == "Kept"
    res = client.post("/chat", json={"message": "who built the water project"}, headers=owner)
    assert res.status_code == 200
    assert "reservoir" in _passages(llm)


def test_delete_document(client, loaded):
    assert client.delete(f"/api/documents/{loaded['id']}").json() == {"documents": []}
    assert client.post("/chat", json={"message": "hi"}).status_code == 409
    assert client.delete(f"/api/documents/{loaded['id']}").status_code == 404


def test_cannot_delete_someone_elses_document(client, loaded):
    res = client.delete(f"/api/documents/{loaded['id']}", headers={"X-Client-Id": "intruder-00001"})
    assert res.status_code == 404
    assert len(client.get("/api/documents").json()["documents"]) == 1


def test_delete_rejects_odd_ids(client):
    assert client.delete("/api/documents/..evil..").status_code == 404


def test_invalid_client_header(client):
    res = client.get("/api/documents", headers={"X-Client-Id": "../../etc"})
    assert res.status_code == 400


def test_invalid_session_header(client, loaded):
    res = client.post("/chat", json={"message": "hi"}, headers={"X-Session-Id": "bad id!"})
    assert res.status_code == 400


def test_empty_message_rejected(client, loaded):
    res = client.post("/chat", json={"message": "   "})
    assert res.status_code == 400


def test_llm_failure_returns_json_error(client, loaded, llm):
    llm.fail = True  # rewrite and rerank degrade gracefully; the answer call cannot
    res = client.post("/chat", json={"message": "hi"})
    assert res.status_code == 502
    assert res.json() == {"error": "model unavailable"}


def test_voice_text_with_silence(client, monkeypatch):
    async def silent(audio, mime_type=None, model=None):
        return ""

    monkeypatch.setattr("app.routes.voice.transcribe_audio", silent)
    res = client.post("/voice/text", files={"audio": ("a.webm", b"\x1a\x45", "audio/webm")})
    assert res.status_code == 422
    assert "speech" in res.json()["error"]


def test_voice_text_passes_mime_type(client, monkeypatch):
    seen = {}

    async def fake(audio, mime_type=None, model=None):
        seen["mime"] = mime_type
        return "hello there"

    monkeypatch.setattr("app.routes.voice.transcribe_audio", fake)
    res = client.post("/voice/text", files={"audio": ("a.mp4", b"data", "audio/mp4")})
    assert res.json() == {"question": "hello there"}
    assert seen["mime"] == "audio/mp4"


def test_full_voice_endpoint(client, loaded, monkeypatch):
    async def fake(audio, mime_type=None, model=None):
        return "what is the water project"

    monkeypatch.setattr("app.routes.voice.transcribe_audio", fake)
    res = client.post("/voice", files={"audio": ("a.webm", b"data", "audio/webm")}, headers=ALICE)
    assert res.status_code == 200
    assert res.headers["content-type"] == "audio/mpeg"
    assert res.headers["x-transcription"] == "what is the water project"
    assert res.content == b"ID3fake-mp3"


def test_speech_models_are_listed(client, monkeypatch):
    import dataclasses

    from app.stt import transcribe

    monkeypatch.setattr(transcribe, "settings", dataclasses.replace(transcribe.settings, gemini_api_key="k"))
    body = client.get("/api/stt-models").json()
    ids = [m["id"] for m in body["models"]]
    assert body["default"] == ids[0]
    assert all(m["label"] for m in body["models"])


def test_voice_text_passes_the_chosen_model(client, monkeypatch):
    seen = {}

    async def fake(audio, mime_type=None, model=None):
        seen["model"] = model
        return "hello"

    monkeypatch.setattr("app.routes.voice.transcribe_audio", fake)
    monkeypatch.setattr("app.routes.voice.available_models", lambda: [{"id": "gem-b", "label": "B"}])
    files = {"audio": ("a.webm", b"data", "audio/webm")}
    assert client.post("/voice/text", files=files, data={"model": "gem-b"}).status_code == 200
    assert seen["model"] == "gem-b"

    res = client.post("/voice/text", files=files, data={"model": "something-else"})
    assert res.status_code == 400


def test_speech_service_down_is_a_clear_error(client, monkeypatch):
    from app.stt.transcribe import SpeechServiceError

    async def broken(audio, mime_type=None, model=None):
        raise SpeechServiceError("Speech recognition failed (gem-a). Try another model under Preferences.")

    monkeypatch.setattr("app.routes.voice.transcribe_audio", broken)
    res = client.post("/voice/text", files={"audio": ("a.webm", b"data", "audio/webm")})
    assert res.status_code == 502
    assert "Preferences" in res.json()["error"]
