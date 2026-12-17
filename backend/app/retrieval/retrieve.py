"""
Retrieval pipeline: rewrite the question, vector search, rerank.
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


async def retrieve(question: str, history: list[Turn]) -> list[Hit]:
    # Fail fast, before spending an LLM call on the rewrite.
    if not store.is_loaded:
        raise NoDocumentLoaded("No document is loaded. Upload a PDF or paste text first.")

    query = await rewrite_query(question, history)
    logger.info("Search query: %r", query)

    # Embedding + FAISS are CPU-bound; keep them off the event loop.
    hits = await asyncio.to_thread(_vector_search, query, settings.retrieval_k)
    return await rerank(query, hits, settings.context_chunks)
