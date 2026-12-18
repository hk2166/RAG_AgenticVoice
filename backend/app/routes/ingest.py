from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from app.config import settings
from app.ingestion.ingest import ingest_pdf_bytes, ingest_text
from app.llm.generate import conversations
from app.retrieval.library import library
from app.routes.deps import client_id, read_upload, session_id

router = APIRouter()

# One embedding job at a time: two at once would double peak memory on a
# 512 MB instance.
_ingest_lock = asyncio.Lock()


class TextIngestRequest(BaseModel):
    text: str = Field(..., max_length=2_000_000)
    title: str = Field("Pasted Text", max_length=200)


async def _run_ingest(owner: str, sid: str, func, *args) -> dict:
    async with _ingest_lock:
        prepared = await asyncio.to_thread(func, *args)
        meta = await asyncio.to_thread(library.replace, owner, prepared)
    # Old answers are about the previous document; don't let them leak into new ones.
    conversations.forget(sid)
    await asyncio.to_thread(library.prune)
    return {"status": "success", **meta}


@router.post("/ingest")
async def ingest_document(
    file: UploadFile = File(...),
    owner: str = Depends(client_id),
    sid: str = Depends(session_id),
):
    """Index an uploaded PDF so its owner can ask questions about it."""
    filename = file.filename or "document.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    pdf_bytes = await read_upload(file, settings.max_upload_mb, "file")
    return await _run_ingest(owner, sid, ingest_pdf_bytes, pdf_bytes, filename)


@router.post("/ingest/text")
async def ingest_text_document(
    body: TextIngestRequest,
    owner: str = Depends(client_id),
    sid: str = Depends(session_id),
):
    """Index pasted plain text so its owner can ask questions about it."""
    text = body.text.strip()
    if len(text) < 50:
        raise HTTPException(status_code=400, detail="Text is too short to index (minimum 50 characters).")
    return await _run_ingest(owner, sid, ingest_text, text, body.title.strip() or "Pasted Text")


@router.get("/api/document")
async def document_status(owner: str = Depends(client_id)):
    """Report whether this owner has a document, and which one."""
    meta = await asyncio.to_thread(library.meta, owner)
    return {"loaded": meta is not None, **(meta or {})}


@router.delete("/api/document")
async def remove_document(owner: str = Depends(client_id), sid: str = Depends(session_id)):
    """Delete this owner's document from memory and disk."""
    await asyncio.to_thread(library.remove, owner)
    conversations.forget(sid)
    return {"loaded": False}
