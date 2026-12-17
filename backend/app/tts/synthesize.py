"""
Text-to-speech with Edge-TTS, streamed straight into memory (no temp files).
"""

from __future__ import annotations

import edge_tts

from app.config import settings


async def text_to_speech(text: str, voice: str | None = None) -> bytes:
    """Synthesize ``text`` and return MP3 bytes."""
    communicate = edge_tts.Communicate(text, voice or settings.tts_voice)
    audio = bytearray()
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            audio.extend(chunk["data"])
    return bytes(audio)
