"""
LLM reranking of FAISS candidates.

The old reranker reordered all 12 candidates and then every one of them was
sent to the answer model, so reranking cost a model call and changed nothing
but the order. It now keeps only the ``top_n`` most relevant chunks, which
shortens the answer prompt and keeps off-topic passages out of it.
"""

from __future__ import annotations

import logging
import re

from app.config import settings
from app.llm.client import complete
from app.retrieval.store import Hit

logger = logging.getLogger(__name__)

_SYSTEM = """You rank text passages by how useful they are for answering a search query.
Reply with the passage numbers only, most relevant first, separated by commas (for example: 3, 0, 7).
Leave out passages that are irrelevant to the query."""


def parse_ranking(text: str, n_candidates: int) -> list[int]:
    """Extract unique, in-range indices from the model's reply, in order."""
    seen: set[int] = set()
    order: list[int] = []
    for token in re.findall(r"\d+", text):
        idx = int(token)
        if 0 <= idx < n_candidates and idx not in seen:
            seen.add(idx)
            order.append(idx)
    return order


async def rerank(query: str, hits: list[Hit], top_n: int) -> list[Hit]:
    """Return at most ``top_n`` hits, most relevant first. Falls back to vector-score order."""
    if len(hits) <= 1:
        return hits[:top_n]

    passages = "\n\n".join(f"[{i}] {hit.chunk}" for i, hit in enumerate(hits))
    prompt = f"<query>{query}</query>\n\n<passages>\n{passages}\n</passages>"

    try:
        reply = await complete(
            model=settings.llm_fast_model,
            system=_SYSTEM,
            messages=[{"role": "user", "content": prompt}],
            max_tokens=100,
        )
    except Exception:
        logger.warning("Rerank failed; using vector similarity order", exc_info=True)
        return hits[:top_n]

    order = parse_ranking(reply, len(hits))
    if not order:
        # Either nothing parsed, or the model judged every passage irrelevant.
        # Keep the best vector match so the answer model still sees something.
        logger.info("Reranker kept no passages; falling back to vector order")
        return hits[: min(top_n, 2)]
    return [hits[i] for i in order[:top_n]]
