"""
/ingest/url and its SSRF guard. No network: DNS and HTTP are both faked.
"""

import asyncio
import io

import httpx
import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter

from app.ingestion import fetch_url as fetch_module
from app.ingestion.fetch_url import (
    URLFetchError,
    check_url,
    extract_document,
    fetch_url,
    html_to_text,
    is_public_address,
)
from app.main import app

ARTICLE = """<!doctype html>
<html><head><title>Solar Notes</title><script>alert("x")</script><style>p{}</style></head>
<body>
  <nav>Home | About | Contact</nav>
  <article>
    <h1>Solar power at home</h1>
    <p>Rooftop panels   produce most of their energy around midday, when the sun is highest.</p>
    <p>A home battery stores the surplus so it can be used in the evening.<br>Most last ten years.</p>
  </article>
  <footer>Copyright 2026</footer>
</body></html>"""

PUBLIC = "93.184.216.34"


class FakeWeb:
    """DNS answers and HTTP handlers, keyed by host name."""

    def __init__(self) -> None:
        self.dns: dict[str, list[str]] = {}
        self.pages: dict[str, httpx.Response | callable] = {}
        self.requests: list[httpx.Request] = []

    def site(self, host: str, response, addresses=(PUBLIC,)) -> None:
        self.dns[host] = list(addresses)
        self.pages[host] = response

    async def resolve(self, host: str, port: int) -> list[str]:
        if host not in self.dns:
            raise fetch_module.socket.gaierror("not found")
        return self.dns[host]

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        host = request.headers["host"].split(":")[0]
        page = self.pages[host]
        return page(request) if callable(page) else page


@pytest.fixture
def web(monkeypatch) -> FakeWeb:
    fake = FakeWeb()
    monkeypatch.setattr(fetch_module, "_resolve", fake.resolve)
    real_client = fetch_module._client

    def client():
        c = real_client()
        c._transport = httpx.MockTransport(fake.handle)
        return c

    monkeypatch.setattr(fetch_module, "_client", client)
    return fake


@pytest.fixture
def client():
    return TestClient(app)


def html(body: str, **kwargs) -> httpx.Response:
    return httpx.Response(200, headers={"content-type": "text/html; charset=utf-8"}, text=body, **kwargs)


def redirect(location: str, status: int = 302) -> httpx.Response:
    return httpx.Response(status, headers={"location": location})


def fetch(url: str, max_bytes: int = 1_000_000):
    return asyncio.run(fetch_url(url, max_bytes))


# ── Address checks ───────────────────────────────────────────


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.3.4",
        "192.168.1.1",
        "169.254.169.254",  # cloud metadata
        "100.64.0.1",  # carrier-grade NAT
        "0.0.0.0",
        "224.0.0.1",
        "240.0.0.1",
        "::1",
        "::",
        "fe80::1",
        "fc00::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "2002:7f00:1::",  # 6to4 wrapping 127.0.0.1
        "not-an-ip",
    ],
)
def test_non_public_addresses_are_refused(address):
    assert is_public_address(address) is False


@pytest.mark.parametrize("address", ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"])
def test_public_addresses_are_allowed(address):
    assert is_public_address(address) is True


@pytest.mark.parametrize(
    "url",
    ["ftp://example.com/a.pdf", "file:///etc/passwd", "javascript:alert(1)", "example.com/page", "gopher://x"],
)
def test_wrong_schemes_are_refused(url):
    with pytest.raises(URLFetchError, match="http"):
        check_url(url)


def test_credentials_in_the_link_are_refused():
    with pytest.raises(URLFetchError, match="password"):
        check_url("https://user:pw@example.com/")


# ── Fetching ─────────────────────────────────────────────────


def test_fetches_a_public_page_pinned_to_the_checked_address(web):
    web.site("example.com", html(ARTICLE))
    page = fetch("https://example.com/solar")

    assert page.content_type == "text/html"
    assert b"Rooftop panels" in page.body
    sent = web.requests[0]
    assert sent.url.host == PUBLIC  # connected to the address that was checked
    assert sent.headers["host"] == "example.com"  # but still asked for the real site
    assert sent.extensions["sni_hostname"] == "example.com"


def test_private_ip_literal_is_refused(web):
    with pytest.raises(URLFetchError, match="private or local"):
        fetch("http://127.0.0.1:8000/api/document")
    with pytest.raises(URLFetchError, match="private or local"):
        fetch("http://[::1]/")
    assert web.requests == []


def test_host_resolving_to_a_private_address_is_refused(web):
    web.site("internal.example", html(ARTICLE), addresses=["10.1.2.3"])
    with pytest.raises(URLFetchError, match="private or local"):
        fetch("https://internal.example/")
    assert web.requests == []


def test_every_resolved_address_must_be_public(web):
    web.site("mixed.example", html(ARTICLE), addresses=[PUBLIC, "192.168.0.10"])
    with pytest.raises(URLFetchError, match="private or local"):
        fetch("https://mixed.example/")
    assert web.requests == []


def test_unknown_host(web):
    with pytest.raises(URLFetchError, match="Couldn't find"):
        fetch("https://nowhere.example/")


def test_redirect_to_a_private_host_is_refused(web):
    web.site("example.com", redirect("http://metadata.internal/latest/meta-data/"))
    web.site("metadata.internal", html("secret"), addresses=["169.254.169.254"])
    with pytest.raises(URLFetchError, match="private or local"):
        fetch("https://example.com/")
    assert [r.headers["host"] for r in web.requests] == ["example.com"]


def test_redirect_to_a_private_ip_literal_is_refused(web):
    web.site("example.com", redirect("http://10.0.0.1/admin", status=301))
    with pytest.raises(URLFetchError, match="private or local"):
        fetch("https://example.com/")


def test_redirect_to_another_scheme_is_refused(web):
    web.site("example.com", redirect("file:///etc/passwd"))
    with pytest.raises(URLFetchError, match="http"):
        fetch("https://example.com/")


def test_relative_redirects_are_followed(web):
    def site(request: httpx.Request) -> httpx.Response:
        return html(ARTICLE) if request.url.path == "/final" else redirect("/final", status=308)

    web.site("example.com", site)
    page = fetch("https://example.com/start")
    assert page.url == "https://example.com/final"
    assert len(web.requests) == 2


def test_redirect_loops_stop(web):
    web.site("example.com", redirect("/again"))
    with pytest.raises(URLFetchError, match="too many"):
        fetch("https://example.com/")
    assert len(web.requests) == fetch_module.MAX_REDIRECTS + 1


def test_oversized_body_is_refused(web):
    web.site("example.com", httpx.Response(200, headers={"content-type": "text/plain"}, content=b"x" * 2000))
    with pytest.raises(URLFetchError, match="larger than"):
        fetch("https://example.com/big.txt", max_bytes=1000)


def test_oversized_body_without_content_length_is_refused(web):
    async def stream():
        for _ in range(10):
            yield b"y" * 500

    web.site("example.com", httpx.Response(200, headers={"content-type": "text/plain"}, content=stream()))
    with pytest.raises(URLFetchError, match="larger than"):
        fetch("https://example.com/stream.txt", max_bytes=1000)


def test_http_errors_are_reported(web):
    web.site("example.com", httpx.Response(404))
    with pytest.raises(URLFetchError, match="404"):
        fetch("https://example.com/missing")


def test_slow_sites_time_out(web):
    def slow(request):
        raise httpx.ReadTimeout("slow", request=request)

    web.site("example.com", slow)
    with pytest.raises(URLFetchError, match="too long"):
        fetch("https://example.com/")


# ── Extraction ───────────────────────────────────────────────


def test_html_extraction_keeps_the_article_and_drops_the_rest():
    text, title = html_to_text(ARTICLE)
    assert title == "Solar Notes"
    assert "Rooftop panels produce most of their energy" in text  # whitespace collapsed
    assert "alert" not in text and "Home | About" not in text and "Copyright" not in text
    assert "evening.\nMost last" in text  # <br> is a line break


def test_extract_detects_pdf_by_content():
    page = fetch_module.FetchedPage(
        url="https://example.com/files/report", content_type="application/octet-stream", charset=None, body=b"%PDF-1.7"
    )
    doc = extract_document(page)
    assert doc.pdf == b"%PDF-1.7" and doc.title == "report.pdf"


def test_extract_refuses_images():
    page = fetch_module.FetchedPage(url="https://example.com/a.png", content_type="image/png", charset=None, body=b"x")
    with pytest.raises(URLFetchError, match="image/png"):
        extract_document(page)


# ── The endpoint ─────────────────────────────────────────────


def test_ingest_url_indexes_a_web_page(client, web):
    web.site("example.com", html(ARTICLE))
    res = client.post("/ingest/url", json={"url": "https://example.com/solar"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["title"] == "Solar Notes"
    assert body["url"] == "https://example.com/solar"
    assert body["chunks"] >= 1
    assert "summary" in body

    status = client.get("/api/document").json()
    assert status["loaded"] is True and status["url"] == "https://example.com/solar"


def test_ingest_url_indexes_a_pdf(client, web):
    buf = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.write(buf)
    web.site("example.com", httpx.Response(200, headers={"content-type": "application/pdf"}, content=buf.getvalue()))

    res = client.post("/ingest/url", json={"url": "https://example.com/scan.pdf"})
    # A blank page has no text, which proves the PDF path ran: same message as an upload.
    assert res.status_code == 400
    assert "No text could be extracted" in res.json()["error"]


def test_ingest_url_refuses_private_addresses(client, web):
    web.dns["localhost"] = ["127.0.0.1", "::1"]
    res = client.post("/ingest/url", json={"url": "http://localhost:8000/api/health"})
    assert res.status_code == 400
    assert "private or local" in res.json()["error"]

    res = client.post("/ingest/url", json={"url": "http://169.254.169.254/latest/meta-data/"})
    assert res.status_code == 400
    assert "private or local" in res.json()["error"]
    assert client.get("/api/document").json()["loaded"] is False


def test_ingest_url_refuses_pages_without_text(client, web):
    web.site("example.com", html("<html><body><nav>menu</nav><p>Hi.</p></body></html>"))
    res = client.post("/ingest/url", json={"url": "https://example.com/"})
    assert res.status_code == 400
    assert "too little readable text" in res.json()["error"]


def test_ingest_url_rejects_bad_scheme(client, web):
    res = client.post("/ingest/url", json={"url": "file:///etc/passwd"})
    assert res.status_code == 400
    assert res.json() == {"error": "Only http:// and https:// links are supported."}
