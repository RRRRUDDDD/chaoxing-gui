"""Question bank & practice history repository."""
from __future__ import annotations

import csv
from difflib import SequenceMatcher
import io
import json
import sqlite3
from typing import Any, Dict, Iterable, List, Optional, Tuple

from api.ai.forgetting import (
    clamp_mastery,
    effective_mastery,
    next_forgetting_stage,
    reviewed_at_for_quality,
    utc_now_iso,
)
from api.ai.repos.base import BaseRepo
from api.ai.repos.helpers import (
    _normalize_options_str,
    _normalize_question_type_for_match,
    _tokenize_for_recall,
    normalize_for_match,
    normalize_question_text,
    resolve_folder_name,
    row_to_question,
)
from api.logger import logger
from api.privacy import redact


def _fts5_quote(term: str) -> str:
    return '"' + str(term).replace('"', '""') + '"'


class QuestionRepo(BaseRepo):
    def _use_fts5(self) -> bool:
        return bool(getattr(self._db, "fts5_enabled", False))

    def _find_duplicate_row(
        self,
        conn: sqlite3.Connection,
        norm_q: str,
        norm_opts: str,
    ) -> Optional[sqlite3.Row]:
        if not norm_q:
            return None
        existing_rows = conn.execute(
            "SELECT * FROM AIResponses WHERE NormQuestion = ? ORDER BY Id DESC LIMIT 20",
            (norm_q,),
        ).fetchall()
        for r in existing_rows:
            if normalize_for_match(r["Options"] or "") == norm_opts:
                return r
        return None

    def save_question(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        qid = payload.get("id")
        question = str(payload.get("question") or payload.get("title") or "").strip()
        answer = str(payload.get("answer") or "").strip()
        if not question:
            raise ValueError("题目内容不能为空")
        if not answer:
            raise ValueError("答案不能为空")
        options = _normalize_options_str(payload.get("options"))
        qtype = str(payload.get("questionType") or payload.get("type") or "").strip()
        explanation = str(payload.get("explanation") or "").strip()
        model_name = str(payload.get("modelName") or "").strip()
        is_ai = 1 if payload.get("isAi", False) else 0
        is_pending = 1 if payload.get("isPendingCorrection", False) else 0
        importance = max(0, min(5, int(payload.get("importance") or 0)))
        mastery = clamp_mastery(payload.get("mastery") or 0)
        difficulty = max(0, min(5, int(payload.get("difficulty") or 0)))
        norm_q = normalize_for_match(question)
        norm_opts = normalize_for_match(options)

        with self._write() as conn:
            fid, fname = resolve_folder_name(conn, int(payload.get("folderId") or 0))
            if qid is not None and str(qid).strip() != "":
                qid_int = int(qid)
                existing = conn.execute("SELECT Id FROM AIResponses WHERE Id = ?", (qid_int,)).fetchone()
                if not existing:
                    raise ValueError("题目不存在")
                conn.execute(
                    """
                    UPDATE AIResponses
                    SET Question = ?, NormQuestion = ?, Options = ?, QuestionType = ?, Answer = ?,
                        Explanation = ?, ModelName = ?, FolderId = ?, FolderName = ?,
                        IsAi = ?, IsPendingCorrection = ?, Importance = ?, Mastery = ?, Difficulty = ?
                    WHERE Id = ?
                    """,
                    (
                        question, norm_q, options, qtype, answer, explanation, model_name,
                        fid, fname, is_ai, is_pending, importance, mastery, difficulty, qid_int,
                    ),
                )
                row = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (qid_int,)).fetchone()
                return row_to_question(row)

            # Unified dedup path shared with upsert_cached_answer via NormQuestion index
            dup = self._find_duplicate_row(conn, norm_q, norm_opts)
            if dup is not None:
                dup_id = int(dup["Id"])
                conn.execute(
                    """
                    UPDATE AIResponses
                    SET Question = ?, NormQuestion = ?, Options = ?,
                        QuestionType = CASE WHEN ? != '' THEN ? ELSE QuestionType END,
                        Answer = ?,
                        Explanation = CASE WHEN ? != '' THEN ? ELSE Explanation END,
                        ModelName = CASE WHEN ? != '' THEN ? ELSE ModelName END,
                        FolderId = ?, FolderName = ?,
                        IsAi = ?, IsPendingCorrection = ?,
                        Importance = ?, Mastery = ?, Difficulty = ?
                    WHERE Id = ?
                    """,
                    (
                        question, norm_q, options,
                        qtype, qtype,
                        answer,
                        explanation, explanation,
                        model_name, model_name,
                        fid, fname,
                        is_ai, is_pending,
                        importance, mastery, difficulty,
                        dup_id,
                    ),
                )
                row = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (dup_id,)).fetchone()
                return row_to_question(row)

            cur = conn.execute(
                """
                INSERT INTO AIResponses (
                  Question, NormQuestion, Options, QuestionType, Answer, Explanation, ModelName,
                  CreateTime, FolderId, FolderName, IsAi, IsPendingCorrection,
                  Importance, Mastery, Difficulty
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    question, norm_q, options, qtype, answer, explanation, model_name,
                    utc_now_iso(), fid, fname, is_ai, is_pending, importance, mastery, difficulty,
                ),
            )
            row = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (int(cur.lastrowid),)).fetchone()
            return row_to_question(row)

    def upsert_cached_answer(
        self,
        *,
        question: str,
        options: Any = "",
        question_type: str = "",
        answer: str,
        explanation: str = "",
        model_name: str = "",
        folder_id: int = 0,
        is_ai: bool = True,
    ) -> Optional[Dict[str, Any]]:
        cleaned_q = normalize_question_text(question)
        cleaned_a = str(answer or "").strip()
        if not cleaned_q or not cleaned_a:
            return None
        opts_str = _normalize_options_str(options)
        norm_q = normalize_for_match(cleaned_q)
        norm_opts = normalize_for_match(opts_str)
        with self._write() as conn:
            dup = self._find_duplicate_row(conn, norm_q, norm_opts)
            if dup is not None:
                dup_id = int(dup["Id"])
                conn.execute(
                    """
                    UPDATE AIResponses
                    SET Answer = ?, Explanation = CASE WHEN ? != '' THEN ? ELSE Explanation END,
                        ModelName = CASE WHEN ? != '' THEN ? ELSE ModelName END,
                        IsPendingCorrection = 0
                    WHERE Id = ?
                    """,
                    (cleaned_a, explanation, explanation, model_name, model_name, dup_id),
                )
                updated = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (dup_id,)).fetchone()
                return row_to_question(updated)

            return self.save_question(
                {
                    "question": cleaned_q,
                    "options": opts_str,
                    "questionType": question_type,
                    "answer": cleaned_a,
                    "explanation": explanation,
                    "modelName": model_name,
                    "folderId": folder_id,
                    "isAi": is_ai,
                    "isPendingCorrection": False,
                }
            )

    def list_questions(
        self,
        *,
        folder_id: Optional[int] = None,
        keyword: str = "",
        question_type: str = "",
        source: str = "all",
        pending_only: bool = False,
        page: int = 1,
        page_size: int = 50,
    ) -> Dict[str, Any]:
        clauses: List[str] = []
        params: List[Any] = []
        if folder_id is not None and folder_id >= 0:
            clauses.append("q.FolderId = ?")
            params.append(int(folder_id))
        kw = str(keyword or "").strip()
        use_fts = bool(kw and len(kw) >= 3 and self._use_fts5())
        if kw and not use_fts:
            clauses.append("(q.Question LIKE ? OR q.Answer LIKE ? OR q.Options LIKE ? OR q.Explanation LIKE ?)")
            like = f"%{kw}%"
            params.extend([like, like, like, like])
        qt = str(question_type or "").strip()
        if qt and qt != "all":
            clauses.append("q.QuestionType = ?")
            params.append(qt)
        if source == "ai":
            clauses.append("q.IsAi = 1")
        elif source == "manual":
            clauses.append("q.IsAi = 0")
        if pending_only:
            clauses.append("q.IsPendingCorrection = 1")

        limit = max(1, min(200, int(page_size or 50)))
        offset = max(0, (max(1, int(page or 1)) - 1) * limit)

        with self._read() as conn:
            if use_fts:
                fts_query = _fts5_quote(kw)
                fts_clauses = ["AIResponsesFts MATCH ?", *clauses]
                fts_params = [fts_query, *params]
                where = f"WHERE {' AND '.join(fts_clauses)}"
                try:
                    total = int(
                        conn.execute(
                            f"""
                            SELECT COUNT(1)
                            FROM AIResponses q
                            JOIN AIResponsesFts ON AIResponsesFts.rowid = q.Id
                            {where}
                            """,
                            fts_params,
                        ).fetchone()[0]
                    )
                    rows = conn.execute(
                        f"""
                        SELECT q.*
                        FROM AIResponses q
                        JOIN AIResponsesFts ON AIResponsesFts.rowid = q.Id
                        {where}
                        ORDER BY q.Id DESC
                        LIMIT ? OFFSET ?
                        """,
                        [*fts_params, limit, offset],
                    ).fetchall()
                    return {
                        "items": [row_to_question(r) for r in rows],
                        "total": total,
                        "page": max(1, int(page or 1)),
                        "pageSize": limit,
                    }
                except sqlite3.Error as exc:
                    logger.debug("FTS5 检索回退 LIKE: {}", redact(exc))
                    clauses.append("(q.Question LIKE ? OR q.Answer LIKE ? OR q.Options LIKE ? OR q.Explanation LIKE ?)")
                    like = f"%{kw}%"
                    params.extend([like, like, like, like])

            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            total = int(conn.execute(f"SELECT COUNT(1) FROM AIResponses q {where}", params).fetchone()[0])
            rows = conn.execute(
                f"SELECT q.* FROM AIResponses q {where} ORDER BY q.Id DESC LIMIT ? OFFSET ?",
                [*params, limit, offset],
            ).fetchall()
            return {
                "items": [row_to_question(r) for r in rows],
                "total": total,
                "page": max(1, int(page or 1)),
                "pageSize": limit,
            }

    def get_question(self, question_id: int) -> Optional[Dict[str, Any]]:
        with self._read() as conn:
            row = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (int(question_id),)).fetchone()
            return row_to_question(row) if row else None

    def delete_questions(self, ids: Iterable[int]) -> int:
        id_list = [int(i) for i in ids if str(i).strip().isdigit()]
        if not id_list:
            return 0
        deleted = 0
        chunk_size = 500
        with self._write() as conn:
            for start in range(0, len(id_list), chunk_size):
                chunk = id_list[start : start + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM QuestionKnowledgeNodes WHERE QuestionId IN ({placeholders})", chunk)
                conn.execute(f"DELETE FROM QuestionPracticeHistory WHERE QuestionId IN ({placeholders})", chunk)
                cur = conn.execute(f"DELETE FROM AIResponses WHERE Id IN ({placeholders})", chunk)
                deleted += int(cur.rowcount or 0)
        return deleted

    def move_questions(self, ids: Iterable[int], target_folder_id: int) -> int:
        id_list = [int(i) for i in ids if str(i).strip().isdigit()]
        if not id_list:
            return 0
        moved = 0
        chunk_size = 500
        with self._write() as conn:
            fid, fname = resolve_folder_name(conn, int(target_folder_id or 0))
            for start in range(0, len(id_list), chunk_size):
                chunk = id_list[start : start + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                cur = conn.execute(
                    f"UPDATE AIResponses SET FolderId = ?, FolderName = ? WHERE Id IN ({placeholders})",
                    [fid, fname, *chunk],
                )
                moved += int(cur.rowcount or 0)
        return moved

    def set_pending_correction(
        self,
        question_id: int,
        pending: bool,
        corrected_answer: Optional[str] = None,
        explanation: Optional[str] = None,
    ) -> Dict[str, Any]:
        qid = int(question_id)
        with self._write() as conn:
            row = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (qid,)).fetchone()
            if not row:
                raise ValueError("题目不存在")
            if corrected_answer is not None and str(corrected_answer).strip():
                conn.execute(
                    """
                    UPDATE AIResponses
                    SET Answer = ?, Explanation = CASE WHEN ? IS NOT NULL THEN ? ELSE Explanation END,
                        IsPendingCorrection = ?, IsAi = 0
                    WHERE Id = ?
                    """,
                    (str(corrected_answer).strip(), explanation, explanation or "", 1 if pending else 0, qid),
                )
            else:
                conn.execute(
                    "UPDATE AIResponses SET IsPendingCorrection = ? WHERE Id = ?",
                    (1 if pending else 0, qid),
                )
            updated = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (qid,)).fetchone()
            return row_to_question(updated)

    def find_exact_local_match(
        self,
        question: str,
        options: Any = "",
        question_type: str = "",
    ) -> Optional[Dict[str, Any]]:
        cleaned_q = normalize_question_text(question)
        norm_q = normalize_for_match(cleaned_q)
        if not norm_q:
            return None
        opts_str = _normalize_options_str(options)
        norm_opts = normalize_for_match(opts_str)
        norm_type = _normalize_question_type_for_match(question_type)

        with self._read() as conn:
            # Indexed O(log N) normalized lookup via (NormQuestion, IsPendingCorrection, Id DESC)
            rows = conn.execute(
                """
                SELECT * FROM AIResponses
                WHERE NormQuestion = ? AND IsPendingCorrection = 0
                ORDER BY Id DESC
                LIMIT 20
                """,
                (norm_q,),
            ).fetchall()

        best: Optional[Dict[str, Any]] = None
        for r in rows:
            r_opts = normalize_for_match(r["Options"] or "")
            r_type = _normalize_question_type_for_match(r["QuestionType"])
            if norm_type and r_type and r_type != norm_type:
                continue
            if norm_opts and r_opts and r_opts == norm_opts:
                return row_to_question(r)
            if not norm_opts or not r_opts:
                best = best or row_to_question(r)
        return best

    def find_similar_candidates(
        self,
        question: str,
        options: Any = "",
        question_type: str = "",
        *,
        limit: int = 5,
        min_ratio: float = 0.52,
    ) -> List[Dict[str, Any]]:
        cleaned_q = normalize_question_text(question)
        norm_q = normalize_for_match(cleaned_q)
        if len(norm_q) < 4:
            return []
        norm_type = _normalize_question_type_for_match(question_type)
        tokens = _tokenize_for_recall(cleaned_q)
        fts_tokens = [t for t in tokens if len(t) >= 3][:6]
        with self._read() as conn:
            rows = None
            if fts_tokens and self._use_fts5():
                fts_expr = " OR ".join(f"Question:{_fts5_quote(t)}" for t in fts_tokens)
                try:
                    rows = conn.execute(
                        """
                        SELECT q.*
                        FROM AIResponses q
                        JOIN AIResponsesFts ON AIResponsesFts.rowid = q.Id
                        WHERE AIResponsesFts MATCH ? AND q.IsPendingCorrection = 0
                        ORDER BY q.Id DESC
                        LIMIT 150
                        """,
                        (fts_expr,),
                    ).fetchall()
                except sqlite3.Error as exc:
                    logger.debug("FTS5 相似题召回回退 LIKE: {}", redact(exc))
                    rows = None

            if rows is None:
                if tokens:
                    clauses = " OR ".join("Question LIKE ?" for _ in tokens[:6])
                    params = [f"%{t}%" for t in tokens[:6]]
                    rows = conn.execute(
                        f"SELECT * FROM AIResponses WHERE IsPendingCorrection = 0 AND ({clauses}) ORDER BY Id DESC LIMIT 150",
                        params,
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT * FROM AIResponses WHERE IsPendingCorrection = 0 ORDER BY Id DESC LIMIT 150"
                    ).fetchall()

        scored: List[Tuple[float, Dict[str, Any]]] = []
        for r in rows:
            r_type = _normalize_question_type_for_match(r["QuestionType"])
            if norm_type and r_type and r_type != norm_type:
                continue
            r_norm = str(r["NormQuestion"] or "") or normalize_for_match(r["Question"])
            if not r_norm:
                continue
            ratio = SequenceMatcher(None, norm_q, r_norm).ratio()
            if ratio >= min_ratio:
                item = row_to_question(r)
                item["similarity"] = round(ratio, 3)
                scored.append((ratio, item))
        scored.sort(key=lambda pair: pair[0], reverse=True)
        return [item for _, item in scored[:limit]]

    def import_questions(
        self,
        *,
        fmt: str,
        content: str,
        folder_id: int = 0,
    ) -> Dict[str, Any]:
        fmt_l = (fmt or "json").strip().lower()
        items: List[Dict[str, Any]] = []
        if fmt_l == "json":
            parsed = json.loads(content)
            if isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
                parsed = parsed["items"]
            if not isinstance(parsed, list):
                raise ValueError("JSON 导入格式必须为数组或包含 items 数组的对象")
            for entry in parsed:
                if not isinstance(entry, dict):
                    continue
                q = str(entry.get("question") or entry.get("title") or "").strip()
                a = str(entry.get("answer") or "").strip()
                if q and a:
                    items.append(
                        {
                            "question": q,
                            "options": _normalize_options_str(entry.get("options")),
                            "questionType": str(entry.get("questionType") or entry.get("type") or "").strip(),
                            "answer": a,
                            "explanation": str(entry.get("explanation") or "").strip(),
                            "isAi": bool(entry.get("isAi", False)),
                        }
                    )
        elif fmt_l == "csv":
            reader = csv.DictReader(io.StringIO(content))
            for row in reader:
                q = str(row.get("question") or row.get("题目") or row.get("title") or "").strip()
                a = str(row.get("answer") or row.get("答案") or "").strip()
                if q and a:
                    items.append(
                        {
                            "question": q,
                            "options": str(row.get("options") or row.get("选项") or "").strip(),
                            "questionType": str(row.get("questionType") or row.get("题型") or row.get("type") or "").strip(),
                            "answer": a,
                            "explanation": str(row.get("explanation") or row.get("解析") or "").strip(),
                            "isAi": False,
                        }
                    )
        else:
            raise ValueError(f"不支持的导入格式: {fmt}")

        imported = 0
        skipped = 0
        if not items:
            return {"imported": 0, "skipped": 0, "totalParsed": 0}

        prepared: List[Dict[str, Any]] = []
        norm_keys: List[str] = []
        seen_norms = set()
        for item in items:
            cleaned_q = normalize_question_text(item["question"])
            cleaned_a = str(item["answer"] or "").strip()
            if not cleaned_q or not cleaned_a:
                skipped += 1
                continue
            opts_str = _normalize_options_str(item["options"])
            norm_q = normalize_for_match(cleaned_q)
            norm_opts = normalize_for_match(opts_str)
            if norm_q and norm_q not in seen_norms:
                seen_norms.add(norm_q)
                norm_keys.append(norm_q)
            prepared.append(
                {
                    "question": cleaned_q,
                    "norm_q": norm_q,
                    "options": opts_str,
                    "norm_opts": norm_opts,
                    "questionType": item["questionType"],
                    "answer": cleaned_a,
                    "explanation": item["explanation"],
                    "isAi": 1 if item["isAi"] else 0,
                }
            )

        now_iso = utc_now_iso()
        with self._write() as conn:
            fid, fname = resolve_folder_name(conn, int(folder_id or 0))
            existing_map: Dict[Tuple[str, str], int] = {}
            chunk_size = 500
            for start in range(0, len(norm_keys), chunk_size):
                chunk = norm_keys[start : start + chunk_size]
                ph = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT Id, NormQuestion, Options FROM AIResponses WHERE NormQuestion IN ({ph}) ORDER BY Id DESC",
                    chunk,
                ).fetchall()
                for r in rows:
                    key = (str(r["NormQuestion"] or ""), normalize_for_match(r["Options"] or ""))
                    if key not in existing_map:
                        existing_map[key] = int(r["Id"])

            for item in prepared:
                key = (item["norm_q"], item["norm_opts"])
                try:
                    existing_id = existing_map.get(key) if item["norm_q"] else None
                    if existing_id is not None:
                        conn.execute(
                            """
                            UPDATE AIResponses
                            SET Answer = ?,
                                Explanation = CASE WHEN ? != '' THEN ? ELSE Explanation END,
                                IsPendingCorrection = 0
                            WHERE Id = ?
                            """,
                            (item["answer"], item["explanation"], item["explanation"], existing_id),
                        )
                    else:
                        cur = conn.execute(
                            """
                            INSERT INTO AIResponses (
                              Question, NormQuestion, Options, QuestionType, Answer, Explanation, ModelName,
                              CreateTime, FolderId, FolderName, IsAi, IsPendingCorrection,
                              Importance, Mastery, Difficulty
                            ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, 0, 0, 0)
                            """,
                            (
                                item["question"],
                                item["norm_q"],
                                item["options"],
                                item["questionType"],
                                item["answer"],
                                item["explanation"],
                                now_iso,
                                fid,
                                fname,
                                item["isAi"],
                            ),
                        )
                        if item["norm_q"]:
                            existing_map[key] = int(cur.lastrowid)
                    imported += 1
                except Exception as exc:
                    logger.debug("批量导入跳过单条题目: {}", redact(exc))
                    skipped += 1
        return {"imported": imported, "skipped": skipped, "totalParsed": len(items)}

    def export_questions(self, *, fmt: str = "json", folder_id: Optional[int] = None) -> Dict[str, Any]:
        clauses = ["FolderId = ?"] if (folder_id is not None and folder_id >= 0) else []
        params = [int(folder_id)] if clauses else []
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._read() as conn:
            rows = conn.execute(f"SELECT * FROM AIResponses {where} ORDER BY Id ASC", params).fetchall()
            items = [row_to_question(r) for r in rows]

        fmt_l = (fmt or "json").strip().lower()
        if fmt_l == "csv":
            buf = io.StringIO()
            writer = csv.writer(buf)
            writer.writerow(["question", "options", "questionType", "answer", "explanation", "folderName", "isAi"])
            for it in items:
                writer.writerow([
                    it["question"],
                    it["options"],
                    it["questionType"],
                    it["answer"],
                    it["explanation"],
                    it["folderName"],
                    "1" if it["isAi"] else "0",
                ])
            return {"format": "csv", "count": len(items), "content": buf.getvalue()}
        return {
            "format": "json",
            "count": len(items),
            "content": json.dumps(items, ensure_ascii=False, indent=2),
        }

    def iter_export_questions(
        self,
        *,
        fmt: str = "json",
        folder_id: Optional[int] = None,
        batch_size: int = 200,
    ):
        """Stream exported questions in bounded batches to avoid 3-4x memory spikes on mobile."""
        clauses = ["FolderId = ?"] if (folder_id is not None and folder_id >= 0) else []
        params = [int(folder_id)] if clauses else []
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        fmt_l = (fmt or "json").strip().lower()
        size = max(1, min(1000, int(batch_size)))

        with self._read() as conn:
            cursor = conn.execute(f"SELECT * FROM AIResponses {where} ORDER BY Id ASC", params)
            if fmt_l == "csv":
                buf = io.StringIO()
                writer = csv.writer(buf)
                writer.writerow(["question", "options", "questionType", "answer", "explanation", "folderName", "isAi"])
                yield buf.getvalue()
                while True:
                    rows = cursor.fetchmany(size)
                    if not rows:
                        break
                    buf = io.StringIO()
                    writer = csv.writer(buf)
                    for r in rows:
                        it = row_to_question(r)
                        writer.writerow([
                            it["question"],
                            it["options"],
                            it["questionType"],
                            it["answer"],
                            it["explanation"],
                            it["folderName"],
                            "1" if it["isAi"] else "0",
                        ])
                    yield buf.getvalue()
            else:
                yield "[\n"
                first = True
                while True:
                    rows = cursor.fetchmany(size)
                    if not rows:
                        break
                    chunk_parts: List[str] = []
                    for r in rows:
                        it = row_to_question(r)
                        prefix = "" if first else ",\n"
                        first = False
                        chunk_parts.append(prefix + json.dumps(it, ensure_ascii=False, indent=2))
                    yield "".join(chunk_parts)
                yield "\n]"

    # ------------------------------------------------------------------
    # Practice History & Smart Queue
    # ------------------------------------------------------------------
    def list_practice_candidates(
        self,
        *,
        folder_id: Optional[int] = None,
        question_type: str = "",
        mode: str = "smart",
        limit: int = 20,
    ) -> List[Dict[str, Any]]:
        clauses: List[str] = []
        params: List[Any] = []
        if folder_id is not None and folder_id >= 0:
            clauses.append("q.FolderId = ?")
            params.append(int(folder_id))
        qt = str(question_type or "").strip()
        if qt and qt != "all":
            clauses.append("q.QuestionType = ?")
            params.append(qt)
        if mode == "wrong":
            clauses.append("(q.IsPendingCorrection = 1 OR COALESCE(ps.wrong_count, 0) > 0)")
        elif mode == "unmastered":
            clauses.append("q.Mastery < 3")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        order = (
            "ORDER BY q.Mastery ASC, wrong_count DESC, practice_count ASC, q.Id DESC"
            if mode in ("smart", "wrong", "unmastered")
            else "ORDER BY RANDOM()"
        )
        cap = max(1, min(100, int(limit or 20)))
        with self._read() as conn:
            rows = conn.execute(
                f"""
                SELECT q.*,
                       COALESCE(ps.practice_count, 0) AS practice_count,
                       COALESCE(ps.wrong_count, 0) AS wrong_count
                FROM AIResponses q
                LEFT JOIN (
                    SELECT QuestionId,
                           COUNT(1) AS practice_count,
                           SUM(CASE WHEN IsCorrect = 0 THEN 1 ELSE 0 END) AS wrong_count
                    FROM QuestionPracticeHistory
                    GROUP BY QuestionId
                ) ps ON ps.QuestionId = q.Id
                {where}
                {order}
                LIMIT ?
                """,
                [*params, cap],
            ).fetchall()
            items = []
            for r in rows:
                item = row_to_question(r)
                item["practiceCount"] = int(r["practice_count"] or 0)
                item["wrongCount"] = int(r["wrong_count"] or 0)
                items.append(item)
            return items

    def record_practice(
        self,
        *,
        question_id: int,
        user_answer: str,
        is_correct: bool,
        note: str = "",
        source: str = "practice",
    ) -> Dict[str, Any]:
        qid = int(question_id)
        now_iso = utc_now_iso()
        with self._write() as conn:
            row = conn.execute("SELECT * FROM AIResponses WHERE Id = ?", (qid,)).fetchone()
            if not row:
                raise ValueError("题目不存在")
            cur = conn.execute(
                """
                INSERT INTO QuestionPracticeHistory (QuestionId, UserAnswer, IsCorrect, Note, Source, CreateTime)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (qid, str(user_answer or ""), 1 if is_correct else 0, str(note or ""), str(source or "practice"), now_iso),
            )
            current_mastery = int(row["Mastery"] or 0)
            next_mastery = clamp_mastery(current_mastery + 1 if is_correct else max(0, current_mastery - 1))
            conn.execute("UPDATE AIResponses SET Mastery = ? WHERE Id = ?", (next_mastery, qid))

            linked_nodes = conn.execute(
                """
                SELECT n.Id, n.SubjectId, n.Name, n.ForgettingStage, n.LastReviewedAt
                FROM QuestionKnowledgeNodes qkn
                JOIN StudyGraphNodes n ON n.Id = qkn.NodeId
                WHERE qkn.QuestionId = ?
                """,
                (qid,),
            ).fetchall()
            subject_nodes: Dict[int, List[str]] = {}
            for node in linked_nodes:
                nid = int(node["Id"])
                new_stage = next_forgetting_stage(
                    int(node["ForgettingStage"] or 0),
                    node["LastReviewedAt"],
                    bool(is_correct),
                    now_iso,
                )
                quality = "good" if is_correct else "poor"
                reviewed_at = reviewed_at_for_quality(new_stage, quality)
                eff = effective_mastery(1, new_stage, reviewed_at)
                conn.execute(
                    "UPDATE StudyGraphNodes SET ForgettingStage = ?, LastReviewedAt = ?, Mastery = ? WHERE Id = ?",
                    (new_stage, reviewed_at, eff, nid),
                )
                subject_nodes.setdefault(int(node["SubjectId"]), []).append(str(node["Name"]))

            for subject_id, names in subject_nodes.items():
                conn.execute(
                    """
                    INSERT INTO StudyActivity (SubjectId, Kind, Names, QuestionCount, CorrectCount, CreateTime)
                    VALUES (?, 'practice', ?, 1, ?, ?)
                    """,
                    (subject_id, json.dumps(names, ensure_ascii=False), 1 if is_correct else 0, now_iso),
                )

            return {
                "id": int(cur.lastrowid),
                "questionId": qid,
                "userAnswer": str(user_answer or ""),
                "isCorrect": bool(is_correct),
                "mastery": next_mastery,
                "createTime": now_iso,
            }

    def list_practice_history(self, limit: int = 50) -> Dict[str, Any]:
        cap = max(1, min(200, int(limit or 50)))
        with self._read() as conn:
            rows = conn.execute(
                """
                SELECT h.*, q.Question, q.Answer, q.QuestionType
                FROM QuestionPracticeHistory h
                LEFT JOIN AIResponses q ON q.Id = h.QuestionId
                ORDER BY h.Id DESC
                LIMIT ?
                """,
                (cap,),
            ).fetchall()
            stats = conn.execute(
                "SELECT COUNT(1) AS total, SUM(CASE WHEN IsCorrect = 1 THEN 1 ELSE 0 END) AS correct FROM QuestionPracticeHistory"
            ).fetchone()
            total = int(stats["total"] or 0)
            correct = int(stats["correct"] or 0)
            return {
                "total": total,
                "correct": correct,
                "accuracy": round((correct / total) * 100, 1) if total > 0 else 0.0,
                "items": [
                    {
                        "id": int(r["Id"]),
                        "questionId": int(r["QuestionId"]),
                        "question": r["Question"] or "(已删除)",
                        "correctAnswer": r["Answer"] or "",
                        "questionType": r["QuestionType"] or "",
                        "userAnswer": r["UserAnswer"] or "",
                        "isCorrect": bool(r["IsCorrect"]),
                        "note": r["Note"] or "",
                        "source": r["Source"] or "practice",
                        "createTime": r["CreateTime"] or "",
                    }
                    for r in rows
                ],
            }
