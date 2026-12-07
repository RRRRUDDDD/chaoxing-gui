"""Agent chat sessions repository."""
from __future__ import annotations

import json
import uuid
from typing import Any, Dict, List, Optional

from api.ai.forgetting import utc_now_iso
from api.ai.repos.base import BaseRepo


class SessionRepo(BaseRepo):
    def list_agent_sessions(self) -> List[Dict[str, Any]]:
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM AgentSessions ORDER BY UpdatedAt DESC LIMIT 50").fetchall()
            out = []
            for r in rows:
                try:
                    msgs = json.loads(r["MessagesJson"] or "[]")
                except Exception:
                    msgs = []
                out.append(
                    {
                        "id": r["Id"],
                        "title": r["Title"],
                        "messages": msgs,
                        "updatedAt": r["UpdatedAt"],
                        "createTime": r["CreateTime"],
                    }
                )
            return out

    def create_agent_session(self, title: str = "新对话") -> Dict[str, Any]:
        sid = uuid.uuid4().hex[:12]
        now = utc_now_iso()
        cleaned = str(title or "新对话").strip()[:80] or "新对话"
        with self._write() as conn:
            conn.execute(
                "INSERT INTO AgentSessions (Id, Title, MessagesJson, UpdatedAt, CreateTime) VALUES (?, ?, '[]', ?, ?)",
                (sid, cleaned, now, now),
            )
        return {"id": sid, "title": cleaned, "messages": [], "updatedAt": now, "createTime": now}

    def get_agent_session(self, session_id: str) -> Optional[Dict[str, Any]]:
        with self._read() as conn:
            r = conn.execute("SELECT * FROM AgentSessions WHERE Id = ?", (str(session_id),)).fetchone()
            if not r:
                return None
            try:
                msgs = json.loads(r["MessagesJson"] or "[]")
            except Exception:
                msgs = []
            return {
                "id": r["Id"],
                "title": r["Title"],
                "messages": msgs,
                "updatedAt": r["UpdatedAt"],
                "createTime": r["CreateTime"],
            }

    def update_agent_session(
        self,
        session_id: str,
        messages: List[Dict[str, Any]],
        title: Optional[str] = None,
    ) -> Dict[str, Any]:
        now = utc_now_iso()
        trimmed = messages[-60:]
        with self._write() as conn:
            if title is not None:
                conn.execute(
                    "UPDATE AgentSessions SET Title = ?, MessagesJson = ?, UpdatedAt = ? WHERE Id = ?",
                    (title.strip()[:80] or "新对话", json.dumps(trimmed, ensure_ascii=False), now, str(session_id)),
                )
            else:
                conn.execute(
                    "UPDATE AgentSessions SET MessagesJson = ?, UpdatedAt = ? WHERE Id = ?",
                    (json.dumps(trimmed, ensure_ascii=False), now, str(session_id)),
                )
        sess = self.get_agent_session(session_id)
        if not sess:
            raise ValueError("对话会话不存在")
        return sess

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
        return self.update_agent_session(session_id, [])

    def delete_agent_session(self, session_id: str) -> None:
        with self._write() as conn:
            conn.execute("DELETE FROM AgentSessions WHERE Id = ?", (str(session_id),))
