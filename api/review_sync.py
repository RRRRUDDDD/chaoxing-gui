# -*- coding: utf-8 -*-
"""
人工核验纠错答案归一化与双写（AI SQLite 题库 + CacheDAO）公共模块。

供章节测验 (`api/base.py`) 与独立作业 (`api/homework.py`) 共用，避免重复实现。
"""
from __future__ import annotations

from typing import Any, Iterable, Sequence, Tuple

from api.answer_check import match_answer, parse_options
from api.logger import logger
from api.privacy import redact
from api.tiku_base import CacheDAO, Tiku


def format_answer_for_bank(
    question: dict,
    answer_val: Any,
    true_list: Sequence[str],
    false_list: Sequence[str],
) -> str:
    """Convert an edited form value (e.g. 'B', 'AC', 'true') into bank-friendly text."""
    qtype = str(question.get("type") or "")
    text = str(answer_val or "").strip()
    if not text:
        return ""
    if qtype == "judgement":
        low = text.lower()
        if low in ("true", "正确", "对", "t", "√", "✓"):
            return "正确"
        if low in ("false", "错误", "错", "f", "×", "✗"):
            return "错误"
        return text
    if qtype in ("single", "multiple"):
        parsed = parse_options(question.get("options"))
        if parsed:
            label_map = {label: opt_text for label, opt_text in parsed}
            matched = match_answer(text, question, true_list, false_list)
            if matched.answer:
                parts = [label_map[ch] for ch in matched.answer if ch in label_map]
                if parts:
                    return "###".join(parts)
    return text


def resolve_ai_db(*, explicit_db=None, chaoxing=None, tiku=None, log_prefix: str = ""):
    """Resolve the active AI SQLite database instance without failing the quiz flow."""
    if explicit_db is not None:
        return explicit_db
    if chaoxing is not None:
        resolve_db = getattr(chaoxing, "_resolve_ai_db", None)
        if callable(resolve_db):
            try:
                db = resolve_db()
                if db is not None:
                    return db
            except Exception as exc:
                prefix = f"{log_prefix}通过 chaoxing 解析 AI 题库失败" if log_prefix else "通过 chaoxing 解析 AI 题库失败"
                logger.debug("{}: {}", prefix, redact(exc))
    get_engine = getattr(tiku, "_get_engine", None)
    if isinstance(tiku, Tiku) and callable(get_engine):
        try:
            return get_engine().db
        except Exception as exc:
            prefix = f"{log_prefix}通过题库引擎解析 AI 题库失败" if log_prefix else "通过题库引擎解析 AI 题库失败"
            logger.debug("{}: {}", prefix, redact(exc))
    try:
        from api.ai import get_ai_db
        return get_ai_db()
    except Exception as exc:
        prefix = f"{log_prefix}获取 AI 本地题库失败" if log_prefix else "获取 AI 本地题库失败"
        logger.debug("{}: {}", prefix, redact(exc))
        return None


def save_review_corrections(
    items: Iterable[Tuple[dict, Any]],
    *,
    true_list: Sequence[str],
    false_list: Sequence[str],
    db=None,
    chaoxing=None,
    tiku=None,
    already_formatted: bool = False,
    log_prefix: str = "人工核验",
) -> int:
    """Persist human-reviewed answer corrections to both AI SQLite and CacheDAO."""
    entries = list(items)
    if not entries:
        return 0
    target_db = db if db is not None else resolve_ai_db(chaoxing=chaoxing, tiku=tiku, log_prefix=log_prefix)
    if target_db is None:
        return 0
    try:
        from api.ai.engine import normalize_question_type
    except Exception:
        return 0

    saved = 0
    for q, val in entries:
        bank_ans = (
            str(val or "").strip()
            if already_formatted
            else format_answer_for_bank(q, val, true_list, false_list)
        )
        if not bank_ans:
            continue
        try:
            target_db.upsert_cached_answer(
                question=str(q.get("title") or ""),
                options=q.get("options") or "",
                question_type=normalize_question_type(q.get("type") or ""),
                answer=bank_ans,
                model_name="人工核验纠错",
                is_ai=False,
            )
            cache_key = CacheDAO.question_key(q)
            CacheDAO.get_shared().add_cache(cache_key, bank_ans)
            saved += 1
        except Exception as exc:
            logger.warning("{}答案回写本地题库失败: {}", log_prefix, exc)
    return saved


__all__ = [
    "format_answer_for_bank",
    "resolve_ai_db",
    "save_review_corrections",
]
