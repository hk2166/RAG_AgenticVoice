"""
The Edge-TTS voices people can pick from. A short, curated list of English voices
that Edge-TTS offers.

The configured default (``TTS_VOICE``) is always offered, even if it isn't in
the curated list, so a deployment's own choice stays selectable.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from app.config import settings


@dataclass(frozen=True)
class Voice:
    id: str
    label: str


CURATED_VOICES: tuple[Voice, ...] = (
    Voice("en-IN-NeerjaNeural", "Neerja · Indian English"),
    Voice("en-IN-PrabhatNeural", "Prabhat · Indian English"),
    Voice("en-US-AvaNeural", "Ava · American English"),
    Voice("en-US-AndrewNeural", "Andrew · American English"),
    Voice("en-GB-HollieNeural", "Hollie · British English"),
    Voice("en-GB-OliverNeural", "Oliver · British English"),
)


def available_voices() -> list[Voice]:
    voices = list(CURATED_VOICES)
    if all(v.id != settings.tts_voice for v in voices):
        voices.insert(0, Voice(settings.tts_voice, settings.tts_voice))
    return voices


def is_known_voice(voice_id: str) -> bool:
    return any(v.id == voice_id for v in available_voices())


def voices_payload() -> dict:
    return {"default": settings.tts_voice, "voices": [asdict(v) for v in available_voices()]}
