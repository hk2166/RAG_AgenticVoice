"""
Speech-to-text: the chosen model first, then the others as fallbacks.

The app's settings let each browser pick a model from ``available_models()``
without a restart: Gemini models listed in ``STT_MODELS``, plus Groq Whisper
when a Groq key is set. A choice is tried first, then the default, then the
other offered models, until one of them answers.

Changes from the old provider:
- Runs async, so a slow transcription no longer blocks every other request.
- Uses the audio's real MIME type. Safari records audio/mp4, not webm, and
  the hardcoded 'audio/webm' made its recordings fail.
- The Groq request has a timeout instead of waiting forever.
"""

from __future__ import annotations

import asyncio
import logging
from functools import lru_cache

import requests
from google import genai
from google.genai import types

from app.config import settings

logger = logging.getLogger(__name__)

_PROMPT = (
    "Transcribe this audio exactly as spoken. Output only the transcript, with no "
    "markdown or commentary. If the audio is silent or unintelligible, output nothing."
)
_GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
_EXTENSIONS = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav"}


GROQ_PREFIX = "groq:"


class SpeechServiceError(RuntimeError):
    """Every speech-to-text model failed with an error (not just silence)."""


def _label(model: str) -> str:
    if model.startswith(GROQ_PREFIX):
        return "Groq " + model.removeprefix(GROQ_PREFIX).replace("-", " ").title().replace("V3", "v3")
    name = model.replace("-", " ").title()
    return name.replace("Flash Lite", "Flash-Lite")


def default_model() -> str:
    if not settings.gemini_api_key and settings.groq_api_key:
        return GROQ_PREFIX + settings.groq_stt_model
    return settings.stt_model


def available_models() -> list[dict]:
    """The models a browser may choose, each as ``{"id", "label"}``. The default comes first."""
    ids: list[str] = []
    if settings.gemini_api_key:
        ids += [settings.stt_model, *settings.stt_models]
    if settings.groq_api_key:
        ids.append(GROQ_PREFIX + settings.groq_stt_model)
    unique = list(dict.fromkeys(ids))
    return [{"id": m, "label": _label(m)} for m in unique]


@lru_cache(maxsize=1)
def _gemini() -> genai.Client:
    return genai.Client(api_key=settings.gemini_api_key)


def _base_mime(mime_type: str | None) -> str:
    # Browsers send e.g. "audio/webm;codecs=opus"; providers want the bare type.
    base = (mime_type or "").split(";")[0].strip().lower()
    return base if base.startswith("audio/") else "audio/webm"


async def _gemini_transcribe(audio: bytes, mime_type: str, model: str) -> str:
    response = await _gemini().aio.models.generate_content(
        model=model,
        contents=[types.Part.from_bytes(data=audio, mime_type=mime_type), _PROMPT],
    )
    return (response.text or "").strip()


def _groq_transcribe(audio: bytes, mime_type: str) -> str:
    filename = f"audio.{_EXTENSIONS.get(mime_type, 'webm')}"
    response = requests.post(
        _GROQ_URL,
        headers={"Authorization": f"Bearer {settings.groq_api_key}"},
        files={"file": (filename, audio, mime_type)},
        data={"model": settings.groq_stt_model},
        timeout=30,
    )
    response.raise_for_status()
    return response.json().get("text", "").strip()


def _attempt_order(chosen: str | None) -> list[str]:
    offered = [m["id"] for m in available_models()]
    first = chosen if chosen in offered else default_model()
    # Then the default, then every other offered model: one being overloaded
    # (Gemini answers 503 at busy times) shouldn't stop a recording going through.
    return [m for m in dict.fromkeys([first, default_model(), *offered]) if m in offered]


async def _run(model: str, audio: bytes, mime: str) -> str:
    if model.startswith(GROQ_PREFIX):
        return await asyncio.to_thread(_groq_transcribe, audio, mime)
    return await _gemini_transcribe(audio, mime, model)


async def transcribe_audio(audio: bytes, mime_type: str | None = None, model: str | None = None) -> str:
    """
    Return the transcript, or an empty string if the audio held no speech.

    Raises SpeechServiceError when every model failed with an error, so the
    user hears "speech recognition is down" rather than "speak up".
    """
    mime = _base_mime(mime_type)
    failed: list[str] = []
    heard_silence = False

    for name in _attempt_order(model):
        try:
            text = await _run(name, audio, mime)
        except Exception:
            logger.warning("Transcription with %s failed", name, exc_info=True)
            failed.append(name)
            continue
        if text:
            return text
        logger.info("%s returned an empty transcript", name)
        heard_silence = True

    if failed and not heard_silence:
        raise SpeechServiceError(
            f"Speech recognition failed ({', '.join(failed)}). "
            "Try another model under Preferences, or type your question."
        )
    return ""
