"""
Text-to-speech with Edge-TTS, streamed straight into memory (no temp files).
"""

from __future__ import annotations

import re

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


# A sentence ends at . ! or ? (optionally followed by closing quotes or
# brackets) and then whitespace. "2.4 megawatts" has no space after the dot,
# so decimals don't split.
_SENTENCE_END = re.compile(r"""[.!?]+["')\]]*\s+""")


class SentenceSplitter:
    """
    Cuts streamed text into sentences, so speech can start on the first one
    while the model is still writing the rest.

    Pieces shorter than ``min_chars`` are joined to the next sentence: very short
    clips ("Yes.") sound choppy and cost a synthesis round trip each.
    """

    def __init__(self, min_chars: int = 25) -> None:
        self._min_chars = min_chars
        self._buffer = ""

    def feed(self, text: str) -> list[str]:
        """Add streamed text; return the sentences it completed, in order."""
        self._buffer += text
        sentences: list[str] = []
        start = 0
        for match in _SENTENCE_END.finditer(self._buffer):
            candidate = self._buffer[start : match.end()].strip()
            if len(candidate) >= self._min_chars:
                sentences.append(candidate)
                start = match.end()
        self._buffer = self._buffer[start:]
        return sentences

    def flush(self) -> list[str]:
        """Return whatever is left once the text is complete."""
        rest, self._buffer = self._buffer.strip(), ""
        return [rest] if rest else []
