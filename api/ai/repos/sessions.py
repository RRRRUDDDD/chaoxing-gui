"""Agent chat sessions repository."""
from __future__ import annotations

import json
import uuid
from typing import Any, Dict, List, Optional

from api.ai.forgetting import utc_now_iso
from api.ai.repos.base import BaseRepo

_MAX_SESSION_MESSAGES = 120


def _row_to_session(r: Any, *, include_messages: bool = True) -> Dict[str, Any]:
    summary = ""
    try:
        summary = str(r["Summary"] or "")
    except (KeyError, IndexError):
        summary = ""
    summary_cursor = 0
    try:
        summary_cursor = max(0, int(r["SummaryCursor"] or 0))
    except (KeyError, IndexError, TypeError, ValueError):
        summary_cursor = 0
    entry: Dict[str, Any] = {
        "id": r["Id"],
        "title": r["Title"],
        "summary": summary,
        "summaryCursor": summary_cursor,
        "updatedAt": r["UpdatedAt"],
        "createTime": r["CreateTime"],
    }
    if include_messages:
        try:
            msgs = json.loads(r["MessagesJson"] or "[]")
            if not isinstance(msgs, list):
                msgs = []
        except Exception:
            msgs = []
        entry["messages"] = msgs
        entry["messageCount"] = len(msgs)
    else:
        try:
            entry["messageCount"] = int(r["MessageCount"] or 0)
        except (KeyError, IndexError, TypeError, ValueError):
            entry["messageCount"] = 0
    return entry


class SessionRepo(BaseRepo):
    def _ensure_summary_cursor_column(self) -> None:
        if getattr(self, "_summary_cursor_migrated", False):
            return
        with self._write() as conn:
            cols = {row["name"] for row in conn.execute("PRAGMA table_info(AgentSessions)").fetchall()}
            if "SummaryCursor" not in cols:
                conn.execute("ALTER TABLE AgentSessions ADD COLUMN SummaryCursor INTEGER NOT NULL DEFAULT 0")
        self._summary_cursor_migrated = True

    def list_agent_sessions(self, *, include_messages: bool = False) -> List[Dict[str, Any]]:
        with self._read() as conn:
            if include_messages:
                rows = conn.execute(
                    "SELECT * FROM AgentSessions ORDER BY UpdatedAt DESC LIMIT 50"
                ).fetchall()
                return [_row_to_session(r, include_messages=True) for r in rows]
            rows = conn.execute(
                """
                SELECT Id, Title, Summary, SummaryCursor, UpdatedAt, CreateTime,
                       COALESCE(json_array_length(MessagesJson), 0) AS MessageCount
                FROM AgentSessions
                ORDER BY UpdatedAt DESC
                LIMIT 50
                """
            ).fetchall()
            return [_row_to_session(r, include_messages=False) for r in rows]

    def create_agent_session(self, title: str = "新对话") -> Dict[str, Any]:
        self._ensure_summary_cursor_column()
        sid = uuid.uuid4().hex[:12]
        now = utc_now_iso()
        cleaned = str(title or "新对话").strip()[:80] or "新对话"
        with self._write() as conn:
            conn.execute(
                "INSERT INTO AgentSessions (Id, Title, MessagesJson, Summary, SummaryCursor, UpdatedAt, CreateTime) VALUES (?, ?, '[]', '', 0, ?, ?)",
                (sid, cleaned, now, now),
            )
        return {
            "id": sid,
            "title": cleaned,
            "messages": [],
            "summary": "",
            "summaryCursor": 0,
            "updatedAt": now,
            "createTime": now,
        }

    def get_agent_session(self, session_id: str) -> Optional[Dict[str, Any]]:
        with self._read() as conn:
            r = conn.execute("SELECT * FROM AgentSessions WHERE Id = ?", (str(session_id),)).fetchone()
            if not r:
                return None
            return _row_to_session(r)

    def update_agent_session(
        self,
        session_id: str,
        messages: List[Dict[str, Any]],
        title: Optional[str] = None,
        summary: Optional[str] = None,
        summary_cursor: Optional[int] = None,
    ) -> Dict[str, Any]:
        self._ensure_summary_cursor_column()
        now = utc_now_iso()
        dropped_from_storage = max(0, len(messages) - _MAX_SESSION_MESSAGES)
        trimmed = messages[-_MAX_SESSION_MESSAGES:]
        msgs_json = json.dumps(trimmed, ensure_ascii=False)
        sets = ["MessagesJson = ?", "UpdatedAt = ?"]
        params: List[Any] = [msgs_json, now]
        if title is not None:
            sets.insert(0, "Title = ?")
            params.insert(0, title.strip()[:80] or "新对话")
        if summary is not None:
            sets.append("Summary = ?")
            params.append(str(summary).strip()[:1200])
        if summary_cursor is not None:
            adjusted_cursor = max(0, min(len(trimmed), int(summary_cursor) - dropped_from_storage))
            sets.append("SummaryCursor = ?")
            params.append(adjusted_cursor)
        params.append(str(session_id))
        with self._write() as conn:
            conn.execute(f"UPDATE AgentSessions SET {', '.join(sets)} WHERE Id = ?", tuple(params))
        sess = self.get_agent_session(session_id)
        if not sess:
            raise ValueError("对话会话不存在")
        return sess

    def delete_agent_message(self, session_id: str, index: int) -> Dict[str, Any]:
        self._ensure_summary_cursor_column()
        sid = str(session_id)
        idx = int(index)
        with self._write() as conn:
            row = conn.execute("SELECT * FROM AgentSessions WHERE Id = ?", (sid,)).fetchone()
            if not row:
                raise ValueError("对话会话不存在")
            sess = _row_to_session(row, include_messages=True)
            msgs = list(sess.get("messages") or [])
            if idx < 0 or idx >= len(msgs):
                raise ValueError("消息索引越界")
            # If deleting a user message that has a direct assistant reply right after it, remove the Q&A pair together
            if msgs[idx].get("role") == "user" and idx + 1 < len(msgs) and msgs[idx + 1].get("role") == "assistant":
                removed = 2
                del msgs[idx : idx + 2]
            else:
                removed = 1
                del msgs[idx]
            cur_cursor = int(sess.get("summaryCursor") or 0)
            new_cursor = max(0, cur_cursor - removed) if idx < cur_cursor else min(cur_cursor, len(msgs))
            now = utc_now_iso()
            trimmed = msgs[-_MAX_SESSION_MESSAGES:]
            adjusted_cursor = max(0, min(len(trimmed), new_cursor))
            conn.execute(
                "UPDATE AgentSessions SET MessagesJson = ?, SummaryCursor = ?, UpdatedAt = ? WHERE Id = ?",
                (json.dumps(trimmed, ensure_ascii=False), adjusted_cursor, now, sid),
            )
            updated = conn.execute("SELECT * FROM AgentSessions WHERE Id = ?", (sid,)).fetchone()
            return _row_to_session(updated, include_messages=True)

    def rename_agent_session(self, session_id: str, title: str) -> Dict[str, Any]:
        cleaned = str(title or "").strip()[:80]
        if not cleaned:
            raise ValueError("对话标题不能为空")
        now = utc_now_iso()
        with self._write() as conn:
            cur = conn.execute(
                "UPDATE AgentSessions SET Title = ?, UpdatedAt = ? WHERE Id = ?",
                (cleaned, now, str(session_id)),
            )
            if cur.rowcount == 0:
                raise ValueError("对话会话不存在")
        sess = self.get_agent_session(session_id)
        if not sess:
            raise ValueError("对话会话不存在")
        return sess

    def clear_agent_session(self, session_id: str) -> Dict[str, Any]:
        return self.update_agent_session(session_id, [], summary="", summary_cursor=0)

    def delete_agent_session(self, session_id: str) -> None:
        with self._write() as conn:
            conn.execute("DELETE FROM AgentSessions WHERE Id = ?", (str(session_id),))
