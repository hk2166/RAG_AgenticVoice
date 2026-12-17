"""
In-memory vector store for the currently loaded document.

The app deliberately forgets the document on restart (users pick a data
source every session), so there is no on-disk index. Swapping documents is
atomic: a search sees either the old document or the new one, never a mix.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field

import faiss
import numpy as np


class NoDocumentLoaded(RuntimeError):
    """Raised when a query arrives before any document has been ingested."""


@dataclass(frozen=True)
class Hit:
    chunk: str
    score: float


@dataclass(frozen=True)
class _Snapshot:
    index: faiss.Index
    chunks: list[str]
    meta: dict = field(default_factory=dict)


class DocumentStore:
    def __init__(self) -> None:
        self._snapshot: _Snapshot | None = None
        self._lock = threading.Lock()

    @property
    def is_loaded(self) -> bool:
        return self._snapshot is not None

    @property
    def meta(self) -> dict:
        snap = self._snapshot
        return dict(snap.meta) if snap else {}

    def replace(self, chunks: list[str], vectors: np.ndarray, meta: dict | None = None) -> None:
        if len(chunks) != len(vectors):
            raise ValueError("chunks and vectors must have the same length")
        if not chunks:
            raise ValueError("cannot index an empty document")

        vectors = np.ascontiguousarray(vectors, dtype="float32")
        faiss.normalize_L2(vectors)  # inner product on unit vectors == cosine similarity
        index = faiss.IndexFlatIP(vectors.shape[1])
        index.add(vectors)

        with self._lock:
            self._snapshot = _Snapshot(index=index, chunks=list(chunks), meta=dict(meta or {}))

    def clear(self) -> None:
        with self._lock:
            self._snapshot = None

    def search(self, query_vector: np.ndarray, k: int) -> list[Hit]:
        snap = self._snapshot  # read once so a concurrent replace() can't split this search
        if snap is None:
            raise NoDocumentLoaded("No document is loaded. Upload a PDF or paste text first.")

        query = np.ascontiguousarray(query_vector, dtype="float32").reshape(1, -1)
        faiss.normalize_L2(query)
        scores, indices = snap.index.search(query, min(k, len(snap.chunks)))

        return [
            Hit(chunk=snap.chunks[i], score=float(s))
            for s, i in zip(scores[0], indices[0])
            if i != -1
        ]


store = DocumentStore()
