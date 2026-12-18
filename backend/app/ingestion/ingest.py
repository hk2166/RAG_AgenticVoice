"""
Document ingestion: extract text, split it into chunks, and embed.

PDF and pasted text share one pipeline (``_prepare``). The result is handed to
``app.retrieval.library``, which stores it for the owner who uploaded it.

Callers may pass ``describe``: given the cleaned text, it starts work (the
document overview) and returns a Future. The work runs while the chunks are
embedded, and its result is merged into the document's meta.
"""

from __future__ import annotations

import io
import logging
import re
import time
from collections.abc import Callable
from concurrent.futures import Future

from langchain_text_splitters import RecursiveCharacterTextSplitter
from pypdf import PdfReader
from pypdf.errors import PdfReadError

from app.config import settings
from app.embeddings import embed_texts
from app.retrieval.library import PreparedDocument

logger = logging.getLogger(__name__)


class IngestionError(ValueError):
    """The input could not be turned into a searchable document."""


_INLINE_SPACE = re.compile(r"[ \t\f\v]+")
_EXTRA_NEWLINES = re.compile(r"\n{3,}")


def clean_text(text: str) -> str:
    """
    Normalise whitespace but keep paragraph breaks.

    The splitter cuts on blank lines first, then single newlines, then spaces.
    Collapsing everything into one line (as the old code did) threw that
    structure away and produced chunks that started mid-sentence.
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    lines = [_INLINE_SPACE.sub(" ", line).strip() for line in text.split("\n")]
    return _EXTRA_NEWLINES.sub("\n\n", "\n".join(lines)).strip()


def split_text(text: str) -> list[str]:
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=settings.chunk_size,
        chunk_overlap=settings.chunk_overlap,
    )
    return [c.strip() for c in splitter.split_text(text) if c.strip()]


Describe = Callable[[str], "Future[dict]"]


def _prepare(text: str, meta: dict, describe: Describe | None = None) -> PreparedDocument:
    text = clean_text(text)
    if not text:
        raise IngestionError("No readable text was found in this document.")

    started = time.perf_counter()
    pending = describe(text) if describe else None
    try:
        chunks = split_text(text)
        vectors = embed_texts(chunks)
    except BaseException:
        if pending is not None:
            pending.cancel()
        raise
    if pending is not None:
        try:
            meta = {**meta, **pending.result()}
        except Exception:
            logger.warning("Document overview failed; indexing without it", exc_info=True)

    logger.info(
        "Embedded %s: %d characters, %d chunks in %.1fs",
        meta.get("filename") or meta.get("title"),
        len(text),
        len(chunks),
        time.perf_counter() - started,
    )
    return PreparedDocument(
        chunks=chunks,
        vectors=vectors,
        meta={**meta, "characters": len(text), "chunks": len(chunks)},
    )


def _source(meta: dict, url: str | None) -> dict:
    """Remember the link a document came from, when it came from one."""
    return {**meta, "url": url} if url else meta


def ingest_pdf_bytes(
    pdf_bytes: bytes,
    filename: str = "document.pdf",
    describe: Describe | None = None,
    url: str | None = None,
) -> PreparedDocument:
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes))
        pages = [page.extract_text() or "" for page in reader.pages]
    except (PdfReadError, ValueError, KeyError) as exc:
        raise IngestionError("This file could not be read as a PDF.") from exc

    text = "\n\n".join(pages)
    if not text.strip():
        raise IngestionError(
            "No text could be extracted. The PDF may be scanned images; try pasting the text instead."
        )
    return _prepare(text, _source({"filename": filename, "pages": len(pages)}, url), describe)


def ingest_text(
    text: str,
    title: str = "Pasted Text",
    describe: Describe | None = None,
    url: str | None = None,
) -> PreparedDocument:
    return _prepare(text, _source({"title": title}, url), describe)
