"""Shared solve, human-review, submit-decision, and task-result recording pipeline.

Used by both ``api/homework.py`` (standalone dowork & mobilelearn activeType=42 quizzes)
and ``api/course_tool_tasks.py`` (course-tool homework / homework_list runners) so the
two execution paths share one single source of truth without circular imports.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from api.logger import logger
from api.privacy import redact


@dataclass
class SubmitDecision:
    """Outcome of the shared review & submit-decision stage."""

    aborted: bool
    will_submit: bool
    below_cover_rate: bool
    submit_mode: str
    cover_rate: float
    cover_rate_threshold: float
    applied_data: Any
    summary: Dict[str, Any]
    submit_blocked: Optional[str] = None


def query_solvable_questions(
    questions: Sequence[Dict[str, Any]],
    solvable_indices: Sequence[int],
    active_tiku: Any,
    *,
    check_cancelled: Callable[[], None],
    cancel_check: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[int, int], None]] = None,
) -> Tuple[Dict[int, Optional[str]], Dict[int, Dict[str, Any]]]:
    """Query solvable questions via batch or single-question mode with cancellation & progress."""
    total_q = len(questions)
    if callable(on_progress):
        on_progress(0, total_q)

    solvable_questions = [questions[idx] for idx in solvable_indices]
    raw_answers: Dict[int, Optional[str]] = {}
    answer_metas: Dict[int, Dict[str, Any]] = {}

    if solvable_questions:
        check_cancelled()
        if getattr(active_tiku, "SUPPORTS_BATCH_QUERY", False) and hasattr(active_tiku, "query_batch"):
            batch_answers = active_tiku.query_batch(
                solvable_questions,
                cancel_check=cancel_check,
            )
            batch_metas = list(getattr(active_tiku, "last_batch_meta", []) or [])
            for pos, q_idx in enumerate(solvable_indices):
                raw_answers[q_idx] = batch_answers[pos] if pos < len(batch_answers) else None
                answer_metas[q_idx] = (
                    batch_metas[pos]
                    if pos < len(batch_metas)
                    else {"source": "none", "modelName": ""}
                )
        else:
            for pos, q_idx in enumerate(solvable_indices):
                check_cancelled()
                ans = active_tiku.query(questions[q_idx])
                raw_answers[q_idx] = ans
                answer_metas[q_idx] = {"source": "tiku" if ans else "none", "modelName": ""}
                if callable(on_progress):
                    on_progress(pos + 1, total_q)

    check_cancelled()
    if callable(on_progress):
        on_progress(total_q, total_q)

    return raw_answers, answer_metas


def log_question_summaries(kind_label: str, hw_label: str, summary: Dict[str, Any]) -> None:
    """Emit redacted per-question solve/skip diagnostics."""
    for item in summary["question_summaries"]:
        if item["status"] == "saved":
            logger.info(
                "{}「{}」第 {} 题已求解（来源：{}）",
                kind_label,
                hw_label,
                item["number"],
                item["source"],
            )
        else:
            logger.warning(
                "{}「{}」第 {} 题跳过（状态：{}，原因：{}）",
                kind_label,
                hw_label,
                item["number"],
                item["status"],
                redact(item.get("reason") or ""),
            )


def resolve_review_and_submit_decision(
    *,
    kind_label: str,
    hw_label: str,
    total_q: int,
    submit_mode: str,
    cover_rate_threshold: float,
    applied_data: Any,
    summary: Dict[str, Any],
    submit_blocked: Optional[str],
    raw_answers: Dict[int, Optional[str]],
    answer_metas: Dict[int, Dict[str, Any]],
    review_handler: Optional[Callable[[Dict[str, Any]], Any]],
    build_review_payload: Callable[[Dict[str, Any], float], Tuple[Dict[str, Any], Dict[str, int]]],
    save_corrections: Callable[[List[Tuple[int, str]]], None],
    reapply_answers: Callable[[], Tuple[Any, Dict[str, Any], Optional[str]]],
    format_message: Callable[[Dict[str, Any]], str],
    check_cancelled: Callable[[], None],
    include_title_on_abort: bool = False,
) -> SubmitDecision:
    """Run the shared review/auto/save submission decision pipeline."""
    cover_rate = (summary["solved_count"] / total_q) * 100.0 if total_q else 0.0
    will_submit = False
    below_cover_rate = False

    if submit_mode == "review":
        if callable(review_handler):
            review_payload, id_to_index = build_review_payload(summary, cover_rate)
            logger.info(
                "{}「{}」进入人工核验模式（覆盖率 {:.0f}%），等待用户确认...",
                kind_label,
                hw_label,
                cover_rate,
            )
            decision = review_handler(review_payload)
            check_cancelled()
            if not isinstance(decision, dict):
                summary["saved"] = False
                summary["submitted"] = False
                summary["submit_mode"] = submit_mode
                summary["skipped_by_review"] = True
                if include_title_on_abort:
                    summary["homework_title"] = hw_label
                summary["message"] = format_message(summary)
                return SubmitDecision(
                    aborted=True,
                    will_submit=False,
                    below_cover_rate=False,
                    submit_mode=submit_mode,
                    cover_rate=cover_rate,
                    cover_rate_threshold=cover_rate_threshold,
                    applied_data=applied_data,
                    summary=summary,
                    submit_blocked=submit_blocked,
                )
            action = str(decision.get("action") or "skip").strip().lower()
            if action == "skip":
                logger.info("人工核验选择跳过{}「{}」", kind_label, hw_label)
                summary["saved"] = False
                summary["submitted"] = False
                summary["submit_mode"] = submit_mode
                summary["skipped_by_review"] = True
                if include_title_on_abort:
                    summary["homework_title"] = hw_label
                summary["message"] = format_message(summary)
                return SubmitDecision(
                    aborted=True,
                    will_submit=False,
                    below_cover_rate=False,
                    submit_mode=submit_mode,
                    cover_rate=cover_rate,
                    cover_rate_threshold=cover_rate_threshold,
                    applied_data=applied_data,
                    summary=summary,
                    submit_blocked=submit_blocked,
                )
            edited = decision.get("editedAnswers") or {}
            if isinstance(edited, dict) and edited:
                edited_indices: List[Tuple[int, str]] = []
                for review_qid, new_val in edited.items():
                    q_idx = id_to_index.get(str(review_qid))
                    if q_idx is None:
                        continue
                    cleaned_val = str(new_val if new_val is not None else "").strip()
                    raw_answers[q_idx] = cleaned_val
                    answer_metas[q_idx] = {"source": "manual", "modelName": ""}
                    edited_indices.append((q_idx, cleaned_val))
                if edited_indices:
                    if bool(decision.get("saveCorrections", False)):
                        save_corrections(edited_indices)
                    applied_data, summary, submit_blocked = reapply_answers()
                    cover_rate = (summary["solved_count"] / total_q) * 100.0 if total_q else 0.0
            will_submit = action == "submit"
        else:
            logger.warning("当前运行环境不支持人工核验界面，{}「{}」自动降级为仅暂存", kind_label, hw_label)
            will_submit = False
    elif submit_mode == "auto":
        if summary["solved_count"] > 0 and cover_rate >= cover_rate_threshold * 100.0:
            will_submit = True
        elif summary["solved_count"] > 0:
            below_cover_rate = True
            logger.info(
                "{}「{}」题库覆盖率 {:.0f}% 低于 {:.0f}%，改为仅暂存",
                kind_label,
                hw_label,
                cover_rate,
                cover_rate_threshold * 100.0,
            )

    if summary["solved_count"] <= 0:
        summary["saved"] = False
        summary["submitted"] = False
        summary["submit_mode"] = submit_mode
        if include_title_on_abort:
            summary["homework_title"] = hw_label
        summary["cover_rate"] = round(cover_rate, 1)
        summary["message"] = format_message(summary)
        return SubmitDecision(
            aborted=True,
            will_submit=False,
            below_cover_rate=below_cover_rate,
            submit_mode=submit_mode,
            cover_rate=cover_rate,
            cover_rate_threshold=cover_rate_threshold,
            applied_data=applied_data,
            summary=summary,
            submit_blocked=submit_blocked,
        )

    if will_submit and submit_blocked:
        logger.warning("{}「{}」{}，自动改为仅暂存", kind_label, hw_label, submit_blocked)
        will_submit = False

    return SubmitDecision(
        aborted=False,
        will_submit=will_submit,
        below_cover_rate=below_cover_rate,
        submit_mode=submit_mode,
        cover_rate=cover_rate,
        cover_rate_threshold=cover_rate_threshold,
        applied_data=applied_data,
        summary=summary,
        submit_blocked=submit_blocked,
    )


def finalize_homework_summary(
    summary: Dict[str, Any],
    *,
    hw_label: str,
    decision: SubmitDecision,
    save_msg: Any,
    format_message: Callable[[Dict[str, Any]], str],
) -> Dict[str, Any]:
    """Attach canonical saved/submitted metadata and human-readable summary text."""
    summary["saved"] = True
    summary["submitted"] = bool(decision.will_submit)
    summary["submit_mode"] = decision.submit_mode
    summary["homework_title"] = hw_label
    summary["cover_rate"] = round(decision.cover_rate, 1)
    summary["cover_rate_threshold"] = round(decision.cover_rate_threshold * 100.0, 1)
    if decision.below_cover_rate:
        summary["below_cover_rate"] = True
    summary["save_msg"] = redact(save_msg or ("提交成功" if decision.will_submit else "保存成功"))
    summary["message"] = format_message(summary)
    return summary


def classify_homework_result_row(
    result: Dict[str, Any],
) -> Tuple[str, int, Dict[str, Any], str]:
    """Map a homework solve summary to ``(row_state, solved_count, row_data, message)``."""
    solved_count = int(result.get("solved_count") or 0)
    has_gaps = bool(
        result.get("unanswered_numbers")
        or result.get("unsupported_numbers")
        or result.get("undecodable_numbers")
    )
    if not result.get("saved") and not result.get("submitted"):
        row_state = "skipped"
    elif has_gaps:
        row_state = "partial"
    else:
        row_state = "completed"
    row_data = {
        "total_questions": int(result.get("total_questions") or 0),
        "solved_count": solved_count,
        "saved": bool(result.get("saved")),
        "submitted": bool(result.get("submitted")),
        "unanswered_numbers": list(result.get("unanswered_numbers") or [])[:80],
        "unsupported_numbers": list(result.get("unsupported_numbers") or [])[:80],
        "undecodable_numbers": list(result.get("undecodable_numbers") or [])[:80],
        "sources": dict(result.get("sources") or {}),
    }
    message = str(result.get("message") or "")
    return row_state, solved_count, row_data, message


def execute_homework_solve_item(
    course: Dict[str, Any],
    item: Dict[str, Any],
    *,
    solve_fn: Callable[[], Dict[str, Any]],
    progress: Any,
    cancelled: Callable[[], bool],
    checkpoint_error_cls: type[BaseException],
    use_result_title: bool = False,
) -> bool:
    """Run one homework solve item, record its normalized result row, and return whether to continue."""
    progress.begin(course, item, None, "题")
    try:
        result = solve_fn()
        row_state, solved_count, row_data, message = classify_homework_result_row(result)
        progress.completed = solved_count
        display_item = item
        if use_result_title and result.get("homework_title") and str(result["homework_title"]).strip():
            display_item = {**item, "name": str(result["homework_title"]).strip()}
        progress.record(course, display_item, row_state, row_data, message)
        logger.info("{}：{}", display_item["name"], message)
        return True
    except checkpoint_error_cls:
        raise
    except Exception as exc:
        progress.completed = 0
        progress.record(
            course,
            item,
            "skipped" if cancelled() else "error",
            {"solved_count": 0, "saved": False},
            message="已停止" if cancelled() else str(exc),
        )
        if not cancelled():
            logger.error("独立作业「{}」处理失败：{}", item.get("name") or item.get("title"), exc)
            return True
        return False
