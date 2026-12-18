from __future__ import annotations

import asyncio

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from app.config import settings
from app.ingestion.fetch_url import extract_document, fetch_url
from app.ingestion.ingest import ingest_pdf_bytes, ingest_text
from app.llm.generate import conversations
from app.llm.overview import describe_document
from app.retrieval.store import store
from app.routes.deps import read_upload

router = APIRouter()

# One ingestion at a time: two concurrent uploads would race to replace the
# index and double peak memory on a 512 MB instance.
_ingest_lock = asyncio.Lock()


MIN_TEXT_CHARS = 50


class TextIngestRequest(BaseModel):
    text: str = Field(..., max_length=2_000_000)
    title: str = Field("Pasted Text", max_length=200)


class URLIngestRequest(BaseModel):
    url: str = Field(..., min_length=1, max_length=2048)


async def _run_ingest(func, *args, **kwargs) -> dict:
    loop = asyncio.get_running_loop()

    def describe(text: str):
        # Called from the ingest thread: run the overview on the event loop,
        # alongside the embedding, and hand back a Future for its result.
        return asyncio.run_coroutine_threadsafe(describe_document(text), loop)

    async with _ingest_lock:
        result = await asyncio.to_thread(func, *args, describe=describe, **kwargs)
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
    if len(text) < MIN_TEXT_CHARS:
        raise HTTPException(
            status_code=400, detail=f"Text is too short to index (minimum {MIN_TEXT_CHARS} characters)."
        )
    return await _run_ingest(ingest_text, text, body.title.strip() or "Pasted Text")


@router.post("/ingest/url")
async def ingest_url_document(body: URLIngestRequest):
    """Fetch a web page or PDF from a link and index it. Private and local addresses are refused."""
    page = await fetch_url(body.url, settings.max_upload_mb * 1024 * 1024)
    doc = extract_document(page)
    if doc.pdf is not None:
        return await _run_ingest(ingest_pdf_bytes, doc.pdf, doc.title, url=page.url)
    if doc.text is None or len(doc.text.strip()) < MIN_TEXT_CHARS:
        raise HTTPException(status_code=400, detail="That page has too little readable text to index.")
    return await _run_ingest(ingest_text, doc.text, doc.title, url=page.url)


@router.get("/api/document")
async def document_status():
    """Report whether a document is loaded, and which one."""
    return {"loaded": store.is_loaded, **store.meta}
