"""Study knowledge graph & FSRS review repository."""
from __future__ import annotations

import json
import uuid
from typing import Any, Dict, List, Optional

from api.ai.forgetting import (
    clamp_forgetting_stage,
    clamp_mastery,
    effective_mastery,
    next_forgetting_stage,
    next_review_due_iso,
    parse_study_quality,
    retention_ratio,
    reviewed_at_for_quality,
    utc_now,
    utc_now_iso,
)
from api.ai.repos.base import BaseRepo


class GraphRepo(BaseRepo):
    def list_subjects(self) -> List[Dict[str, Any]]:
        with self._read() as conn:
            rows = conn.execute(
                """
                SELECT s.*,
                       (SELECT COUNT(1) FROM StudyGraphNodes n WHERE n.SubjectId = s.Id) AS NodeCount,
                       (SELECT COUNT(1) FROM StudyGraphEdges e WHERE e.SubjectId = s.Id) AS EdgeCount
                FROM StudySubjects s
                ORDER BY s.Id DESC
                """
            ).fetchall()
            return [
                {
                    "id": int(r["Id"]),
                    "name": r["Name"],
                    "description": r["Description"] or "",
                    "createTime": r["CreateTime"] or "",
                    "nodeCount": int(r["NodeCount"] or 0),
                    "edgeCount": int(r["EdgeCount"] or 0),
                }
                for r in rows
            ]

    def save_subject(self, *, name: str, description: str = "", subject_id: Optional[int] = None) -> Dict[str, Any]:
        cleaned = str(name or "").strip()
        if not cleaned:
            raise ValueError("学科名称不能为空")
        desc = str(description or "").strip()
        with self._write() as conn:
            if subject_id is not None:
                sid = int(subject_id)
                conn.execute("UPDATE StudySubjects SET Name = ?, Description = ? WHERE Id = ?", (cleaned, desc, sid))
            else:
                cur = conn.execute(
                    "INSERT INTO StudySubjects (Name, Description, CreateTime) VALUES (?, ?, ?)",
                    (cleaned, desc, utc_now_iso()),
                )
                sid = int(cur.lastrowid)
            row = conn.execute("SELECT * FROM StudySubjects WHERE Id = ?", (sid,)).fetchone()
            if not row:
                raise ValueError("学科不存在")
            return {
                "id": int(row["Id"]),
                "name": row["Name"],
                "description": row["Description"] or "",
                "createTime": row["CreateTime"] or "",
            }

    def delete_subject(self, subject_id: int) -> None:
        sid = int(subject_id)
        with self._write() as conn:
            node_ids = [
                int(r["Id"])
                for r in conn.execute("SELECT Id FROM StudyGraphNodes WHERE SubjectId = ?", (sid,)).fetchall()
            ]
            chunk_size = 500
            for start in range(0, len(node_ids), chunk_size):
                chunk = node_ids[start : start + chunk_size]
                ph = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM QuestionKnowledgeNodes WHERE NodeId IN ({ph})", chunk)
            conn.execute("DELETE FROM StudyGraphEdges WHERE SubjectId = ?", (sid,))
            conn.execute("DELETE FROM StudyGraphNodes WHERE SubjectId = ?", (sid,))
            conn.execute("DELETE FROM StudyActivity WHERE SubjectId = ?", (sid,))
            conn.execute("DELETE FROM StudySubjects WHERE Id = ?", (sid,))

    def get_study_graph(self, subject_id: int) -> Dict[str, Any]:
        sid = int(subject_id)
        now = utc_now()
        with self._read() as conn:
            subj = conn.execute("SELECT * FROM StudySubjects WHERE Id = ?", (sid,)).fetchone()
            if not subj:
                raise ValueError("学科不存在")
            node_rows = conn.execute(
                "SELECT * FROM StudyGraphNodes WHERE SubjectId = ? ORDER BY SortOrder ASC, Id ASC",
                (sid,),
            ).fetchall()
            edge_rows = conn.execute(
                "SELECT * FROM StudyGraphEdges WHERE SubjectId = ? ORDER BY Id ASC",
                (sid,),
            ).fetchall()
            link_rows = conn.execute(
                """
                SELECT qkn.NodeId, q.Id, q.Question, q.Answer, q.QuestionType, q.Mastery
                FROM QuestionKnowledgeNodes qkn
                JOIN AIResponses q ON q.Id = qkn.QuestionId
                JOIN StudyGraphNodes n ON n.Id = qkn.NodeId
                WHERE n.SubjectId = ?
                """,
                (sid,),
            ).fetchall()
            act_rows = conn.execute(
                "SELECT * FROM StudyActivity WHERE SubjectId = ? ORDER BY CreateTime DESC, Id DESC LIMIT 30",
                (sid,),
            ).fetchall()

        links_by_node: Dict[int, List[Dict[str, Any]]] = {}
        for lr in link_rows:
            links_by_node.setdefault(int(lr["NodeId"]), []).append(
                {
                    "id": int(lr["Id"]),
                    "question": lr["Question"],
                    "answer": lr["Answer"],
                    "questionType": lr["QuestionType"] or "",
                    "mastery": int(lr["Mastery"] or 0),
                }
            )

        nodes = []
        for r in node_rows:
            nid = int(r["Id"])
            stage = clamp_forgetting_stage(int(r["ForgettingStage"] or 0))
            last_rev = r["LastReviewedAt"]
            stored_m = int(r["Mastery"] or 0)
            eff_m = effective_mastery(stored_m, stage, last_rev, now=now)
            ret = retention_ratio(stage, last_rev, now=now)
            nodes.append(
                {
                    "id": nid,
                    "subjectId": sid,
                    "nodeKey": r["NodeKey"],
                    "name": r["Name"],
                    "summary": r["Summary"] or "",
                    "mastery": eff_m,
                    "storedMastery": stored_m,
                    "parentId": int(r["ParentId"]) if r["ParentId"] is not None else None,
                    "sortOrder": int(r["SortOrder"] or 0),
                    "forgettingStage": stage,
                    "lastReviewedAt": last_rev,
                    "retention": ret,
                    "nextReviewDue": next_review_due_iso(stage, last_rev),
                    "questions": links_by_node.get(nid, []),
                }
            )

        edges = [
            {
                "id": int(r["Id"]),
                "subjectId": sid,
                "fromId": int(r["FromId"]),
                "toId": int(r["ToId"]),
                "relation": r["Relation"] or "",
            }
            for r in edge_rows
        ]
        activities = []
        for r in act_rows:
            try:
                names = json.loads(r["Names"] or "[]")
            except Exception:
                names = []
            activities.append(
                {
                    "id": int(r["Id"]),
                    "kind": r["Kind"],
                    "names": names,
                    "questionCount": int(r["QuestionCount"] or 0),
                    "correctCount": int(r["CorrectCount"] or 0),
                    "createTime": r["CreateTime"],
                }
            )
        return {
            "subject": {
                "id": int(subj["Id"]),
                "name": subj["Name"],
                "description": subj["Description"] or "",
            },
            "nodes": nodes,
            "edges": edges,
            "activities": activities,
        }

    def save_graph_node(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        sid = int(payload["subjectId"])
        name = str(payload.get("name") or "").strip()
        if not name:
            raise ValueError("知识点名称不能为空")
        summary = str(payload.get("summary") or "").strip()
        node_key = str(payload.get("nodeKey") or f"node_{uuid.uuid4().hex[:8]}").strip()
        parent_id = payload.get("parentId")
        parent_id = int(parent_id) if parent_id is not None and str(parent_id).strip() != "" else None
        mastery = clamp_mastery(payload.get("mastery") or 0)
        sort_order = int(payload.get("sortOrder") or 0)
        node_id = payload.get("id")
        with self._write() as conn:
            if node_id is not None:
                nid = int(node_id)
                conn.execute(
                    """
                    UPDATE StudyGraphNodes
                    SET Name = ?, Summary = ?, ParentId = ?, Mastery = ?, SortOrder = ?
                    WHERE Id = ? AND SubjectId = ?
                    """,
                    (name, summary, parent_id, mastery, sort_order, nid, sid),
                )
            else:
                cur = conn.execute(
                    """
                    INSERT INTO StudyGraphNodes (SubjectId, NodeKey, Name, Summary, Mastery, ParentId, SortOrder, ForgettingStage)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 0)
                    """,
                    (sid, node_key, name, summary, mastery, parent_id, sort_order),
                )
                nid = int(cur.lastrowid)
            row = conn.execute("SELECT * FROM StudyGraphNodes WHERE Id = ?", (nid,)).fetchone()
            if not row:
                raise ValueError("知识点不存在")
            return {
                "id": int(row["Id"]),
                "subjectId": int(row["SubjectId"]),
                "nodeKey": row["NodeKey"],
                "name": row["Name"],
                "summary": row["Summary"] or "",
                "mastery": int(row["Mastery"] or 0),
                "parentId": int(row["ParentId"]) if row["ParentId"] is not None else None,
                "forgettingStage": int(row["ForgettingStage"] or 0),
                "lastReviewedAt": row["LastReviewedAt"],
            }

    def delete_graph_node(self, node_id: int) -> None:
        nid = int(node_id)
        with self._write() as conn:
            conn.execute("DELETE FROM QuestionKnowledgeNodes WHERE NodeId = ?", (nid,))
            conn.execute("DELETE FROM StudyGraphEdges WHERE FromId = ? OR ToId = ?", (nid, nid))
            conn.execute("UPDATE StudyGraphNodes SET ParentId = NULL WHERE ParentId = ?", (nid,))
            conn.execute("DELETE FROM StudyGraphNodes WHERE Id = ?", (nid,))

    def save_graph_edge(self, subject_id: int, from_id: int, to_id: int, relation: str = "") -> Dict[str, Any]:
        sid, fid, tid = int(subject_id), int(from_id), int(to_id)
        if fid == tid:
            raise ValueError("连边起点和终点不能相同")
        rel = str(relation or "").strip()
        with self._write() as conn:
            existing = conn.execute(
                "SELECT Id FROM StudyGraphEdges WHERE SubjectId = ? AND FromId = ? AND ToId = ?",
                (sid, fid, tid),
            ).fetchone()
            if existing:
                conn.execute("UPDATE StudyGraphEdges SET Relation = ? WHERE Id = ?", (rel, int(existing["Id"])))
                eid = int(existing["Id"])
            else:
                cur = conn.execute(
                    "INSERT INTO StudyGraphEdges (SubjectId, FromId, ToId, Relation) VALUES (?, ?, ?, ?)",
                    (sid, fid, tid, rel),
                )
                eid = int(cur.lastrowid)
            return {"id": eid, "subjectId": sid, "fromId": fid, "toId": tid, "relation": rel}

    def delete_graph_edge(self, edge_id: int) -> None:
        with self._write() as conn:
            conn.execute("DELETE FROM StudyGraphEdges WHERE Id = ?", (int(edge_id),))

    def link_question_node(self, question_id: int, node_id: int, *, unlink: bool = False) -> None:
        qid, nid = int(question_id), int(node_id)
        with self._write() as conn:
            if unlink:
                conn.execute("DELETE FROM QuestionKnowledgeNodes WHERE QuestionId = ? AND NodeId = ?", (qid, nid))
            else:
                conn.execute(
                    "INSERT OR IGNORE INTO QuestionKnowledgeNodes (QuestionId, NodeId) VALUES (?, ?)",
                    (qid, nid),
                )

    def list_due_nodes(
        self,
        *,
        subject_limit: int = 12,
        limit: int = 15,
    ) -> List[Dict[str, Any]]:
        """Fetch due/low-retention study graph nodes across recent subjects in a single SQL query."""
        now = utc_now()
        now_iso = now.isoformat().replace("+00:00", "Z")
        subj_cap = max(1, min(50, int(subject_limit or 12)))
        cap = max(1, min(100, int(limit or 15)))
        with self._read() as conn:
            rows = conn.execute(
                """
                SELECT n.Id, n.SubjectId, s.Name AS SubjectName, n.Name,
                       n.Mastery, n.ForgettingStage, n.LastReviewedAt,
                       COALESCE(qcnt.QuestionCount, 0) AS QuestionCount
                FROM StudyGraphNodes n
                JOIN (
                    SELECT Id, Name FROM StudySubjects ORDER BY Id DESC LIMIT ?
                ) s ON s.Id = n.SubjectId
                LEFT JOIN (
                    SELECT NodeId, COUNT(1) AS QuestionCount
                    FROM QuestionKnowledgeNodes
                    GROUP BY NodeId
                ) qcnt ON qcnt.NodeId = n.Id
                """,
                (subj_cap,),
            ).fetchall()

        due_nodes: List[Dict[str, Any]] = []
        for r in rows:
            stage = clamp_forgetting_stage(int(r["ForgettingStage"] or 0))
            last_rev = r["LastReviewedAt"]
            stored_m = int(r["Mastery"] or 0)
            eff_m = effective_mastery(stored_m, stage, last_rev, now=now)
            ret = retention_ratio(stage, last_rev, now=now)
            due_at = next_review_due_iso(stage, last_rev)
            is_due = (ret < 0.75) or (bool(due_at) and str(due_at) <= now_iso) or eff_m == 0
            if is_due:
                due_nodes.append(
                    {
                        "nodeId": int(r["Id"]),
                        "subjectId": int(r["SubjectId"]),
                        "subjectName": r["SubjectName"] or "",
                        "name": r["Name"] or "",
                        "mastery": eff_m,
                        "retentionPct": int(round(ret * 100)),
                        "nextReviewDue": due_at,
                        "questionCount": int(r["QuestionCount"] or 0),
                    }
                )
        due_nodes.sort(key=lambda item: (item["retentionPct"], item["mastery"], item["nodeId"]))
        return due_nodes[:cap]

    def review_graph_node(self, node_id: int, quality_raw: str) -> Dict[str, Any]:
        nid = int(node_id)
        quality = parse_study_quality(quality_raw)
        now_iso = utc_now_iso()
        with self._write() as conn:
            row = conn.execute("SELECT * FROM StudyGraphNodes WHERE Id = ?", (nid,)).fetchone()
            if not row:
                raise ValueError("知识点不存在")
            remembered = quality != "poor"
            new_stage = next_forgetting_stage(
                int(row["ForgettingStage"] or 0),
                row["LastReviewedAt"],
                remembered,
                now_iso,
            )
            reviewed_at = reviewed_at_for_quality(new_stage, quality)
            eff = effective_mastery(1, new_stage, reviewed_at)
            conn.execute(
                "UPDATE StudyGraphNodes SET ForgettingStage = ?, LastReviewedAt = ?, Mastery = ? WHERE Id = ?",
                (new_stage, reviewed_at, eff, nid),
            )
            conn.execute(
                """
                INSERT INTO StudyActivity (SubjectId, Kind, Names, QuestionCount, CorrectCount, CreateTime)
                VALUES (?, 'review', ?, 1, ?, ?)
                """,
                (int(row["SubjectId"]), json.dumps([row["Name"]], ensure_ascii=False), 1 if remembered else 0, now_iso),
            )
            return {
                "id": nid,
                "forgettingStage": new_stage,
                "lastReviewedAt": reviewed_at,
                "mastery": eff,
                "retention": retention_ratio(new_stage, reviewed_at),
                "nextReviewDue": next_review_due_iso(new_stage, reviewed_at),
            }
