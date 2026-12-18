import io

import numpy as np
import pytest
from pypdf import PdfWriter

from app.ingestion.ingest import IngestionError, clean_text, ingest_pdf_bytes, ingest_text, split_text
from app.retrieval.store import DocumentStore, NoDocumentLoaded
from tests.conftest import fake_embed_one

DOC = (
    "Solar panels convert sunlight into electricity using photovoltaic cells.\n\n"
    "Wind turbines generate power from moving air and work best on open plains.\n\n"
    "Hydroelectric dams store water and release it through turbines to make power."
)


def test_clean_text_keeps_paragraphs_and_collapses_spaces():
    raw = "Title\r\n\r\n\r\n\r\nFirst   line\twith  gaps\nsecond line\x00"
    assert clean_text(raw) == "Title\n\nFirst line with gaps\nsecond line"


def test_split_text_respects_chunk_size():
    chunks = split_text(" ".join(["word"] * 2000))
    assert len(chunks) > 1
    assert all(len(c) <= 800 for c in chunks)


def test_ingest_text_prepares_chunks_and_vectors():
    doc = ingest_text(DOC, title="Energy")
    assert doc.meta["title"] == "Energy"
    assert doc.meta["chunks"] == len(doc.chunks) >= 1
    assert doc.meta["characters"] == len(clean_text(DOC))
    assert doc.vectors.shape == (len(doc.chunks), 384)


def test_ingest_rejects_blank_text():
    with pytest.raises(IngestionError):
        ingest_text("   \n\n  ")


def test_ingest_pdf_rejects_non_pdf_bytes():
    with pytest.raises(IngestionError, match="could not be read"):
        ingest_pdf_bytes(b"definitely not a pdf")


def test_ingest_pdf_without_text_explains_why():
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    with pytest.raises(IngestionError, match="scanned"):
        ingest_pdf_bytes(buf.getvalue(), "scan.pdf")


def test_store_search_ranks_by_similarity():
    s = DocumentStore()
    chunks = ["solar panels sunlight", "wind turbines air", "water dams rivers"]
    s.replace(chunks, np.stack([fake_embed_one(c) for c in chunks]))

    hits = s.search(fake_embed_one("how do wind turbines work"), k=3)
    assert hits[0].chunk == "wind turbines air"
    assert hits[0].score >= hits[1].score >= hits[2].score


def test_store_search_k_larger_than_document():
    s = DocumentStore()
    s.replace(["only chunk"], fake_embed_one("only chunk")[None, :])
    assert len(s.search(fake_embed_one("chunk"), k=12)) == 1


def test_store_requires_a_document():
    with pytest.raises(NoDocumentLoaded):
        DocumentStore().search(fake_embed_one("anything"), k=3)


def test_store_rejects_mismatched_input():
    with pytest.raises(ValueError):
        DocumentStore().replace(["a", "b"], fake_embed_one("a")[None, :])
