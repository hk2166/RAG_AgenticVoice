import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.main import app
from app.tts import voices

DOC = (
    "The traffic project uses cameras to time signals at busy junctions.\n\n"
    "Both projects were built by a team of four students in 2024."
)


@pytest.fixture
def client():
    c = TestClient(app)
    assert c.post("/ingest/text", json={"text": DOC}).status_code == 200
    return c


@pytest.fixture
def spoken(monkeypatch) -> list:
    calls = []

    async def fake_tts(text, voice=None):
        calls.append(voice)
        return b"ID3fake-mp3"

    monkeypatch.setattr("app.routes.voice.text_to_speech", fake_tts)
    return calls


def test_lists_a_short_curated_set_including_the_default(client):
    body = client.get("/api/voices").json()
    ids = [v["id"] for v in body["voices"]]
    assert body["default"] == settings.tts_voice
    assert "en-IN-NeerjaNeural" in ids
    assert 4 <= len(ids) <= 6
    assert all(v["label"] for v in body["voices"])


def test_a_custom_default_voice_is_still_offered(monkeypatch):
    monkeypatch.setattr(voices, "settings", type("S", (), {"tts_voice": "en-AU-NatashaNeural"})())
    ids = [v.id for v in voices.available_voices()]
    assert ids[0] == "en-AU-NatashaNeural"
    assert voices.is_known_voice("en-AU-NatashaNeural")


def test_chat_speaks_in_the_chosen_voice(client, spoken):
    res = client.post("/chat", json={"message": "who built it", "tts": True, "voice": "en-GB-OliverNeural"})
    assert res.status_code == 200, res.text
    assert spoken == ["en-GB-OliverNeural"]


def test_chat_without_a_voice_uses_the_default(client, spoken):
    client.post("/chat", json={"message": "who built it", "tts": True})
    assert spoken == [None]  # text_to_speech falls back to TTS_VOICE


@pytest.mark.parametrize("voice", ["en-US-NotARealNeural", "", "../../etc/passwd"])
def test_unknown_voices_are_refused_before_answering(client, llm, spoken, voice):
    before = len(llm.calls)
    res = client.post("/chat", json={"message": "who built it", "tts": True, "voice": voice})
    assert res.status_code == 422
    assert "Unknown voice" in res.json()["error"]
    assert len(llm.calls) == before  # no model call wasted
    assert spoken == []


def test_overlong_voice_is_a_validation_error(client):
    res = client.post("/chat", json={"message": "hi", "voice": "x" * 101})
    assert res.status_code == 422
    assert res.json()["error"].startswith("Invalid voice")
