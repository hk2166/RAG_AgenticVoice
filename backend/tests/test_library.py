import os
import time

import numpy as np
import pytest

from app.retrieval.library import DocumentLibrary, LibraryFull, PreparedDocument
from app.retrieval.store import NoDocumentLoaded
from tests.conftest import fake_embed_one


def _doc(*chunks: str, **meta) -> PreparedDocument:
    return PreparedDocument(
        chunks=list(chunks),
        vectors=np.stack([fake_embed_one(c) for c in chunks]),
        meta=meta,
    )


def _lib(root, **kw) -> DocumentLibrary:
    return DocumentLibrary(root, **{"max_loaded": 5, "ttl_days": 7, "max_per_owner": 10, **kw})


def _search(lib, owner, text, k=3, doc_ids=None):
    return lib.search(owner, fake_embed_one(text), k, doc_ids)


def test_add_then_search(tmp_path):
    lib = _lib(tmp_path)
    meta = lib.add("owner-one", _doc("solar panels", "wind turbines", title="Energy"))

    assert meta["title"] == "Energy" and meta["id"] and meta["created_at"]
    hit = _search(lib, "owner-one", "wind", k=1)[0]
    assert (hit.chunk, hit.document) == ("wind turbines", "Energy")


def test_documents_are_listed_newest_first(tmp_path):
    lib = _lib(tmp_path)
    lib.add("owner-one", _doc("a", title="First"))
    lib.add("owner-one", _doc("b", filename="second.pdf"))
    assert [m.get("title") or m.get("filename") for m in lib.documents("owner-one")] == ["second.pdf", "First"]


def test_search_merges_documents_by_score(tmp_path):
    lib = _lib(tmp_path)
    lib.add("owner-one", _doc("solar panels", "coal plants", title="Energy"))
    lib.add("owner-one", _doc("tomatoes need sunlight", "basil keeps pests away", title="Garden"))

    hits = _search(lib, "owner-one", "tomatoes sunlight", k=2)
    assert hits[0].document == "Garden"
    assert hits[0].score >= hits[1].score
    assert len(hits) == 2


def test_search_can_be_limited_to_some_documents(tmp_path):
    lib = _lib(tmp_path)
    energy = lib.add("owner-one", _doc("solar panels", title="Energy"))
    lib.add("owner-one", _doc("tomatoes need sunlight", title="Garden"))

    hits = _search(lib, "owner-one", "tomatoes", doc_ids=[energy["id"]])
    assert {h.document for h in hits} == {"Energy"}
    with pytest.raises(NoDocumentLoaded):
        _search(lib, "owner-one", "tomatoes", doc_ids=["0123456789ab"])


def test_owners_are_separate(tmp_path):
    lib = _lib(tmp_path)
    lib.add("owner-one", _doc("solar panels", title="One"))
    assert lib.documents("owner-two") == []
    with pytest.raises(NoDocumentLoaded):
        _search(lib, "owner-two", "solar")


def test_limit_per_owner(tmp_path):
    lib = _lib(tmp_path, max_per_owner=1)
    lib.add("owner-one", _doc("a", title="One"))
    with pytest.raises(LibraryFull):
        lib.add("owner-one", _doc("b", title="Two"))
    lib.add("owner-two", _doc("c", title="Other owner"))  # limits are per owner


def test_reloads_from_disk_after_eviction_and_restart(tmp_path):
    lib = _lib(tmp_path, max_loaded=1)
    lib.add("owner-one", _doc("solar panels", title="One"))
    lib.add("owner-two", _doc("wind turbines", title="Two"))  # evicts owner-one from memory

    assert _search(lib, "owner-one", "solar", k=1)[0].chunk == "solar panels"

    fresh = _lib(tmp_path, max_loaded=1)  # a restarted server
    assert fresh.documents("owner-two")[0]["title"] == "Two"
    assert _search(fresh, "owner-two", "wind", k=1)[0].chunk == "wind turbines"


def test_memory_only_mode_never_evicts(tmp_path):
    lib = _lib(None, max_loaded=1)
    lib.add("owner-one", _doc("solar panels", title="One"))
    lib.add("owner-one", _doc("wind turbines", title="Two"))
    assert len(lib.documents("owner-one")) == 2
    assert {h.document for h in _search(lib, "owner-one", "solar wind")} == {"One", "Two"}
    assert list(tmp_path.iterdir()) == []


def test_unreadable_document_is_dropped(tmp_path):
    lib = _lib(tmp_path)
    bad = lib.add("owner-one", _doc("solar panels", title="Bad"))
    lib.add("owner-one", _doc("wind turbines", title="Good"))
    (tmp_path / "owner-one" / bad["id"] / "vectors.npy").write_bytes(b"garbage")

    lib.reset()
    assert {h.document for h in _search(lib, "owner-one", "solar wind")} == {"Good"}
    assert [m["title"] for m in lib.documents("owner-one")] == ["Good"]


def test_prune_removes_only_stale_owners(tmp_path):
    lib = _lib(tmp_path)
    lib.add("stale-owner", _doc("old stuff", title="Old"))
    lib.add("fresh-owner", _doc("new stuff", title="New"))
    long_ago = time.time() - 8 * 86_400
    os.utime(tmp_path / "stale-owner", (long_ago, long_ago))

    assert lib.prune() == 1
    assert lib.documents("stale-owner") == []
    assert lib.documents("fresh-owner")[0]["title"] == "New"


def test_remove(tmp_path):
    lib = _lib(tmp_path)
    keep = lib.add("owner-one", _doc("solar panels", title="Keep"))
    drop = lib.add("owner-one", _doc("wind turbines", title="Drop"))

    assert lib.remove("owner-one", drop["id"]) is True
    assert lib.remove("owner-one", drop["id"]) is False
    assert lib.remove("owner-two", keep["id"]) is False
    assert [m["title"] for m in lib.documents("owner-one")] == ["Keep"]
