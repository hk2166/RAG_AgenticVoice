from __future__ import annotations

import logging

import anthropic
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from app.config import settings
from app.ingestion.ingest import IngestionError
from app.llm.client import LLMError
from app.retrieval.library import library
from app.retrieval.store import NoDocumentLoaded
from app.stt.transcribe import SpeechServiceError
from app.routes.ingest import router as ingest_router
from app.routes.stream import router as stream_router
from app.routes.voice import router as voice_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("app")

app = FastAPI(
    title="Real-Time Voice RAG Agent",
    description="Speech-to-text -> retrieval over your document -> Claude -> text-to-speech",
    version="1.1.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Transcription", "X-Response-Text"],
)


# ── Errors ──────────────────────────────────────────────────
# Every error reaches the client as {"error": "<message a person can read>"}.


def _error(status: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": message})


@app.exception_handler(HTTPException)
async def _http_error(_: Request, exc: HTTPException):
    return _error(exc.status_code, str(exc.detail))


@app.exception_handler(RequestValidationError)
async def _validation_error(_: Request, exc: RequestValidationError):
    first = exc.errors()[0] if exc.errors() else {}
    field = ".".join(str(p) for p in first.get("loc", [])[1:]) or "request"
    return _error(422, f"Invalid {field}: {first.get('msg', 'bad value')}")


@app.exception_handler(NoDocumentLoaded)
async def _no_document(_: Request, exc: NoDocumentLoaded):
    return _error(409, str(exc))


@app.exception_handler(IngestionError)
async def _ingestion_error(_: Request, exc: IngestionError):
    return _error(400, str(exc))


@app.exception_handler(SpeechServiceError)
async def _speech_error(_: Request, exc: SpeechServiceError):
    return _error(502, str(exc))


@app.exception_handler(LLMError)
async def _llm_error(_: Request, exc: LLMError):
    return _error(502, str(exc))


@app.exception_handler(anthropic.APIError)
async def _anthropic_error(_: Request, exc: anthropic.APIError):
    logger.error("Claude API error: %s", exc)
    if isinstance(exc, anthropic.AuthenticationError):
        return _error(500, "The server's Anthropic API key is missing or invalid.")
    if isinstance(exc, anthropic.RateLimitError):
        return _error(429, "The language model is rate limited. Please try again shortly.")
    return _error(502, "The language model is unavailable right now. Please try again.")


@app.exception_handler(Exception)
async def _unexpected_error(_: Request, exc: Exception):
    # Still a JSON body, so the UI shows a message instead of failing to parse "Internal Server Error".
    logger.exception("Unhandled error", exc_info=exc)
    return _error(500, "Something went wrong on the server. Check the server logs for details.")


if not settings.anthropic_api_key:
    logger.warning("ANTHROPIC_API_KEY is not set; questions will fail unless another Claude credential is configured")
if not (settings.gemini_api_key or settings.groq_api_key):
    logger.warning("Neither GEMINI_API_KEY nor GROQ_API_KEY is set; voice input will not work")


# ── Routes ──────────────────────────────────────────────────

app.include_router(voice_router, tags=["Voice"])
app.include_router(stream_router, tags=["Voice"])
app.include_router(ingest_router, tags=["Ingest"])


@app.get("/api/health")
def health_check():
    return {"status": "ok"}


if settings.data_dir is None:
    logger.info("DATA_DIR is empty; documents are kept in memory only")
else:
    logger.info("Saving documents under %s", settings.data_dir)
    library.prune()


# The built web app (web/dist). Mounted last so it never shadows an API route.
# The path is absolute, so the server can be started from any working directory.
if settings.frontend_dir.is_dir():
    app.mount("/", StaticFiles(directory=settings.frontend_dir, html=True), name="frontend")
else:
    logger.warning(
        "Web app build not found at %s; serving the API only. Run `npm run build` in web/.",
        settings.frontend_dir,
    )
