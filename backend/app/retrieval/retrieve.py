"""
Retrieval over one browser's documents: vector search plus rerank for one query
(``search_document``, the tool Claude calls while answering), and the older
fixed pipeline that rewrites the question first (``retrieve``).
"""

from __future__ import annotations

import asyncio
import logging

from app.config import settings
from app.embeddings import embed_query
from app.improved_query.query_rewrite import rewrite_query
from app.llm.memory import Turn
from app.query_ranker.rerank import rerank
from app.retrieval.library import library
from app.retrieval.store import Hit, NoDocumentLoaded

logger = logging.getLogger(__name__)


def _vector_search(owner: str, query: str, k: int, doc_ids: list[str] | None) -> list[Hit]:
    return library.search(owner, embed_query(query), k, doc_ids)


def _has_documents(owner: str, doc_ids: list[str] | None) -> bool:
    ids = {m["id"] for m in library.documents(owner)}
    return bool(ids if doc_ids is None else ids.intersection(doc_ids))


async def require_document(owner: str, doc_ids: list[str] | None = None) -> None:
    """Fail fast, before spending a model call, when there is nothing to search."""
    if not await asyncio.to_thread(_has_documents, owner, doc_ids):
        raise NoDocumentLoaded("No document is loaded. Upload a PDF or paste text first.")


async def search_document(query: str, owner: str, doc_ids: list[str] | None = None) -> list[Hit]:
    """The best few passages for ``query`` across the owner's chosen documents, reranked by Claude."""
    # Embedding + FAISS are CPU-bound; keep them off the event loop.
    hits = await asyncio.to_thread(_vector_search, owner, query, settings.retrieval_k, doc_ids)
    return await rerank(query, hits, settings.context_chunks)


async def retrieve(
    question: str,
    history: list[Turn],
    owner: str,
    doc_ids: list[str] | None = None,
) -> list[Hit]:
    """Passages for ``question`` from the owner's documents, or only ``doc_ids`` when given."""
    await require_document(owner, doc_ids)
    query = await rewrite_query(question, history)
    logger.info("Search query: %r", query)
    return await search_document(query, owner, doc_ids)
