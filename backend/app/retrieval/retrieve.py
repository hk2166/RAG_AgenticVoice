"""
Retrieval: vector search plus rerank for one query (``search_document``, the
tool Claude calls while answering), and the older fixed pipeline that rewrites
the question first (``retrieve``).
"""

from __future__ import annotations

import asyncio
import logging

from app.config import settings
from app.embeddings import embed_query
from app.improved_query.query_rewrite import rewrite_query
from app.llm.memory import Turn
from app.query_ranker.rerank import rerank
from app.retrieval.store import Hit, NoDocumentLoaded, store

logger = logging.getLogger(__name__)


def _vector_search(query: str, k: int) -> list[Hit]:
    return store.search(embed_query(query), k)


def require_document() -> None:
    """Fail fast, before spending a model call, when there is nothing to search."""
    if not store.is_loaded:
        raise NoDocumentLoaded("No document is loaded. Upload a PDF or paste text first.")


async def search_document(query: str) -> list[Hit]:
    """The best few passages for ``query``: FAISS candidates, reranked by Claude."""
    # Embedding + FAISS are CPU-bound; keep them off the event loop.
    hits = await asyncio.to_thread(_vector_search, query, settings.retrieval_k)
    return await rerank(query, hits, settings.context_chunks)


async def retrieve(question: str, history: list[Turn]) -> list[Hit]:
    require_document()
    query = await rewrite_query(question, history)
    logger.info("Search query: %r", query)
    return await search_document(query)
