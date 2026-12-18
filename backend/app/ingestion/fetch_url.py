"""
Fetch a document from a link someone pasted, without letting that link reach
into the server's own network (SSRF).

Every hop is checked the same way:
- only http and https, no credentials in the URL;
- the host name is resolved here and *every* address it resolves to must be
  public: private, loopback, link-local, reserved and multicast are refused;
- the connection goes to the address that was checked (the URL is rewritten to
  that IP, with the original Host header and TLS server name), so the name
  can't resolve to something else between the check and the request;
- redirects are followed by hand, at most ``MAX_REDIRECTS`` times, and each
  new location goes through the same checks.

The body is read with a size cap and the whole fetch has a time limit.
"""

from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
from dataclasses import dataclass
from posixpath import basename
from urllib.parse import unquote

import httpx
from bs4 import BeautifulSoup, NavigableString

from app.config import settings
from app.ingestion.ingest import IngestionError

MAX_REDIRECTS = 5
TOTAL_SECONDS = 30.0
_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
_DEFAULT_PORTS = {"http": 80, "https": 443}


class URLFetchError(IngestionError):
    """The link could not be fetched, or isn't allowed."""


@dataclass(frozen=True)
class FetchedPage:
    url: str
    content_type: str
    charset: str | None
    body: bytes


@dataclass(frozen=True)
class ExtractedDocument:
    title: str
    text: str | None = None  # set for web pages and plain text
    pdf: bytes | None = None  # set for PDFs


# ── URL and address checks ───────────────────────────────────


def check_url(url: str) -> httpx.URL:
    """Parse ``url`` and refuse anything but a plain http(s) link to a named host."""
    try:
        parsed = httpx.URL(url.strip())
    except (httpx.InvalidURL, TypeError, ValueError) as exc:
        raise URLFetchError("That doesn't look like a valid link.") from exc
    if parsed.scheme not in _DEFAULT_PORTS:
        raise URLFetchError("Only http:// and https:// links are supported.")
    if not parsed.host:
        raise URLFetchError("That link has no website in it.")
    if parsed.userinfo:
        raise URLFetchError("Links with a username or password in them aren't supported.")
    return parsed


def is_public_address(address: str) -> bool:
    """True only for globally routable unicast addresses."""
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        # IPv4 tucked inside IPv6 (::ffff:10.0.0.1, 2002:0a00:0001::) is judged as IPv4.
        embedded = ip.ipv4_mapped or ip.sixtofour
        if embedded is not None:
            ip = embedded
        elif ip.teredo is not None:
            return False
    return ip.is_global and not (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


async def _resolve(host: str, port: int) -> list[str]:
    """Every address ``host`` resolves to. Replaced in tests."""
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return list(dict.fromkeys(str(info[4][0]) for info in infos))


async def public_addresses(host: str, port: int) -> list[str]:
    """Resolve ``host`` and return its addresses, refusing it if any one is not public."""
    try:
        ipaddress.ip_address(host)
        addresses = [host]
    except ValueError:
        try:
            addresses = await _resolve(host, port)
        except (socket.gaierror, UnicodeError) as exc:
            raise URLFetchError(f"Couldn't find the website {host}.") from exc

    if not addresses:
        raise URLFetchError(f"Couldn't find the website {host}.")
    if not all(is_public_address(a) for a in addresses):
        raise URLFetchError("That link points to a private or local network address, which isn't allowed.")
    return addresses


# ── Fetching ─────────────────────────────────────────────────


def _client() -> httpx.AsyncClient:
    """The HTTP client for one fetch. Replaced in tests."""
    return httpx.AsyncClient(
        timeout=_TIMEOUT,
        follow_redirects=False,
        trust_env=False,  # a proxy from the environment would undo the address pinning
        headers={"User-Agent": settings.fetch_user_agent, "Accept": "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.5"},
    )


def _pinned_request(client: httpx.AsyncClient, url: httpx.URL, address: str) -> httpx.Request:
    """A request for ``url`` that connects to ``address`` while still naming the real host."""
    host = url.raw_host.decode("ascii")
    request = client.build_request(
        "GET",
        url.copy_with(host=address),
        headers={"Host": url.netloc.decode("ascii")},
    )
    if url.scheme == "https" and address != host:
        request.extensions["sni_hostname"] = host
    return request


async def _read_capped(response: httpx.Response, max_bytes: int) -> bytes:
    too_big = URLFetchError(f"That page is larger than {max_bytes // (1024 * 1024) or 1} MB.")
    declared = response.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > max_bytes:
        raise too_big
    body = bytearray()
    async for chunk in response.aiter_bytes():
        body.extend(chunk)
        if len(body) > max_bytes:
            raise too_big
    return bytes(body)


async def _fetch(url: str, max_bytes: int) -> FetchedPage:
    current = check_url(url)
    async with _client() as client:
        for _ in range(MAX_REDIRECTS + 1):
            port = current.port or _DEFAULT_PORTS[current.scheme]
            addresses = await public_addresses(current.host, port)
            try:
                response = await client.send(_pinned_request(client, current, addresses[0]), stream=True)
            except httpx.TimeoutException as exc:
                raise URLFetchError("The website took too long to respond.") from exc
            except httpx.HTTPError as exc:
                raise URLFetchError(f"Couldn't load that link from {current.host}.") from exc

            try:
                if response.is_redirect:
                    current = check_url(str(current.join(response.headers["location"])))
                    continue
                if response.status_code >= 400:
                    raise URLFetchError(f"The website answered with an error ({response.status_code}).")
                body = await _read_capped(response, max_bytes)
                content_type = response.headers.get("content-type", "").split(";")[0].strip().lower()
                return FetchedPage(
                    url=str(current),
                    content_type=content_type,
                    charset=response.charset_encoding,
                    body=body,
                )
            except httpx.TimeoutException as exc:
                raise URLFetchError("The website took too long to send the page.") from exc
            except httpx.HTTPError as exc:
                raise URLFetchError(f"Couldn't load that link from {current.host}.") from exc
            finally:
                await response.aclose()

    raise URLFetchError("That link redirects too many times.")


async def fetch_url(url: str, max_bytes: int) -> FetchedPage:
    """Fetch ``url`` safely. Raises ``URLFetchError`` with a message a person can read."""
    try:
        return await asyncio.wait_for(_fetch(url, max_bytes), timeout=TOTAL_SECONDS)
    except asyncio.TimeoutError as exc:
        raise URLFetchError("The website took too long to send the page.") from exc


# ── Turning the response into text ───────────────────────────

_DROP_TAGS = [
    "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object",
    "form", "button", "select", "nav", "header", "footer", "aside", "head",
]  # fmt: skip
_BLOCK_TAGS = [
    "p", "div", "section", "article", "main", "h1", "h2", "h3", "h4", "h5", "h6",
    "li", "ul", "ol", "dl", "dt", "dd", "table", "tr", "blockquote", "pre",
    "figure", "figcaption", "hr", "address",
]  # fmt: skip
_SPACE = re.compile(r"\s+")


def _page_title(soup: BeautifulSoup) -> str | None:
    og = soup.find("meta", attrs={"property": "og:title"})
    if og and isinstance(og.get("content"), str) and og["content"].strip():
        return og["content"].strip()
    if soup.title and soup.title.string and soup.title.string.strip():
        return soup.title.string.strip()
    heading = soup.find("h1")
    if heading is None:
        return None
    return heading.get_text(" ", strip=True) or None


def html_to_text(html: bytes | str, charset: str | None = None) -> tuple[str, str | None]:
    """Readable text and the title of an HTML page. Navigation, scripts and forms are dropped."""
    if isinstance(html, bytes):
        soup = BeautifulSoup(html, "html.parser", from_encoding=charset)
    else:
        soup = BeautifulSoup(html, "html.parser")
    title = _page_title(soup)

    for tag in soup.find_all(_DROP_TAGS):
        tag.decompose()

    # Prefer the main content when the page marks it, unless it's suspiciously short.
    root = soup.body or soup
    for candidate in (soup.find("article"), soup.find("main")):
        if candidate and len(candidate.get_text(strip=True)) >= 200:
            root = candidate
            break

    # HTML whitespace rules: runs of whitespace are one space, except inside <pre>.
    for string in root.find_all(string=True):
        if type(string) is NavigableString and not string.find_parent("pre"):
            string.replace_with(_SPACE.sub(" ", str(string)))
    for br in root.find_all("br"):
        br.replace_with("\n")
    for block in root.find_all(_BLOCK_TAGS):
        block.insert_before("\n\n")
        block.insert_after("\n\n")

    return root.get_text(), title


def _decode(body: bytes, charset: str | None) -> str:
    try:
        return body.decode(charset or "utf-8", errors="replace")
    except LookupError:
        return body.decode("utf-8", errors="replace")


def _fallback_title(url: str) -> str:
    parsed = httpx.URL(url)
    path = unquote(parsed.path).rstrip("/")
    return f"{parsed.host}{path}" if path else parsed.host


def extract_document(page: FetchedPage) -> ExtractedDocument:
    """Decide what the response is (PDF, web page or plain text) and pull out its content."""
    head = page.body[:1024].lstrip().lower()

    if page.content_type == "application/pdf" or page.body.startswith(b"%PDF-"):
        name = basename(unquote(httpx.URL(page.url).path)) or "document.pdf"
        if not name.lower().endswith(".pdf"):
            name += ".pdf"
        return ExtractedDocument(title=name[:200], pdf=page.body)

    if page.content_type in ("text/html", "application/xhtml+xml") or (
        not page.content_type and (head.startswith(b"<!doctype html") or b"<html" in head)
    ):
        text, title = html_to_text(page.body, page.charset)
        return ExtractedDocument(title=(title or _fallback_title(page.url))[:200], text=text)

    if page.content_type.startswith("text/") or not page.content_type:
        return ExtractedDocument(title=_fallback_title(page.url)[:200], text=_decode(page.body, page.charset))

    raise URLFetchError(f"That link isn't a web page, text or a PDF (it's {page.content_type}).")
