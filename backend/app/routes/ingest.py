from __future__ import annotations

import asyncio
import re

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from app.config import settings
from app.ingestion.fetch_url import extract_document, fetch_url
from app.ingestion.ingest import ingest_pdf_bytes, ingest_text
from app.llm.overview import describe_document
from app.retrieval.library import LibraryFull, library
from app.routes.deps import client_id, read_upload

router = APIRouter()

# One embedding job at a time: two at once would double peak memory on a
# 512 MB instance.
_ingest_lock = asyncio.Lock()

_DOC_ID = re.compile(r"^[a-f0-9]{12}$")


MIN_TEXT_CHARS = 50


class TextIngestRequest(BaseModel):
    text: str = Field(..., max_length=2_000_000)
    title: str = Field("Pasted Text", max_length=200)


class URLIngestRequest(BaseModel):
    url: str = Field(..., min_length=1, max_length=2048)


async def _run_ingest(owner: str, func, *args, **kwargs) -> dict:
    loop = asyncio.get_running_loop()

    def describe(text: str):
        # Called from the ingest thread: run the overview on the event loop,
        # alongside the embedding, and hand back a Future for its result.
        return asyncio.run_coroutine_threadsafe(describe_document(text), loop)

    async with _ingest_lock:
        prepared = await asyncio.to_thread(func, *args, describe=describe, **kwargs)
        try:
            meta = await asyncio.to_thread(library.add, owner, prepared)
        except LibraryFull as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    await asyncio.to_thread(library.prune)
    return {"status": "success", **meta}


@router.post("/ingest")
async def ingest_document(
    file: UploadFile = File(...),
    owner: str = Depends(client_id),
):
    """Add an uploaded PDF to its owner's documents."""
    filename = file.filename or "document.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    pdf_bytes = await read_upload(file, settings.max_upload_mb, "file")
    return await _run_ingest(owner, ingest_pdf_bytes, pdf_bytes, filename)


@router.post("/ingest/text")
async def ingest_text_document(
    body: TextIngestRequest,
    owner: str = Depends(client_id),
):
    """Add pasted plain text to its owner's documents."""
    text = body.text.strip()
    if len(text) < MIN_TEXT_CHARS:
        raise HTTPException(
            status_code=400, detail=f"Text is too short to index (minimum {MIN_TEXT_CHARS} characters)."
        )
    return await _run_ingest(owner, ingest_text, text, body.title.strip() or "Pasted Text")


@router.post("/ingest/url")
async def ingest_url_document(body: URLIngestRequest, owner: str = Depends(client_id)):
    """Fetch a web page or PDF from a link and add it. Private and local addresses are refused."""
    page = await fetch_url(body.url, settings.max_upload_mb * 1024 * 1024)
    doc = extract_document(page)
    if doc.pdf is not None:
        return await _run_ingest(owner, ingest_pdf_bytes, doc.pdf, doc.title, url=page.url)
    if doc.text is None or len(doc.text.strip()) < MIN_TEXT_CHARS:
        raise HTTPException(status_code=400, detail="That page has too little readable text to index.")
    return await _run_ingest(owner, ingest_text, doc.text, doc.title, url=page.url)


@router.get("/api/documents")
async def list_documents(owner: str = Depends(client_id)):
    """This owner's documents, newest first."""
    return {"documents": await asyncio.to_thread(library.documents, owner)}


@router.delete("/api/documents/{doc_id}")
async def remove_document(doc_id: str, owner: str = Depends(client_id)):
    """Delete one of this owner's documents from memory and disk."""
    if not _DOC_ID.match(doc_id) or not await asyncio.to_thread(library.remove, owner, doc_id):
        raise HTTPException(status_code=404, detail="That document doesn't exist.")
    return {"documents": await asyncio.to_thread(library.documents, owner)}
