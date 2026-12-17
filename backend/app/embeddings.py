"""
Local embeddings with fastembed (ONNX Runtime).

No PyTorch required, so it fits within Render's 512 MB free-tier RAM limit.
The ONNX model is ~30 MB and produces the same 384-dim vectors as the
sentence-transformers version.
"""

from __future__ import annotations

import threading

import numpy as np
from fastembed import TextEmbedding

EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
EMBEDDING_DIM = 384

_model: TextEmbedding | None = None
_model_lock = threading.Lock()


def _get_model() -> TextEmbedding:
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:  # another thread may have loaded it while we waited
                _model = TextEmbedding(EMBEDDING_MODEL)
    return _model


def embed_texts(texts: list[str], batch_size: int = 64) -> np.ndarray:
    """Embed many passages in batches. Returns a float32 array of shape (n, 384)."""
    if not texts:
        return np.empty((0, EMBEDDING_DIM), dtype="float32")
    vectors = list(_get_model().embed(texts, batch_size=batch_size))
    return np.asarray(vectors, dtype="float32")


def embed_query(text: str) -> np.ndarray:
    """Embed a single search query. Returns a float32 array of shape (1, 384)."""
    vectors = list(_get_model().query_embed(text))
    return np.asarray(vectors, dtype="float32")
