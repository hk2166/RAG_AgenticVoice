from __future__ import annotations

import asyncio

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from app.config import settings
from app.ingestion.ingest import ingest_pdf_bytes, ingest_text
from app.llm.generate import conversations
from app.llm.overview import describe_document
from app.retrieval.store import store
from app.routes.deps import read_upload

router = APIRouter()

# One ingestion at a time: two concurrent uploads would race to replace the
# index and double peak memory on a 512 MB instance.
_ingest_lock = asyncio.Lock()


class TextIngestRequest(BaseModel):
    text: str = Field(..., max_length=2_000_000)
    title: str = Field("Pasted Text", max_length=200)


async def _run_ingest(func, *args) -> dict:
    loop = asyncio.get_running_loop()

    def describe(text: str):
        # Called from the ingest thread: run the overview on the event loop,
        # alongside the embedding, and hand back a Future for its result.
        return asyncio.run_coroutine_threadsafe(describe_document(text), loop)

    async with _ingest_lock:
        result = await asyncio.to_thread(func, *args, describe)
    # Old answers are about the previous document; don't let them leak into new ones.
    conversations.clear()
    return {"status": "success", **result}


@router.post("/ingest")
async def ingest_document(file: UploadFile = File(...)):
    """Index an uploaded PDF so questions can be asked about it."""
    filename = file.filename or "document.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    pdf_bytes = await read_upload(file, settings.max_upload_mb, "file")
    return await _run_ingest(ingest_pdf_bytes, pdf_bytes, filename)


@router.post("/ingest/text")
async def ingest_text_document(body: TextIngestRequest):
    """Index pasted plain text so questions can be asked about it."""
    text = body.text.strip()
    if len(text) < 50:
        raise HTTPException(status_code=400, detail="Text is too short to index (minimum 50 characters).")
    return await _run_ingest(ingest_text, text, body.title.strip() or "Pasted Text")


@router.get("/api/document")
async def document_status():
    """Report whether a document is loaded, and which one."""
    return {"loaded": store.is_loaded, **store.meta}
