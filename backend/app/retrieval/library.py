"""
Per-owner documents, kept on disk and cached in memory.

Each browser has an owner id (the ``X-Client-Id`` header), so one visitor's
uploads never mix with another's. An owner can keep several documents and ask
across all of them or a chosen few. Documents are written to
``<data_dir>/<owner>/<doc_id>/`` and survive a server restart. Each one's FAISS
index is built from those files the first time it is searched, then kept in a
small LRU cache so memory stays bounded on a small instance.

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
from dataclasses import dataclass, replace
from pathlib import Path

import numpy as np

from app.retrieval.store import DocumentStore, Hit, NoDocumentLoaded

logger = logging.getLogger(__name__)

_CHUNKS = "chunks.json"
_VECTORS = "vectors.npy"
_META = "meta.json"


class LibraryFull(ValueError):
    """The owner already has as many documents as allowed."""


def document_name(meta: dict) -> str:
    return meta.get("filename") or meta.get("title") or "Document"


@dataclass(frozen=True)
class PreparedDocument:
    """A document that has been split and embedded but not stored yet."""

    chunks: list[str]
    vectors: np.ndarray
    meta: dict


class DocumentLibrary:
    def __init__(self, root: Path | None, max_loaded: int, ttl_days: int, max_per_owner: int) -> None:
        self._root = root
        self._max_loaded = max(1, max_loaded)
        self._ttl_seconds = ttl_days * 86_400
        self._max_per_owner = max(1, max_per_owner)
        # (owner, doc_id) -> index. With no root this is the only copy, so it is never evicted.
        self._loaded: OrderedDict[tuple[str, str], DocumentStore] = OrderedDict()
        self._lock = threading.RLock()

    # ── Setup ───────────────────────────────────────────────

    def reset(self, root: Path | None = None) -> None:
        """Forget everything in memory and point at ``root`` (tests use a temp dir)."""
        with self._lock:
            self._loaded.clear()
            if root is not None:
                self._root = root

    # ── Reads ───────────────────────────────────────────────

    def documents(self, owner: str) -> list[dict]:
        """The owner's documents, newest first."""
        with self._lock:
            if self._root is None:
                metas = [store.meta for (o, _), store in self._loaded.items() if o == owner]
            else:
                metas = [m for d in self._doc_dirs(owner) if (m := _read_meta(d)) is not None]
        return sorted(metas, key=lambda m: m.get("created_at", 0), reverse=True)

    def get(self, owner: str, doc_id: str) -> DocumentStore | None:
        """One document's index, loading it from disk if needed."""
        key = (owner, doc_id)
        with self._lock:
            store = self._loaded.get(key)
            if store is not None:
                self._loaded.move_to_end(key)
                return store
            if self._root is None:
                return None

            doc_dir = self._root / owner / doc_id
            if not doc_dir.is_dir():
                return None
            try:
                store = _load_store(doc_dir)
            except (OSError, ValueError) as exc:
                logger.warning("Dropping unreadable document %s: %s", doc_dir, exc)
                shutil.rmtree(doc_dir, ignore_errors=True)
                return None
            self._remember(key, store)
            return store

    def search(
        self,
        owner: str,
        query_vector: np.ndarray,
        k: int,
        doc_ids: list[str] | None = None,
    ) -> list[Hit]:
        """The ``k`` best passages across the owner's documents (or just ``doc_ids``)."""
        metas = self.documents(owner)
        if doc_ids is not None:
            wanted = set(doc_ids)
            metas = [m for m in metas if m["id"] in wanted]
        if not metas:
            raise NoDocumentLoaded("No document is loaded. Upload a PDF or paste text first.")

        hits: list[Hit] = []
        for meta in metas:
            store = self.get(owner, meta["id"])
            if store is None:
                continue
            name = document_name(meta)
            hits.extend(replace(hit, document=name) for hit in store.search(query_vector, k))
        self._touch(owner)
        hits.sort(key=lambda h: h.score, reverse=True)
        return hits[:k]

    # ── Writes ──────────────────────────────────────────────

    def add(self, owner: str, doc: PreparedDocument) -> dict:
        """Store ``doc`` as one more of the owner's documents."""
        if len(self.documents(owner)) >= self._max_per_owner:
            raise LibraryFull(
                f"You already have {self._max_per_owner} documents. Remove one before adding another."
            )

        doc_id = uuid.uuid4().hex[:12]
        # Nanoseconds keep "newest first" exact even for two uploads in the same second.
        meta = {**doc.meta, "id": doc_id, "created_at": time.time_ns()}

        store = DocumentStore()
        store.replace(doc.chunks, doc.vectors, meta)  # validates before anything touches disk

        with self._lock:
            if self._root is not None:
                _write_atomically(self._root / owner / doc_id, doc, meta)
                self._touch(owner)
            self._remember((owner, doc_id), store)
        return meta

    def remove(self, owner: str, doc_id: str) -> bool:
        """Delete one document. Returns False if the owner had no such document."""
        with self._lock:
            found = self._loaded.pop((owner, doc_id), None) is not None
            if self._root is not None:
                doc_dir = self._root / owner / doc_id
                if doc_dir.is_dir():
                    shutil.rmtree(doc_dir, ignore_errors=True)
                    found = True
            return found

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
                for key in [k for k in self._loaded if k[0] == owner_dir.name]:
                    del self._loaded[key]
                shutil.rmtree(owner_dir, ignore_errors=True)
                removed += 1
        if removed:
            logger.info("Removed %d unused document folder(s)", removed)
        return removed

    # ── Internals ───────────────────────────────────────────

    def _doc_dirs(self, owner: str) -> list[Path]:
        owner_dir = self._root / owner if self._root is not None else None
        if owner_dir is None or not owner_dir.is_dir():
            return []
        return [d for d in owner_dir.iterdir() if d.is_dir() and not d.name.startswith(".")]

    def _remember(self, key: tuple[str, str], store: DocumentStore) -> None:
        self._loaded[key] = store
        self._loaded.move_to_end(key)
        if self._root is None:
            return  # nothing on disk to reload from, so keep everything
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


def _read_meta(doc_dir: Path) -> dict | None:
    try:
        meta = json.loads((doc_dir / _META).read_text())
    except (OSError, ValueError):
        return None
    return meta if isinstance(meta, dict) and meta.get("id") == doc_dir.name else None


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
        max_per_owner=settings.max_documents_per_user,
    )


library = _build()
