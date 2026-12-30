"""SQLite storage facade for AI question bank, practice, study graph, and request logs."""
from __future__ import annotations

import os
import sqlite3
from typing import Any, Dict, Iterable, List, Optional

from api.paths import data_dir
from api.ai.repos import (
    DatabaseManager,
    FolderRepo,
    GraphRepo,
    LogRepo,
    QuestionRepo,
    SessionRepo,
    _normalize_options_str,
    _normalize_question_type_for_match,
    _tokenize_for_recall,
    normalize_for_match,
    normalize_question_text,
    row_to_question,
)

__all__ = [
    "AIDB",
    "normalize_question_text",
    "normalize_for_match",
    "_tokenize_for_recall",
    "_normalize_question_type_for_match",
    "_normalize_options_str",
]


class AIDB:
    """Facade composing domain repositories over a thread-local WAL DatabaseManager."""

    def __init__(self, db_path: Optional[str] = None) -> None:
        self.db_path = db_path or os.path.join(data_dir(), "ai.db")
        self._manager = DatabaseManager(self.db_path)
        self._lock = self._manager._write_lock
        self.folders = FolderRepo(self._manager)
        self.questions = QuestionRepo(self._manager)
        self.graph = GraphRepo(self._manager)
        self.logs = LogRepo(self._manager)
        self.sessions = SessionRepo(self._manager)

    def _connect(self):
        return self._manager.write()

    def _write_tx(self):
        return self._manager.write()

    def close(self) -> None:
        self._manager.close()

    def __enter__(self) -> "AIDB":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    @staticmethod
    def _row_to_question(row: sqlite3.Row) -> Dict[str, Any]:
        return row_to_question(row)

    # ------------------------------------------------------------------
    # Folders
    # ------------------------------------------------------------------
    def list_folders(self) -> List[Dict[str, Any]]:
        return self.folders.list_folders()

    def create_folder(self, name: str, parent_id: int = 0) -> Dict[str, Any]:
        return self.folders.create_folder(name, parent_id=parent_id)

    def rename_folder(self, folder_id: int, name: str) -> Dict[str, Any]:
        return self.folders.rename_folder(folder_id, name)

    def move_folder(self, folder_id: int, target_parent_id: int) -> None:
        self.folders.move_folder(folder_id, target_parent_id)

    def delete_folder(self, folder_id: int, *, delete_questions: bool = False) -> None:
        self.folders.delete_folder(folder_id, delete_questions=delete_questions)

    def clear_folder(self, folder_id: int) -> int:
        return self.folders.clear_folder(folder_id)

    # ------------------------------------------------------------------
    # Questions & Practice
    # ------------------------------------------------------------------
    def save_question(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        return self.questions.save_question(payload)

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
        return self.questions.upsert_cached_answer(
            question=question,
            options=options,
            question_type=question_type,
            answer=answer,
            explanation=explanation,
            model_name=model_name,
            folder_id=folder_id,
            is_ai=is_ai,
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
        return self.questions.list_questions(
            folder_id=folder_id,
            keyword=keyword,
            question_type=question_type,
            source=source,
            pending_only=pending_only,
            page=page,
            page_size=page_size,
        )

    def get_question(self, question_id: int) -> Optional[Dict[str, Any]]:
        return self.questions.get_question(question_id)

    def delete_questions(self, ids: Iterable[int]) -> int:
        return self.questions.delete_questions(ids)

    def move_questions(self, ids: Iterable[int], target_folder_id: int) -> int:
        return self.questions.move_questions(ids, target_folder_id)

    def set_pending_correction(
        self,
        question_id: int,
        pending: bool,
        corrected_answer: Optional[str] = None,
        explanation: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self.questions.set_pending_correction(
            question_id,
            pending,
            corrected_answer=corrected_answer,
            explanation=explanation,
        )

    def find_exact_local_match(
        self,
        question: str,
        options: Any = "",
        question_type: str = "",
    ) -> Optional[Dict[str, Any]]:
        return self.questions.find_exact_local_match(
            question,
            options=options,
            question_type=question_type,
        )

    def find_similar_candidates(
        self,
        question: str,
        options: Any = "",
        question_type: str = "",
        *,
        limit: int = 5,
        min_ratio: float = 0.52,
    ) -> List[Dict[str, Any]]:
        return self.questions.find_similar_candidates(
            question,
            options=options,
            question_type=question_type,
            limit=limit,
            min_ratio=min_ratio,
        )

    def import_questions(
        self,
        *,
        fmt: str,
        content: str,
        folder_id: int = 0,
    ) -> Dict[str, Any]:
        return self.questions.import_questions(fmt=fmt, content=content, folder_id=folder_id)

    def export_questions(self, *, fmt: str = "json", folder_id: Optional[int] = None) -> Dict[str, Any]:
        return self.questions.export_questions(fmt=fmt, folder_id=folder_id)

    def iter_export_questions(
        self,
        *,
        fmt: str = "json",
        folder_id: Optional[int] = None,
        batch_size: int = 200,
    ):
        return self.questions.iter_export_questions(fmt=fmt, folder_id=folder_id, batch_size=batch_size)

    def list_practice_candidates(
        self,
        *,
        folder_id: Optional[int] = None,
        question_type: str = "",
        mode: str = "smart",
        limit: int = 20,
    ) -> List[Dict[str, Any]]:
        return self.questions.list_practice_candidates(
            folder_id=folder_id,
            question_type=question_type,
            mode=mode,
            limit=limit,
        )

    def record_practice(
        self,
        *,
        question_id: int,
        user_answer: str,
        is_correct: bool,
        note: str = "",
        source: str = "practice",
    ) -> Dict[str, Any]:
        return self.questions.record_practice(
            question_id=question_id,
            user_answer=user_answer,
            is_correct=is_correct,
            note=note,
            source=source,
        )

    def list_practice_history(self, limit: int = 50) -> Dict[str, Any]:
        return self.questions.list_practice_history(limit=limit)

    # ------------------------------------------------------------------
    # Study Knowledge Graph
    # ------------------------------------------------------------------
    def list_subjects(self) -> List[Dict[str, Any]]:
        return self.graph.list_subjects()

    def save_subject(self, *, name: str, description: str = "", subject_id: Optional[int] = None) -> Dict[str, Any]:
        return self.graph.save_subject(name=name, description=description, subject_id=subject_id)

    def delete_subject(self, subject_id: int) -> None:
        self.graph.delete_subject(subject_id)

    def get_study_graph(self, subject_id: int) -> Dict[str, Any]:
        return self.graph.get_study_graph(subject_id)

    def save_graph_node(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        return self.graph.save_graph_node(payload)

    def delete_graph_node(self, node_id: int) -> None:
        self.graph.delete_graph_node(node_id)

    def save_graph_edge(self, subject_id: int, from_id: int, to_id: int, relation: str = "") -> Dict[str, Any]:
        return self.graph.save_graph_edge(subject_id, from_id, to_id, relation=relation)

    def delete_graph_edge(self, edge_id: int) -> None:
        self.graph.delete_graph_edge(edge_id)

    def link_question_node(self, question_id: int, node_id: int, *, unlink: bool = False) -> None:
        self.graph.link_question_node(question_id, node_id, unlink=unlink)

    def review_graph_node(self, node_id: int, quality_raw: str) -> Dict[str, Any]:
        return self.graph.review_graph_node(node_id, quality_raw)

    def list_due_nodes(self, *, subject_limit: int = 12, limit: int = 15) -> List[Dict[str, Any]]:
        return self.graph.list_due_nodes(subject_limit=subject_limit, limit=limit)

    # ------------------------------------------------------------------
    # Request Logs & Daily Counts
    # ------------------------------------------------------------------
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
        return self.logs.record_request_log(
            request_id=request_id,
            method=method,
            path=path,
            status=status,
            response_time_ms=response_time_ms,
            request_body=request_body,
            response_body=response_body,
            stage=stage,
            local_search=local_search,
            model_name=model_name,
            reasoning=reasoning,
            search_traces=search_traces,
        )

    def list_request_logs(self, limit: int = 80) -> List[Dict[str, Any]]:
        return self.logs.list_request_logs(limit=limit)

    def clear_request_logs(self) -> int:
        return self.logs.clear_request_logs()

    def get_stats(self) -> Dict[str, Any]:
        return self.logs.get_stats()

    # ------------------------------------------------------------------
    # Agent Chat Sessions
    # ------------------------------------------------------------------
    def list_agent_sessions(self, *, include_messages: bool = False) -> List[Dict[str, Any]]:
        return self.sessions.list_agent_sessions(include_messages=include_messages)

    def create_agent_session(self, title: str = "新对话") -> Dict[str, Any]:
        return self.sessions.create_agent_session(title=title)

    def get_agent_session(self, session_id: str) -> Optional[Dict[str, Any]]:
        return self.sessions.get_agent_session(session_id)

    def update_agent_session(
        self,
        session_id: str,
        messages: List[Dict[str, Any]],
        title: Optional[str] = None,
        summary: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self.sessions.update_agent_session(session_id, messages, title=title, summary=summary)

    def delete_agent_message(self, session_id: str, index: int) -> Dict[str, Any]:
        return self.sessions.delete_agent_message(session_id, index)

    def rename_agent_session(self, session_id: str, title: str) -> Dict[str, Any]:
        return self.sessions.rename_agent_session(session_id, title)

    def clear_agent_session(self, session_id: str) -> Dict[str, Any]:
        return self.sessions.clear_agent_session(session_id)

    def delete_agent_session(self, session_id: str) -> None:
        self.sessions.delete_agent_session(session_id)
