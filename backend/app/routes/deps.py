"""Shared request helpers for the route modules."""

from __future__ import annotations

import re

from fastapi import Header, HTTPException, UploadFile

_SESSION_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
DEFAULT_SESSION = "default"


def session_id(x_session_id: str | None = Header(default=None)) -> str:
    """
    The browser sends a random id per tab so each visitor gets their own
    conversation history. Clients that send none (curl, scripts) share one.
    """
    if x_session_id is None:
        return DEFAULT_SESSION
    if not _SESSION_ID.match(x_session_id):
        raise HTTPException(status_code=400, detail="Invalid X-Session-Id header.")
    return x_session_id


def client_id(x_client_id: str | None = Header(default=None)) -> str:
    """
    The browser keeps one random id per browser (localStorage), so a visitor's
    documents are theirs alone and outlive a single tab or conversation.
    Clients that send none share one library.
    """
    if x_client_id is None:
        return DEFAULT_SESSION
    if not _SESSION_ID.match(x_client_id):
        raise HTTPException(status_code=400, detail="Invalid X-Client-Id header.")
    return x_client_id


async def read_upload(upload: UploadFile, max_mb: int, kind: str) -> bytes:
    """Read an upload, rejecting empty files and files over ``max_mb`` megabytes."""
    limit = max_mb * 1024 * 1024
    data = await upload.read(limit + 1)
    if not data:
        raise HTTPException(status_code=400, detail=f"Uploaded {kind} is empty.")
    if len(data) > limit:
        raise HTTPException(status_code=413, detail=f"{kind.capitalize()} is larger than {max_mb} MB.")
    return data
