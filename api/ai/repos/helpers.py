"""Shared text, option, and question-type normalization helpers for AI SQLite repos."""
from __future__ import annotations

import re
import sqlite3
from typing import Any, Dict, List, Tuple


def normalize_question_text(text: str) -> str:
    cleaned = re.sub(r"<[^>]+>", " ", str(text or ""))
    cleaned = re.sub(r"^\s*(?:【[^】]+】|\[\s*[^\]]+\s*\]|\d+\s*[.、．)）])\s*", "", cleaned)
    cleaned = re.sub(r"[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]\s*$", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def normalize_for_match(text: str) -> str:
    base = normalize_question_text(text).lower()
    return re.sub(r"[\s\W_]+", "", base, flags=re.UNICODE)


def _tokenize_for_recall(text: str) -> List[str]:
    cleaned = normalize_question_text(text).lower()
    # Extract CJK bigrams and alphanumeric words for fast SQL LIKE candidate recall.
    words = re.findall(r"[a-z0-9]{2,}", cleaned)
    cjk_runs = re.findall(r"[\u4e00-\u9fff]{2,}", cleaned)
    tokens: List[str] = []
    for w in words:
        if w not in tokens:
            tokens.append(w)
    for run in cjk_runs:
        if len(run) <= 4:
            if run not in tokens:
                tokens.append(run)
        else:
            step = max(2, len(run) // 4)
            for idx in range(0, len(run) - 1, step):
                chunk = run[idx : idx + 3]
                if len(chunk) >= 2 and chunk not in tokens:
                    tokens.append(chunk)
    return tokens[:8]


QUESTION_TYPE_ALIASES: Dict[str, str] = {
    "single": "single",
    "单选题": "single",
    "单选": "single",
    "0": "single",
    "multiple": "multiple",
    "多选题": "multiple",
    "多选": "multiple",
    "1": "multiple",
    "judgement": "judgement",
    "judgment": "judgement",
    "判断题": "judgement",
    "判断": "judgement",
    "3": "judgement",
    "completion": "completion",
    "填空题": "completion",
    "填空": "completion",
    "2": "completion",
    "short": "short",
    "shortanswer": "short",
    "简答题": "short",
    "简答": "short",
    "论述题": "short",
    "论述": "short",
    "计算题": "short",
    "计算": "short",
    "4": "short",
    "translation": "translation",
    "翻译题": "translation",
    "翻译": "translation",
    "matching": "matching",
    "连线题": "matching",
    "连线": "matching",
    "11": "matching",
}


def normalize_question_type_canonical(raw_type: Any, *, default: str = "") -> str:
    """Single source of truth for Chaoxing/Chinese/English question type normalization."""
    val = str(raw_type or "").strip().lower()
    if not val:
        return default
    return QUESTION_TYPE_ALIASES.get(val, val)


def _normalize_question_type_for_match(raw_type: Any) -> str:
    return normalize_question_type_canonical(raw_type, default="")


def _normalize_options_str(options: Any) -> str:
    if options is None:
        return ""
    if isinstance(options, list):
        return "\n".join(str(x).strip() for x in options if str(x).strip())
    return str(options).strip()


def row_to_question(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "id": int(row["Id"]),
        "question": row["Question"],
        "options": row["Options"] or "",
        "questionType": row["QuestionType"] or "",
        "answer": row["Answer"] or "",
        "explanation": row["Explanation"] or "",
        "modelName": row["ModelName"] or "",
        "createTime": row["CreateTime"] or "",
        "folderId": int(row["FolderId"] or 0),
        "folderName": row["FolderName"] or "默认文件夹",
        "isAi": bool(row["IsAi"]),
        "isPendingCorrection": bool(row["IsPendingCorrection"]),
        "importance": int(row["Importance"] or 0),
        "mastery": int(row["Mastery"] or 0),
        "difficulty": int(row["Difficulty"] or 0),
    }


def resolve_folder_name(conn: sqlite3.Connection, folder_id: int) -> Tuple[int, str]:
    fid = max(0, int(folder_id or 0))
    row = conn.execute("SELECT Id, Name FROM Folders WHERE Id = ?", (fid,)).fetchone()
    if row:
        return int(row["Id"]), str(row["Name"])
    return 0, "默认文件夹"
