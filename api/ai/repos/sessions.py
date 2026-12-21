"""Agent chat sessions repository."""
from __future__ import annotations

import json
import uuid
from typing import Any, Dict, List, Optional

from api.ai.forgetting import utc_now_iso
from api.ai.repos.base import BaseRepo

_MAX_SESSION_MESSAGES = 120


def _row_to_session(r: Any) -> Dict[str, Any]:
    try:
        msgs = json.loads(r["MessagesJson"] or "[]")
        if not isinstance(msgs, list):
            msgs = []
    except Exception:
        msgs = []
    summary = ""
    try:
        summary = str(r["Summary"] or "")
    except (KeyError, IndexError):
        summary = ""
    return {
        "id": r["Id"],
        "title": r["Title"],
        "messages": msgs,
        "summary": summary,
        "updatedAt": r["UpdatedAt"],
        "createTime": r["CreateTime"],
    }


class SessionRepo(BaseRepo):
    def list_agent_sessions(self) -> List[Dict[str, Any]]:
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM AgentSessions ORDER BY UpdatedAt DESC LIMIT 50").fetchall()
            return [_row_to_session(r) for r in rows]

    def create_agent_session(self, title: str = "新对话") -> Dict[str, Any]:
        sid = uuid.uuid4().hex[:12]
        now = utc_now_iso()
        cleaned = str(title or "新对话").strip()[:80] or "新对话"
        with self._write() as conn:
            conn.execute(
                "INSERT INTO AgentSessions (Id, Title, MessagesJson, Summary, UpdatedAt, CreateTime) VALUES (?, ?, '[]', '', ?, ?)",
                (sid, cleaned, now, now),
            )
        return {"id": sid, "title": cleaned, "messages": [], "summary": "", "updatedAt": now, "createTime": now}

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
    ) -> Dict[str, Any]:
        now = utc_now_iso()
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
        params.append(str(session_id))
        with self._write() as conn:
            conn.execute(f"UPDATE AgentSessions SET {', '.join(sets)} WHERE Id = ?", tuple(params))
        sess = self.get_agent_session(session_id)
        if not sess:
            raise ValueError("对话会话不存在")
        return sess

    def delete_agent_message(self, session_id: str, index: int) -> Dict[str, Any]:
        sess = self.get_agent_session(session_id)
        if not sess:
            raise ValueError("对话会话不存在")
        msgs = list(sess.get("messages") or [])
        idx = int(index)
        if idx < 0 or idx >= len(msgs):
            raise ValueError("消息索引越界")
        # If deleting a user message that has a direct assistant reply right after it, remove the Q&A pair together
        if msgs[idx].get("role") == "user" and idx + 1 < len(msgs) and msgs[idx + 1].get("role") == "assistant":
            del msgs[idx : idx + 2]
        else:
            del msgs[idx]
        return self.update_agent_session(session_id, msgs)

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
        return self.update_agent_session(session_id, [], summary="")

    def delete_agent_session(self, session_id: str) -> None:
        with self._write() as conn:
            conn.execute("DELETE FROM AgentSessions WHERE Id = ?", (str(session_id),))
