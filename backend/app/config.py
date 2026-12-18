"""
Central configuration.

Every tunable lives here and can be overridden with an environment variable
(or a line in ``backend/.env``). Nothing else in the app reads ``os.environ``.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

_BACKEND_DIR = Path(__file__).resolve().parent.parent
_REPO_DIR = _BACKEND_DIR.parent

load_dotenv(_BACKEND_DIR / ".env")


def _env_str(name: str, default: str) -> str:
    value = os.getenv(name)
    return value.strip() if value and value.strip() else default


def _env_list(name: str, default: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in _env_str(name, default).split(",") if item.strip())


def _env_int(name: str, default: int) -> int:
    value = os.getenv(name)
    if value is None or not value.strip():
        return default
    try:
        return int(value)
    except ValueError as exc:
        raise ValueError(f"Environment variable {name} must be an integer, got {value!r}") from exc


def _optional_path(value: str) -> Path | None:
    """An empty value (``DATA_DIR=``) turns the feature off."""
    return Path(value).expanduser().resolve() if value.strip() else None


@dataclass(frozen=True)
class Settings:
    # ── Credentials ──────────────────────────────────────────
    anthropic_api_key: str | None
    gemini_api_key: str | None
    groq_api_key: str | None

    # ── Models ───────────────────────────────────────────────
    # Model that writes the spoken answer.
    llm_model: str
    # Model for the small helper calls (rerank, and query rewrite in retrieve()).
    # They sit on the critical path of every search, so a faster model here cuts latency.
    llm_fast_model: str
    stt_model: str  # default speech-to-text model; browsers may pick another from stt_models
    stt_models: tuple[str, ...]  # Gemini models offered in the app's settings
    groq_stt_model: str
    tts_voice: str

    # ── Retrieval ────────────────────────────────────────────
    chunk_size: int
    chunk_overlap: int
    retrieval_k: int  # candidates pulled from FAISS
    context_chunks: int  # chunks kept after reranking and sent to the LLM
    max_searches: int  # document searches Claude may run for one question
    history_turns: int  # question/answer pairs remembered per session

    # ── Limits ───────────────────────────────────────────────
    max_upload_mb: int
    max_audio_mb: int
    max_sessions: int
    max_loaded_documents: int  # document indexes kept in memory; the rest wait on disk
    max_documents_per_user: int
    document_ttl_days: int  # documents unused this long are deleted (0 keeps them forever)

    # ── Fetching links (/ingest/url) ─────────────────────────
    # Some sites (Wikipedia, for one) refuse requests whose User-Agent has no
    # contact URL or email. Set this to include one for your deployment.
    fetch_user_agent: str

    # ── Paths ────────────────────────────────────────────────
    frontend_dir: Path
    data_dir: Path | None  # where uploaded documents are saved; None keeps them in memory only


def load_settings() -> Settings:
    llm_model = _env_str("LLM_MODEL", "claude-opus-4-8")
    settings = Settings(
        anthropic_api_key=os.getenv("ANTHROPIC_API_KEY") or None,
        gemini_api_key=os.getenv("GEMINI_API_KEY") or None,
        groq_api_key=os.getenv("GROQ_API_KEY") or None,
        llm_model=llm_model,
        llm_fast_model=_env_str("LLM_FAST_MODEL", llm_model),
        stt_model=_env_str("STT_MODEL", "gemini-3.5-flash-lite"),
        stt_models=_env_list("STT_MODELS", "gemini-3.5-flash-lite,gemini-3.1-flash-lite"),
        groq_stt_model=_env_str("GROQ_STT_MODEL", "whisper-large-v3"),
        tts_voice=_env_str("TTS_VOICE", "en-IN-NeerjaNeural"),
        chunk_size=_env_int("CHUNK_SIZE", 800),
        chunk_overlap=_env_int("CHUNK_OVERLAP", 120),
        retrieval_k=_env_int("RETRIEVAL_K", 12),
        context_chunks=_env_int("CONTEXT_CHUNKS", 5),
        max_searches=_env_int("MAX_SEARCHES", 4),
        history_turns=_env_int("HISTORY_TURNS", 3),
        max_upload_mb=_env_int("MAX_UPLOAD_MB", 20),
        max_audio_mb=_env_int("MAX_AUDIO_MB", 10),
        max_sessions=_env_int("MAX_SESSIONS", 500),
        max_loaded_documents=_env_int("MAX_LOADED_DOCUMENTS", 20),
        max_documents_per_user=_env_int("MAX_DOCUMENTS_PER_USER", 10),
        document_ttl_days=_env_int("DOCUMENT_TTL_DAYS", 14),
        fetch_user_agent=_env_str("FETCH_USER_AGENT", "Mozilla/5.0 (compatible; VoiceRAG/1.1)"),
        frontend_dir=Path(_env_str("FRONTEND_DIR", str(_REPO_DIR / "web" / "dist"))),
        data_dir=_optional_path(os.getenv("DATA_DIR", str(_BACKEND_DIR / "data"))),
    )
    if settings.chunk_overlap >= settings.chunk_size:
        raise ValueError("CHUNK_OVERLAP must be smaller than CHUNK_SIZE")
    if settings.max_searches < 1:
        raise ValueError("MAX_SEARCHES must be at least 1")
    if settings.context_chunks > settings.retrieval_k:
        raise ValueError("CONTEXT_CHUNKS cannot exceed RETRIEVAL_K")
    return settings


settings = load_settings()
