"""
Speech-to-text: Gemini first, Groq Whisper as a fallback.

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


@lru_cache(maxsize=1)
def _gemini() -> genai.Client:
    return genai.Client(api_key=settings.gemini_api_key)


def _base_mime(mime_type: str | None) -> str:
    # Browsers send e.g. "audio/webm;codecs=opus"; providers want the bare type.
    base = (mime_type or "").split(";")[0].strip().lower()
    return base if base.startswith("audio/") else "audio/webm"


async def _gemini_transcribe(audio: bytes, mime_type: str) -> str:
    response = await _gemini().aio.models.generate_content(
        model=settings.stt_model,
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


async def transcribe_audio(audio: bytes, mime_type: str | None = None) -> str:
    """Return the transcript, or an empty string if nothing could be transcribed."""
    mime = _base_mime(mime_type)

    if settings.gemini_api_key:
        try:
            text = await _gemini_transcribe(audio, mime)
            if text:
                return text
            logger.info("Gemini returned an empty transcript")
        except Exception:
            logger.warning("Gemini transcription failed", exc_info=True)

    if settings.groq_api_key:
        try:
            return await asyncio.to_thread(_groq_transcribe, audio, mime)
        except Exception:
            logger.warning("Groq transcription failed", exc_info=True)

    return ""
