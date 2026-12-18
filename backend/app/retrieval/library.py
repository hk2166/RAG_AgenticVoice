"""
Per-owner documents, kept on disk and cached in memory.

Each browser has an owner id (the ``X-Client-Id`` header), so one visitor's
upload never replaces another's. Documents are written to
``<data_dir>/<owner>/<doc_id>/`` and survive a server restart. Searches use a
FAISS index built from those files the first time an owner asks a question,
then kept in a small LRU cache so memory stays bounded on a small instance.

Disk is not guaranteed on every host (Render's free plan wipes it when the
instance sleeps). The web app keeps a copy of each source and indexes it again
when the server reports nothing loaded, so this layer only has to be a cache.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from app.retrieval.store import DocumentStore

logger = logging.getLogger(__name__)

_CHUNKS = "chunks.json"
_VECTORS = "vectors.npy"
_META = "meta.json"


@dataclass(frozen=True)
class PreparedDocument:
    """A document that has been split and embedded but not stored yet."""

    chunks: list[str]
    vectors: np.ndarray
    meta: dict


class DocumentLibrary:
    def __init__(self, root: Path | None, max_loaded: int, ttl_days: int) -> None:
        self._root = root
        self._max_loaded = max(1, max_loaded)
        self._ttl_seconds = ttl_days * 86_400
        self._loaded: OrderedDict[str, tuple[str, DocumentStore]] = OrderedDict()
        self._lock = threading.RLock()

    # ── Setup ───────────────────────────────────────────────

    def reset(self, root: Path | None = None) -> None:
        """Forget everything in memory and point at ``root`` (tests use a temp dir)."""
        with self._lock:
            self._loaded.clear()
            if root is not None:
                self._root = root

    # ── Reads ───────────────────────────────────────────────

    def get(self, owner: str) -> DocumentStore | None:
        """The owner's searchable document, loading it from disk if needed."""
        with self._lock:
            cached = self._loaded.get(owner)
            if cached is not None:
                self._loaded.move_to_end(owner)
                self._touch(owner)
                return cached[1]

            doc_dir = self._current_dir(owner)
            if doc_dir is None:
                return None
            try:
                store = _load_store(doc_dir)
            except (OSError, ValueError) as exc:
                logger.warning("Dropping unreadable document %s: %s", doc_dir, exc)
                shutil.rmtree(doc_dir, ignore_errors=True)
                return None

            self._remember(owner, doc_dir.name, store)
            self._touch(owner)
            return store

    def meta(self, owner: str) -> dict | None:
        """The owner's document details, without loading its index."""
        with self._lock:
            cached = self._loaded.get(owner)
            if cached is not None:
                return cached[1].meta
            doc_dir = self._current_dir(owner)
        if doc_dir is None:
            return None
        try:
            return json.loads((doc_dir / _META).read_text())
        except (OSError, ValueError):
            return None

    # ── Writes ──────────────────────────────────────────────

    def replace(self, owner: str, doc: PreparedDocument) -> dict:
        """Store ``doc`` as the owner's document, replacing any earlier one."""
        doc_id = uuid.uuid4().hex[:12]
        meta = {**doc.meta, "id": doc_id, "created_at": int(time.time())}

        store = DocumentStore()
        store.replace(doc.chunks, doc.vectors, meta)  # validates before anything touches disk

        with self._lock:
            if self._root is not None:
                owner_dir = self._root / owner
                _write_atomically(owner_dir / doc_id, doc, meta)
                for old in owner_dir.iterdir():
                    if old.is_dir() and old.name != doc_id:
                        shutil.rmtree(old, ignore_errors=True)
            self._remember(owner, doc_id, store)
        return meta

    def remove(self, owner: str) -> None:
        with self._lock:
            self._loaded.pop(owner, None)
            if self._root is not None:
                shutil.rmtree(self._root / owner, ignore_errors=True)

    def prune(self) -> int:
        """Delete owners nobody has used for ``ttl_days``. Returns how many went."""
        if self._root is None or not self._root.is_dir() or self._ttl_seconds <= 0:
            return 0
        cutoff = time.time() - self._ttl_seconds
        removed = 0
        with self._lock:
            for owner_dir in self._root.iterdir():
                if not owner_dir.is_dir() or owner_dir.stat().st_mtime >= cutoff:
                    continue
                self._loaded.pop(owner_dir.name, None)
                shutil.rmtree(owner_dir, ignore_errors=True)
                removed += 1
        if removed:
            logger.info("Removed %d unused document folder(s)", removed)
        return removed

    # ── Internals ───────────────────────────────────────────

    def _current_dir(self, owner: str) -> Path | None:
        if self._root is None:
            return None
        owner_dir = self._root / owner
        if not owner_dir.is_dir():
            return None
        docs = [d for d in owner_dir.iterdir() if d.is_dir() and not d.name.startswith(".")]
        return max(docs, key=lambda d: d.stat().st_mtime, default=None)

    def _remember(self, owner: str, doc_id: str, store: DocumentStore) -> None:
        self._loaded[owner] = (doc_id, store)
        self._loaded.move_to_end(owner)
        while len(self._loaded) > self._max_loaded:
            self._loaded.popitem(last=False)

    def _touch(self, owner: str) -> None:
        if self._root is None:
            return
        try:
            os.utime(self._root / owner)
        except OSError:
            pass


def _write_atomically(target: Path, doc: PreparedDocument, meta: dict) -> None:
    """Write into a hidden temp folder, then rename, so a crash never leaves half a document."""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".tmp-{target.name}"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir()
    (tmp / _CHUNKS).write_text(json.dumps(doc.chunks))
    np.save(tmp / _VECTORS, np.ascontiguousarray(doc.vectors, dtype="float32"))
    (tmp / _META).write_text(json.dumps(meta))
    os.replace(tmp, target)


def _load_store(doc_dir: Path) -> DocumentStore:
    chunks = json.loads((doc_dir / _CHUNKS).read_text())
    vectors = np.load(doc_dir / _VECTORS)
    meta = json.loads((doc_dir / _META).read_text())
    store = DocumentStore()
    store.replace(chunks, vectors, meta)
    return store


def _build() -> DocumentLibrary:
    from app.config import settings

    return DocumentLibrary(
        root=settings.data_dir,
        max_loaded=settings.max_loaded_documents,
        ttl_days=settings.document_ttl_days,
    )


library = _build()
