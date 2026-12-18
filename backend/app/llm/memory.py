"""
Per-session conversation memory.

The old code kept one global history list, so every visitor to a deployed
instance shared (and could read) everyone else's last few questions. History
is now keyed by a session id the browser generates, bounded in turns per
session and in total sessions (least recently used are dropped first).
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from dataclasses import dataclass


@dataclass(frozen=True)
class Turn:
    question: str
    answer: str


class ConversationStore:
    def __init__(self, max_turns: int, max_sessions: int) -> None:
        self._max_turns = max_turns
        self._max_sessions = max_sessions
        self._sessions: OrderedDict[str, list[Turn]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, session_id: str) -> list[Turn]:
        with self._lock:
            turns = self._sessions.get(session_id)
            if turns is None:
                return []
            self._sessions.move_to_end(session_id)
            return list(turns)

    def add(self, session_id: str, question: str, answer: str) -> None:
        if self._max_turns <= 0:
            return
        with self._lock:
            turns = self._sessions.setdefault(session_id, [])
            turns.append(Turn(question, answer))
            del turns[: -self._max_turns]
            self._sessions.move_to_end(session_id)
            while len(self._sessions) > self._max_sessions:
                self._sessions.popitem(last=False)

    def forget(self, session_id: str) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()
