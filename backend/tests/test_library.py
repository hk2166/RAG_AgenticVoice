import os
import time

import numpy as np

from app.retrieval.library import DocumentLibrary, PreparedDocument
from tests.conftest import fake_embed_one


def _doc(*chunks: str, **meta) -> PreparedDocument:
    return PreparedDocument(
        chunks=list(chunks),
        vectors=np.stack([fake_embed_one(c) for c in chunks]),
        meta=meta,
    )


def test_replace_then_get(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=5, ttl_days=7)
    meta = lib.replace("owner-one", _doc("solar panels", "wind turbines", title="Energy"))

    assert meta["title"] == "Energy" and meta["id"] and meta["created_at"]
    hits = lib.get("owner-one").search(fake_embed_one("wind"), k=1)
    assert hits[0].chunk == "wind turbines"


def test_owners_are_separate(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=5, ttl_days=7)
    lib.replace("owner-one", _doc("solar panels", title="One"))
    assert lib.get("owner-two") is None
    assert lib.meta("owner-two") is None


def test_replacing_deletes_the_old_files(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=5, ttl_days=7)
    first = lib.replace("owner-one", _doc("solar panels", title="Old"))
    second = lib.replace("owner-one", _doc("wind turbines", title="New"))

    folders = sorted(p.name for p in (tmp_path / "owner-one").iterdir())
    assert folders == [second["id"]] != [first["id"]]
    assert lib.meta("owner-one")["title"] == "New"


def test_reloads_from_disk_after_eviction_and_restart(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=1, ttl_days=7)
    lib.replace("owner-one", _doc("solar panels", title="One"))
    lib.replace("owner-two", _doc("wind turbines", title="Two"))  # evicts owner-one from memory

    assert lib.get("owner-one").search(fake_embed_one("solar"), k=1)[0].chunk == "solar panels"

    fresh = DocumentLibrary(tmp_path, max_loaded=1, ttl_days=7)  # a restarted server
    assert fresh.meta("owner-two")["title"] == "Two"
    assert fresh.get("owner-two").search(fake_embed_one("wind"), k=1)[0].chunk == "wind turbines"


def test_memory_only_mode(tmp_path):
    lib = DocumentLibrary(None, max_loaded=5, ttl_days=7)
    lib.replace("owner-one", _doc("solar panels", title="One"))
    assert lib.meta("owner-one")["title"] == "One"
    assert list(tmp_path.iterdir()) == []


def test_unreadable_document_is_dropped(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=5, ttl_days=7)
    meta = lib.replace("owner-one", _doc("solar panels", title="One"))
    (tmp_path / "owner-one" / meta["id"] / "vectors.npy").write_bytes(b"garbage")

    lib.reset()
    assert lib.get("owner-one") is None
    assert lib.meta("owner-one") is None


def test_prune_removes_only_stale_owners(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=5, ttl_days=7)
    lib.replace("stale-owner", _doc("old stuff", title="Old"))
    lib.replace("fresh-owner", _doc("new stuff", title="New"))
    long_ago = time.time() - 8 * 86_400
    os.utime(tmp_path / "stale-owner", (long_ago, long_ago))

    assert lib.prune() == 1
    assert lib.get("stale-owner") is None
    assert lib.meta("fresh-owner")["title"] == "New"


def test_remove(tmp_path):
    lib = DocumentLibrary(tmp_path, max_loaded=5, ttl_days=7)
    lib.replace("owner-one", _doc("solar panels", title="One"))
    lib.remove("owner-one")
    assert lib.get("owner-one") is None
    assert not (tmp_path / "owner-one").exists()
