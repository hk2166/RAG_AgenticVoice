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
    assert client.get("/api/document").json()["loaded"] is True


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

    answer_call = llm.calls_for("voice assistant")[-1]
    final_prompt = answer_call["messages"][-1]["content"]
    assert "<document>" in final_prompt
    assert "cameras" in final_prompt


def test_chat_with_tts_returns_audio(client, loaded):
    res = client.post("/chat", json={"message": "who built it", "tts": True}, headers=ALICE)
    assert base64.b64decode(res.json()["audio_base64"]) == b"ID3fake-mp3"


def test_history_is_per_session(client, loaded, llm):
    client.post("/chat", json={"message": "alice secret question"}, headers=ALICE)
    client.post("/chat", json={"message": "bob question"}, headers=BOB)

    bob_messages = llm.calls_for("voice assistant")[-1]["messages"]
    assert len(bob_messages) == 1  # no history leaked from Alice
    assert "alice secret" not in str(bob_messages)

    client.post("/chat", json={"message": "follow up"}, headers=ALICE)
    alice_messages = llm.calls_for("voice assistant")[-1]["messages"]
    assert alice_messages[0] == {"role": "user", "content": "alice secret question"}
    assert alice_messages[1]["role"] == "assistant"


def test_new_document_clears_history(client, loaded, llm):
    client.post("/chat", json={"message": "first"}, headers=ALICE)
    client.post("/ingest/text", json={"text": DOC + " Extra sentence for a new document."}, headers=ALICE)
    client.post("/chat", json={"message": "second"}, headers=ALICE)
    assert len(llm.calls_for("voice assistant")[-1]["messages"]) == 1


def test_documents_belong_to_their_owner(client, llm):
    ann = {"X-Client-Id": "ann-browser-0001"}
    ben = {"X-Client-Id": "ben-browser-0002"}
    res = client.post("/ingest/text", json={"text": DOC, "title": "Ann's notes"}, headers=ann)
    assert res.status_code == 200

    assert client.get("/api/document", headers=ann).json()["title"] == "Ann's notes"
    assert client.get("/api/document", headers=ben).json() == {"loaded": False}

    res = client.post("/chat", json={"message": "traffic project"}, headers=ben)
    assert res.status_code == 409  # Ben never sees Ann's document
    assert client.post("/chat", json={"message": "traffic project"}, headers=ann).status_code == 200


def test_document_survives_a_restart(client, llm):
    from app.retrieval.library import library

    owner = {"X-Client-Id": "restart-browser-01"}
    client.post("/ingest/text", json={"text": DOC, "title": "Kept"}, headers=owner)
    library.reset()  # what a restart does to memory; the files stay

    assert client.get("/api/document", headers=owner).json()["title"] == "Kept"
    res = client.post("/chat", json={"message": "who built the water project"}, headers=owner)
    assert res.status_code == 200
    assert "reservoir" in llm.calls_for("voice assistant")[-1]["messages"][-1]["content"]


def test_delete_document(client, loaded):
    assert client.delete("/api/document").json() == {"loaded": False}
    assert client.get("/api/document").json() == {"loaded": False}
    assert client.post("/chat", json={"message": "hi"}).status_code == 409


def test_invalid_client_header(client):
    res = client.get("/api/document", headers={"X-Client-Id": "../../etc"})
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
    async def silent(audio, mime_type=None):
        return ""

    monkeypatch.setattr("app.routes.voice.transcribe_audio", silent)
    res = client.post("/voice/text", files={"audio": ("a.webm", b"\x1a\x45", "audio/webm")})
    assert res.status_code == 422
    assert "speech" in res.json()["error"]


def test_voice_text_passes_mime_type(client, monkeypatch):
    seen = {}

    async def fake(audio, mime_type=None):
        seen["mime"] = mime_type
        return "hello there"

    monkeypatch.setattr("app.routes.voice.transcribe_audio", fake)
    res = client.post("/voice/text", files={"audio": ("a.mp4", b"data", "audio/mp4")})
    assert res.json() == {"question": "hello there"}
    assert seen["mime"] == "audio/mp4"


def test_full_voice_endpoint(client, loaded, monkeypatch):
    async def fake(audio, mime_type=None):
        return "what is the water project"

    monkeypatch.setattr("app.routes.voice.transcribe_audio", fake)
    res = client.post("/voice", files={"audio": ("a.webm", b"data", "audio/webm")}, headers=ALICE)
    assert res.status_code == 200
    assert res.headers["content-type"] == "audio/mpeg"
    assert res.headers["x-transcription"] == "what is the water project"
    assert res.content == b"ID3fake-mp3"
