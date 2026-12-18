"""Speech-to-text model choice and fallbacks. No network: each provider call is faked."""

import asyncio
import dataclasses

import pytest

from app.stt import transcribe
from app.stt.transcribe import SpeechServiceError, transcribe_audio


@pytest.fixture
def stt(monkeypatch):
    """Configure keys and models, and script what each model returns."""

    def configure(*, gemini=True, groq=True, default="gem-a", offered=("gem-a", "gem-b")):
        monkeypatch.setattr(
            transcribe,
            "settings",
            dataclasses.replace(
                transcribe.settings,
                gemini_api_key="g-key" if gemini else None,
                groq_api_key="q-key" if groq else None,
                stt_model=default,
                stt_models=tuple(offered),
                groq_stt_model="whisper-large-v3",
            ),
        )

    calls: list[str] = []
    replies: dict[str, object] = {}

    async def fake_run(model, audio, mime):
        calls.append(model)
        reply = replies.get(model, "")
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(transcribe, "_run", fake_run)
    configure()
    return configure, calls, replies


def test_offers_default_first_then_listed_models_then_groq(stt):
    configure, _, _ = stt
    configure(default="gem-b", offered=("gem-a", "gem-b"))
    assert [m["id"] for m in transcribe.available_models()] == ["gem-b", "gem-a", "groq:whisper-large-v3"]
    assert transcribe.default_model() == "gem-b"


def test_without_gemini_key_groq_is_the_default(stt):
    configure, _, _ = stt
    configure(gemini=False)
    assert transcribe.default_model() == "groq:whisper-large-v3"
    assert [m["id"] for m in transcribe.available_models()] == ["groq:whisper-large-v3"]


def test_labels_read_well(stt):
    labels = {m["id"]: m["label"] for m in transcribe.available_models()}
    assert labels["groq:whisper-large-v3"] == "Groq Whisper Large v3"
    assert transcribe._label("gemini-3.5-flash-lite") == "Gemini 3.5 Flash-Lite"


def test_chosen_model_is_tried_first(stt):
    _, calls, replies = stt
    replies["gem-b"] = "hello"
    assert asyncio.run(transcribe_audio(b"x", "audio/webm", "gem-b")) == "hello"
    assert calls == ["gem-b"]


def test_falls_back_to_default_then_groq(stt):
    _, calls, replies = stt
    replies.update({"gem-b": RuntimeError("404"), "gem-a": RuntimeError("503"), "groq:whisper-large-v3": "hi"})
    assert asyncio.run(transcribe_audio(b"x", "audio/webm", "gem-b")) == "hi"
    assert calls == ["gem-b", "gem-a", "groq:whisper-large-v3"]


def test_every_offered_model_is_a_fallback(stt):
    _, calls, replies = stt
    replies.update({"groq:whisper-large-v3": RuntimeError("401"), "gem-a": RuntimeError("503"), "gem-b": "hi"})
    assert asyncio.run(transcribe_audio(b"x", "audio/webm", "groq:whisper-large-v3")) == "hi"
    assert calls == ["groq:whisper-large-v3", "gem-a", "gem-b"]


def test_unknown_choice_uses_the_default(stt):
    _, calls, replies = stt
    replies["gem-a"] = "hello"
    assert asyncio.run(transcribe_audio(b"x", "audio/webm", "not-offered")) == "hello"
    assert calls == ["gem-a"]


def test_silence_is_not_an_error(stt):
    _, _, replies = stt
    replies["gem-a"] = RuntimeError("boom")  # the next model hears nothing
    assert asyncio.run(transcribe_audio(b"x", "audio/webm")) == ""


def test_every_model_failing_is_an_error(stt):
    _, _, replies = stt
    replies.update({m: RuntimeError("down") for m in ("gem-a", "gem-b", "groq:whisper-large-v3")})
    with pytest.raises(SpeechServiceError, match="gem-a, gem-b, groq:whisper-large-v3"):
        asyncio.run(transcribe_audio(b"x", "audio/webm"))
