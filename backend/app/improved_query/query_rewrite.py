"""
Turn a spoken, possibly vague question into a standalone search query.

Voice questions lean on the conversation ("what about the second one?").
The rewriter now sees recent turns, so it can resolve those references;
before, it only saw the bare question and had nothing to resolve them with.
"""

from __future__ import annotations

import logging

from app.config import settings
from app.llm.client import complete
from app.llm.memory import Turn

logger = logging.getLogger(__name__)

_SYSTEM = """You rewrite a user's latest question into one standalone search query for retrieving passages from a document.

Rules:
- Keep the meaning identical. Do not answer the question.
- Resolve pronouns and vague references ("it", "the second one") using the conversation.
- Expand terse fragments into a full query.
- Reply with the search query only: no preamble, quotes, or explanation.

Examples:
Question: what about the second one   (after discussing a list of projects)
Search query: explain the second project mentioned in the document

Question: traffic project
Search query: explain the traffic management project in the document"""


def _format_history(history: list[Turn]) -> str:
    if not history:
        return "(no earlier conversation)"
    return "\n".join(f"User: {t.question}\nAssistant: {t.answer}" for t in history)


async def rewrite_query(question: str, history: list[Turn]) -> str:
    """Return a search query for ``question``. Falls back to the question itself on any error."""
    prompt = (
        f"<conversation>\n{_format_history(history)}\n</conversation>\n\n"
        f"<question>{question}</question>"
    )
    try:
        rewritten = await complete(
            model=settings.llm_fast_model,
            system=_SYSTEM,
            messages=[{"role": "user", "content": prompt}],
            max_tokens=200,
        )
    except Exception:
        logger.warning("Query rewrite failed; searching with the original question", exc_info=True)
        return question

    rewritten = rewritten.splitlines()[0].removeprefix("Search query:").strip().strip('"')
    return rewritten or question
