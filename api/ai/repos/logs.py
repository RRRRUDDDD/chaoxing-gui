"""Request logs and daily statistics repository."""
from __future__ import annotations

from datetime import timedelta
import json
from typing import Any, Dict, List, Optional

from api.ai.forgetting import utc_now
from api.ai.repos.base import BaseRepo


class LogRepo(BaseRepo):
    def record_request_log(
        self,
        *,
        request_id: str,
        method: str,
        path: str,
        status: int,
        response_time_ms: int,
        request_body: Any,
        response_body: Any,
        stage: str = "completed",
        local_search: str = "",
        model_name: str = "",
        reasoning: str = "",
        search_traces: Optional[List[Dict[str, Any]]] = None,
    ) -> int:
        now = utc_now()
        ts = now.isoformat().replace("+00:00", "Z")
        day = now.strftime("%Y-%m-%d")
        req_str = request_body if isinstance(request_body, str) else json.dumps(request_body, ensure_ascii=False)
        res_str = response_body if isinstance(response_body, str) else json.dumps(response_body, ensure_ascii=False)
        traces_str = json.dumps(search_traces or [], ensure_ascii=False)
        with self._write() as conn:
            cur = conn.execute(
                """
                INSERT INTO RequestLogs (
                  RequestId, Timestamp, Method, Path, Status, ResponseTime,
                  RequestBody, ResponseBody, Stage, LocalSearch, ModelName, Reasoning, SearchTraces
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    request_id, ts, method, path, int(status), int(response_time_ms),
                    req_str[:16000], res_str[:16000], stage, local_search, model_name,
                    (reasoning or "")[:16000], traces_str[:16000],
                ),
            )
            conn.execute(
                """
                INSERT INTO DailyRequestCounts (Day, Count) VALUES (?, 1)
                ON CONFLICT(Day) DO UPDATE SET Count = Count + 1
                """,
                (day,),
            )
            # Keep last 300 logs bounded
            conn.execute(
                "DELETE FROM RequestLogs WHERE LogId NOT IN (SELECT LogId FROM RequestLogs ORDER BY LogId DESC LIMIT 300)"
            )
            return int(cur.lastrowid)

    def list_request_logs(self, limit: int = 80) -> List[Dict[str, Any]]:
        cap = max(1, min(300, int(limit or 80)))
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM RequestLogs ORDER BY LogId DESC LIMIT ?", (cap,)).fetchall()
            out = []
            for r in rows:
                try:
                    traces = json.loads(r["SearchTraces"] or "[]")
                except Exception:
                    traces = []
                out.append(
                    {
                        "logId": int(r["LogId"]),
                        "requestId": r["RequestId"],
                        "timestamp": r["Timestamp"],
                        "method": r["Method"],
                        "path": r["Path"],
                        "status": int(r["Status"] or 200),
                        "responseTime": int(r["ResponseTime"] or 0),
                        "requestBody": r["RequestBody"] or "",
                        "responseBody": r["ResponseBody"] or "",
                        "stage": r["Stage"] or "completed",
                        "localSearch": r["LocalSearch"] or "",
                        "modelName": r["ModelName"] or "",
                        "reasoning": r["Reasoning"] or "",
                        "searchTraces": traces,
                    }
                )
            return out

    def clear_request_logs(self) -> int:
        with self._write() as conn:
            cur = conn.execute("DELETE FROM RequestLogs")
            return int(cur.rowcount or 0)

    def get_stats(self) -> Dict[str, Any]:
        today = utc_now()
        days = [(today - timedelta(days=i)).strftime("%Y-%m-%d") for i in range(6, -1, -1)]
        with self._read() as conn:
            agg = conn.execute(
                """
                SELECT
                  COUNT(1) AS total_q,
                  COALESCE(SUM(CASE WHEN IsAi = 1 THEN 1 ELSE 0 END), 0) AS ai_q,
                  COALESCE(SUM(CASE WHEN IsPendingCorrection = 1 THEN 1 ELSE 0 END), 0) AS pending_q
                FROM AIResponses
                """
            ).fetchone()
            total_q = int(agg["total_q"] or 0)
            ai_q = int(agg["ai_q"] or 0)
            pending_q = int(agg["pending_q"] or 0)
            folder_cnt = int(conn.execute("SELECT COUNT(1) FROM Folders").fetchone()[0])
            subject_cnt = int(conn.execute("SELECT COUNT(1) FROM StudySubjects").fetchone()[0])
            node_cnt = int(conn.execute("SELECT COUNT(1) FROM StudyGraphNodes").fetchone()[0])
            practice_total = int(conn.execute("SELECT COUNT(1) FROM QuestionPracticeHistory").fetchone()[0])
            daily_rows = conn.execute(
                f"SELECT Day, Count FROM DailyRequestCounts WHERE Day IN ({','.join('?' for _ in days)})",
                days,
            ).fetchall()
            daily_map = {r["Day"]: int(r["Count"] or 0) for r in daily_rows}
        return {
            "totalQuestions": total_q,
            "aiQuestions": ai_q,
            "pendingCorrections": pending_q,
            "folderCount": folder_cnt,
            "subjectCount": subject_cnt,
            "knowledgeNodeCount": node_cnt,
            "practiceTotal": practice_total,
            "todayRequests": daily_map.get(days[-1], 0),
            "dailyCounts": [{"day": d, "count": daily_map.get(d, 0)} for d in days],
        }
