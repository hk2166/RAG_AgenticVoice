from __future__ import annotations

import base64
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

from app.config import settings
from app.llm.generate import generate_answer
from app.routes.deps import read_upload, session_id
from app.stt.transcribe import transcribe_audio
from app.tts.synthesize import text_to_speech
from app.tts.voices import is_known_voice, voices_payload

router = APIRouter()


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=4000)
    tts: bool = False
    # One of GET /api/voices; the server default when left out.
    voice: str | None = Field(None, max_length=100)


def _header_safe(value: str) -> str:
    """Percent-encode text so it can travel in an HTTP header (headers are Latin-1 only)."""
    return quote(" ".join(value.split()), safe=" .,!?-_()'\"")


async def _transcribe_upload(audio: UploadFile) -> str:
    data = await read_upload(audio, settings.max_audio_mb, "audio")
    question = await transcribe_audio(data, audio.content_type)
    if not question:
        raise HTTPException(status_code=422, detail="Couldn't make out any speech. Please try again.")
    return question


@router.post("/chat")
async def chat_query(req: ChatRequest, sid: str = Depends(session_id)):
    """Text question in, text answer out (plus base64 MP3 when ``tts`` is true)."""
    message = req.message.strip()
    if not message:
        raise HTTPException(status_code=400, detail="Message is empty.")
    # Checked before the answer is written, so a bad voice doesn't waste a model call.
    if req.voice is not None and not is_known_voice(req.voice):
        raise HTTPException(status_code=422, detail=f"Unknown voice {req.voice!r}. Pick one from /api/voices.")

    answer = await generate_answer(message, sid)
    result = {"question": message, "answer": answer}
    if req.tts:
        result["audio_base64"] = base64.b64encode(await text_to_speech(answer, req.voice)).decode("ascii")
    return result


@router.get("/api/voices")
async def list_voices():
    """The voices answers can be read in, and which one is used by default."""
    return voices_payload()


@router.post("/voice")
async def voice_query(audio: UploadFile = File(...), sid: str = Depends(session_id)):
    """Full voice pipeline: audio in, MP3 answer out. Text travels in response headers."""
    question = await _transcribe_upload(audio)
    answer = await generate_answer(question, sid)
    speech = await text_to_speech(answer)
    return Response(
        content=speech,
        media_type="audio/mpeg",
        headers={
            "X-Transcription": _header_safe(question),
            "X-Response-Text": _header_safe(answer),
        },
    )


@router.post("/voice/text")
async def voice_to_text(audio: UploadFile = File(...)):
    """Transcribe audio and return the text. The web UI sends it on to /chat."""
    return {"question": await _transcribe_upload(audio)}
