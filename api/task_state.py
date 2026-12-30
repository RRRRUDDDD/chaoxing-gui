"""Thread-safe, bounded storage for Web tasks and their polling cursors."""

from collections import deque
from contextlib import contextmanager
from copy import deepcopy  # Defensive isolation for dict snapshots; shallow copy insufficient due to nested mutables + sanitize_errors in-place mutation.
from dataclasses import dataclass, field
from heapq import heappop, heappush
import base64
import json
import math
import os
from pathlib import Path
import re
import tempfile
import threading
import time
from typing import Callable
from uuid import uuid4

from api.faceqr import poll_face_status
from api.logger import logger
from api.privacy import redact, sanitize_errors


TERMINAL_STATES = frozenset({"completed", "error", "partial", "cancelled"})
MANUAL_REVIEW_STATUSES = frozenset({"pending_confirm", "manual_required", "resolved"})
CAPTCHA_ACTIONS = frozenset({"submit", "refresh", "skip"})
QUIZ_PREVIEW_STAGES = frozenset({"questions", "filled", "saved", "submitted", "failed"})
QUIZ_PREVIEW_SOURCES = frozenset({"tiku", "ai", "cache", "manual"})
LIVE_PREVIEW_SECTIONS = frozenset({"video", "quiz"})
_MAX_QUIZ_PREVIEW_QUESTIONS = 200
_MAX_VIDEO_PREVIEW_MIRRORS = 16


def default_live_preview() -> dict:
    """Return a fresh empty live_preview container."""
    return {"video": None, "quiz": None}


def _finite_non_negative_float(value, default: float = 0.0) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    if not math.isfinite(num) or num < 0.0:
        return default
    return num


def _finite_timestamp(value, fallback: float) -> float:
    if value is None or isinstance(value, bool):
        return float(fallback)
    try:
        num = float(value)
    except (TypeError, ValueError, OverflowError):
        return float(fallback)
    return num if math.isfinite(num) else float(fallback)


def normalize_quiz_preview_source(value) -> str:
    """Normalize a question answer origin to one of {'tiku', 'ai', 'cache', 'manual'}."""
    raw = "" if value is None else str(value).strip().lower()
    if raw in QUIZ_PREVIEW_SOURCES:
        return raw
    if raw in {"answer_cache", "local_cache", "cached"}:
        return "cache"
    if raw == "llm" or raw.startswith("ai_") or raw.startswith("ai-"):
        if raw in {"ai_exact", "ai_fuzzy", "ai_same", "ai_same_hit"}:
            return "tiku"
        return "ai"
    if raw in {"ocs", "local", "local_same", "bank", "cover", "tiku_ocs", "tiku_hybrid"}:
        return "tiku"
    return "manual"


def normalize_video_preview(
    *,
    video_id,
    title,
    stream_url="",
    mirrors=None,
    position=0.0,
    duration=0.0,
    paused=False,
    updated_at=None,
    default_updated_at: float | None = None,
) -> dict:
    """Normalize a read-only video live preview payload."""
    clean_stream_url = "" if stream_url is None else str(stream_url).strip()
    clean_mirrors: list[str] = []
    seen_urls: set[str] = set()
    if clean_stream_url:
        seen_urls.add(clean_stream_url)
    if isinstance(mirrors, (list, tuple)):
        for raw_url in mirrors:
            if not isinstance(raw_url, str):
                continue
            cleaned = raw_url.strip()
            if not cleaned or cleaned in seen_urls:
                continue
            seen_urls.add(cleaned)
            clean_mirrors.append(cleaned)
            if len(clean_mirrors) >= _MAX_VIDEO_PREVIEW_MIRRORS:
                break
    fallback_ts = time.time() if default_updated_at is None else float(default_updated_at)
    return {
        "video_id": "" if video_id is None else str(video_id).strip(),
        "title": "" if title is None else str(title).strip(),
        "stream_url": clean_stream_url,
        "mirrors": clean_mirrors,
        "position": _finite_non_negative_float(position, 0.0),
        "duration": _finite_non_negative_float(duration, 0.0),
        "paused": bool(paused),
        "updated_at": _finite_timestamp(updated_at, fallback_ts),
    }


def normalize_quiz_preview_question(item: dict) -> dict:
    """Normalize a single quiz preview question entry."""
    if not isinstance(item, dict):
        raise ValueError("答题预览题目条目必须为对象")
    raw_stem = item.get("stem") if "stem" in item else item.get("title")
    return {
        "id": "" if item.get("id") is None else str(item.get("id")).strip(),
        "stem": "" if raw_stem is None else str(raw_stem).strip(),
        "type": "" if item.get("type") is None else str(item.get("type")).strip(),
        "answer": "" if item.get("answer") is None else str(item.get("answer")).strip(),
        "source": normalize_quiz_preview_source(item.get("source")),
    }


def normalize_quiz_preview(
    *,
    title,
    stage,
    questions=None,
    updated_at=None,
    default_updated_at: float | None = None,
) -> dict:
    """Validate and normalize a read-only quiz live preview payload."""
    clean_stage = "" if stage is None else str(stage).strip().lower()
    if clean_stage not in QUIZ_PREVIEW_STAGES:
        raise ValueError(f"无效的答题预览阶段: {stage}")
    normalized_questions: list[dict] = []
    if questions is not None:
        if not isinstance(questions, (list, tuple)):
            raise ValueError("questions 必须为列表")
        for raw_q in questions[:_MAX_QUIZ_PREVIEW_QUESTIONS]:
            if isinstance(raw_q, dict):
                normalized_questions.append(normalize_quiz_preview_question(raw_q))
    fallback_ts = time.time() if default_updated_at is None else float(default_updated_at)
    return {
        "title": "" if title is None else str(title).strip(),
        "stage": clean_stage,
        "questions": normalized_questions,
        "updated_at": _finite_timestamp(updated_at, fallback_ts),
    }


def _normalize_live_preview(raw, *, default_updated_at: float | None = None) -> dict:
    if not isinstance(raw, dict):
        return default_live_preview()
    video_raw = raw.get("video")
    quiz_raw = raw.get("quiz")
    video = None
    if isinstance(video_raw, dict):
        video = normalize_video_preview(
            video_id=video_raw.get("video_id", ""),
            title=video_raw.get("title", ""),
            stream_url=video_raw.get("stream_url", ""),
            mirrors=video_raw.get("mirrors"),
            position=video_raw.get("position", 0.0),
            duration=video_raw.get("duration", 0.0),
            paused=video_raw.get("paused", False),
            updated_at=video_raw.get("updated_at"),
            default_updated_at=default_updated_at,
        )
    quiz = None
    if isinstance(quiz_raw, dict):
        stage_val = quiz_raw.get("stage")
        if isinstance(stage_val, str) and stage_val.strip().lower() in QUIZ_PREVIEW_STAGES:
            quiz = normalize_quiz_preview(
                title=quiz_raw.get("title", ""),
                stage=stage_val,
                questions=quiz_raw.get("questions"),
                updated_at=quiz_raw.get("updated_at"),
                default_updated_at=default_updated_at,
            )
    return {"video": video, "quiz": quiz}


def _format_captcha_data_url(image_data, mime_type: str = "image/png") -> tuple[str, str]:
    """Normalize raw bytes, base64 string, or data URL into `(data_url, mime_type)`."""
    effective_mime = str(mime_type or "image/png").split(";", 1)[0].strip() or "image/png"
    if isinstance(image_data, (bytes, bytearray)):
        if not image_data:
            return "", effective_mime
        encoded = base64.b64encode(bytes(image_data)).decode("ascii")
        return f"data:{effective_mime};base64,{encoded}", effective_mime
    if not isinstance(image_data, str):
        return "", effective_mime
    raw = image_data.strip()
    if not raw:
        return "", effective_mime
    if raw.startswith("data:"):
        header = raw.split(",", 1)[0]
        if header.startswith("data:") and ";" in header:
            parsed_mime = header[5:].split(";", 1)[0].strip()
            if parsed_mime:
                effective_mime = parsed_mime
        return raw, effective_mime
    return f"data:{effective_mime};base64,{raw}", effective_mime
RESUME_FIELDS = frozenset({
    "course_list", "jobs", "speed", "retry_interval", "notopen_action",
    "tiku_config", "notification_config",
})
OPTIONAL_RESUME_FIELDS = frozenset({"include_homework", "parallel_media", "catchup_rounds"})
# Records written before OCR / standalone force_video_time removal still carry these keys.
LEGACY_RESUME_FIELDS = RESUME_FIELDS | {"ocr_config", "force_video_time"}
TOOL_RESUME_FIELDS = frozenset({"task_type", "course_list", "tool_options"})
_DEFAULT_CATCHUP_ROUNDS = 1
_MAX_CATCHUP_ROUNDS = 1


def _normalize_catchup_rounds(value) -> int:
    """Validate and normalize `catchup_rounds` matching `study_runner.validate_catchup_rounds`."""
    if value is None:
        return _DEFAULT_CATCHUP_ROUNDS
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError("补漏轮数必须为非负整数")
    try:
        rounds = int(value.strip()) if isinstance(value, str) else int(value)
    except ValueError as exc:
        raise ValueError("补漏轮数必须为非负整数") from exc
    if rounds < 0:
        raise ValueError("补漏轮数必须为非负整数")
    return min(rounds, _MAX_CATCHUP_ROUNDS)


def manual_review_key(
    course_id,
    chapter_id,
    job_id,
    job_type="workid",
) -> tuple[str, str, str, str]:
    """Canonical 4-tuple identity `(course_id, chapter_id, job_id, type)`."""
    return (
        "" if course_id is None else str(course_id),
        "" if chapter_id is None else str(chapter_id),
        "" if job_id is None else str(job_id),
        str(job_type or "workid"),
    )


def normalize_completion_stat(item: dict) -> dict:
    """Validate and normalize one course completion stat record."""
    if not isinstance(item, dict):
        raise ValueError("completion_stats 条目必须为对象")
    raw_done = item.get("done_chapters", 0)
    raw_total = item.get("total_chapters", 0)
    done = 0 if isinstance(raw_done, bool) else max(0, int(raw_done or 0))
    total = 0 if isinstance(raw_total, bool) else max(0, int(raw_total or 0))
    raw_percent = item.get("percent")
    if raw_percent is None or isinstance(raw_percent, bool):
        percent = (done * 100 // total) if total > 0 else 100
    else:
        percent = max(0, min(100, int(raw_percent)))
    return {
        "course_id": "" if item.get("course_id") is None else str(item.get("course_id")),
        "clazz_id": "" if item.get("clazz_id") is None else str(item.get("clazz_id")),
        "title": "" if item.get("title") is None else str(item.get("title")),
        "done_chapters": done,
        "total_chapters": total,
        "percent": percent,
    }


def normalize_manual_review_task(item: dict) -> dict:
    """Validate and normalize one manual review task entry."""
    if not isinstance(item, dict):
        raise ValueError("manual_review_tasks 条目必须为对象")
    raw_status = item.get("status", "pending_confirm")
    status = "pending_confirm" if raw_status is None else str(raw_status).strip()
    if status not in MANUAL_REVIEW_STATUSES:
        raise ValueError(f"无效的人工复核状态: {status}")
    job_type = item.get("type") if item.get("type") is not None else item.get("job_type")
    return {
        "course_id": "" if item.get("course_id") is None else str(item.get("course_id")),
        "chapter_id": "" if item.get("chapter_id") is None else str(item.get("chapter_id")),
        "job_id": "" if item.get("job_id") is None else str(item.get("job_id")),
        "type": str(job_type or "workid"),
        "title": "" if item.get("title") is None else str(item.get("title")),
        "course_title": "" if item.get("course_title") is None else str(item.get("course_title")),
        "reason": redact("" if item.get("reason") is None else str(item.get("reason"))),
        "status": status,
    }


def _normalize_completion_stats_list(items) -> list[dict]:
    if not isinstance(items, list):
        return []
    return [normalize_completion_stat(item) for item in items if isinstance(item, dict)]


def _normalize_manual_review_list(items) -> list[dict]:
    if not isinstance(items, list):
        return []
    deduped: list[dict] = []
    index_by_key: dict[tuple[str, str, str, str], int] = {}
    for raw in items:
        if not isinstance(raw, dict):
            continue
        entry = normalize_manual_review_task(raw)
        key = manual_review_key(entry["course_id"], entry["chapter_id"], entry["job_id"], entry["type"])
        if key in index_by_key:
            deduped[index_by_key[key]] = entry
        else:
            index_by_key[key] = len(deduped)
            deduped.append(entry)
    return deduped


class TaskAlreadyRunning(Exception):
    def __init__(self, task_id: str):
        super().__init__("该账号已有正在运行的任务")
        self.task_id = task_id


class TaskNotFound(KeyError):
    """A missing task or an account mismatch, distinct from upstream KeyError."""


@dataclass
class _Task:
    account: str
    status: dict
    details: dict
    resume_config: dict | None = None
    logs: deque = field(default_factory=deque)
    sequence: int = 0
    expires_at: float | None = None
    # Runtime-only stop signal. It is never persisted: a restarted process has
    # no worker left to stop, and reloaded tasks start with a clear event.
    cancel: threading.Event = field(default_factory=threading.Event)
    # Runtime-only quiz review synchronization (never persisted).
    review_lock: threading.Lock = field(default_factory=threading.Lock)
    review_event: threading.Event = field(default_factory=threading.Event)
    review_decision: dict | None = None
    active_review_id: str | None = None
    # Runtime-only face verification synchronization (never persisted).
    face_lock: threading.Lock = field(default_factory=threading.Lock)
    face_event: threading.Event = field(default_factory=threading.Event)
    face_action: str | None = None
    active_face_verify_id: str | None = None
    # Runtime-only image captcha synchronization (never persisted).
    captcha_lock: threading.Lock = field(default_factory=threading.Lock)
    captcha_event: threading.Event = field(default_factory=threading.Event)
    captcha_action: dict | None = None
    active_captcha_id: str | None = None
    # Monotonic per-task write sequence for lock-free disk serialization ordering.
    write_seq: int = 0


class TaskStore:
    """All mutations use one lock; API readers receive independent snapshots.

    Expiry is checked on access. A single optional cleaner also expires idle
    records, so finishing a task never allocates a sleeping cleanup thread.
    Durable checkpoints rewrite only study_tasks/<id>.json, never other tasks.
    The former aggregate file is migrated once and retained as .json.migrated.
    """

    def __init__(
        self,
        *,
        ttl_seconds: float = 3600,
        max_logs: int = 1000,
        max_message_chars: int = 4096,
        clock: Callable[[], float] = time.monotonic,
        wall_time: Callable[[], float] = time.time,
        cleanup_interval: float | None = None,
        state_file: str | Path | None = None,
    ):
        if not math.isfinite(ttl_seconds) or ttl_seconds <= 0:
            raise ValueError("ttl_seconds must be positive and finite")
        if not isinstance(max_logs, int) or isinstance(max_logs, bool) or max_logs < 1:
            raise ValueError("max_logs must be a positive integer")
        if not isinstance(max_message_chars, int) or isinstance(max_message_chars, bool) or max_message_chars < 1:
            raise ValueError("max_message_chars must be a positive integer")
        if cleanup_interval is not None and (
            not math.isfinite(cleanup_interval) or cleanup_interval <= 0
        ):
            raise ValueError("cleanup_interval must be positive and finite")
        self._ttl = ttl_seconds
        self._max_logs = max_logs
        self._max_message_chars = max_message_chars
        self._clock = clock
        self._wall_time = wall_time
        self._cleanup_interval = cleanup_interval
        self._lock = threading.RLock()
        self._tasks: dict[str, _Task] = {}
        self._active_accounts: dict[str, str] = {}
        self._expirations: list[tuple[float, str]] = []
        self._write_locks: dict[str, threading.Lock] = {}
        self._last_written_seq: dict[str, int] = {}
        self._stop = threading.Event()
        self._cleaner: threading.Thread | None = None
        self._state_file = Path(state_file) if state_file is not None else None
        self._state_dir = self._state_file.with_suffix("") if self._state_file is not None else None
        self._loaded = state_file is None

    def create(self, account: str, status: dict, details: dict, *, resume_config: dict | None = None) -> str:
        pending_write = None
        with self._lock:
            self._cleanup_locked()
            active_id = self._active_accounts.get(account)
            if active_id is not None:
                raise TaskAlreadyRunning(active_id)
            task_id = str(uuid4())
            state = deepcopy(status)
            state["status"] = "running"
            state.setdefault("start_time", self._wall_time())
            detail_state = deepcopy(details)
            completion_stats = _normalize_completion_stats_list(
                state.get("completion_stats")
                if "completion_stats" in state
                else detail_state.get("completion_stats")
            )
            manual_review_tasks = _normalize_manual_review_list(
                state.get("manual_review_tasks")
                if "manual_review_tasks" in state
                else detail_state.get("manual_review_tasks")
            )
            live_preview = _normalize_live_preview(
                state.get("live_preview")
                if "live_preview" in state
                else detail_state.get("live_preview"),
                default_updated_at=self._wall_time(),
            )
            state["completion_stats"] = deepcopy(completion_stats)
            state["manual_review_tasks"] = deepcopy(manual_review_tasks)
            state["live_preview"] = deepcopy(live_preview)
            detail_state["completion_stats"] = deepcopy(completion_stats)
            detail_state["manual_review_tasks"] = deepcopy(manual_review_tasks)
            detail_state["live_preview"] = deepcopy(live_preview)
            task = _Task(
                account=account,
                status=state,
                details=detail_state,
                resume_config=self._resume_settings(resume_config),
                logs=deque(maxlen=self._max_logs),
            )
            self._tasks[task_id] = task
            self._active_accounts[account] = task_id
            try:
                self._start_cleaner_locked()
                pending_write = self._prepare_write_locked(task_id, task)
            except BaseException:
                self._tasks.pop(task_id, None)
                if self._active_accounts.get(account) == task_id:
                    del self._active_accounts[account]
                raise
        if pending_write is not None:
            try:
                self._write_record(*pending_write)
            except BaseException:
                with self._lock:
                    self._tasks.pop(task_id, None)
                    if self._active_accounts.get(account) == task_id:
                        del self._active_accounts[account]
                raise
        return task_id

    @staticmethod
    def _resume_settings(config):
        if config is None:
            return None
        if not isinstance(config, dict):
            raise ValueError("恢复配置必须仅包含学习参数")
        if "ocr_config" in config and (set(config) - {"ocr_config"}) >= RESUME_FIELDS:
            config = {key: value for key, value in config.items() if key != "ocr_config"}
        is_study_resume = RESUME_FIELDS <= set(config) <= (RESUME_FIELDS | OPTIONAL_RESUME_FIELDS)
        if is_study_resume:
            normalized = deepcopy(config)
            if "catchup_rounds" in normalized:
                normalized["catchup_rounds"] = _normalize_catchup_rounds(normalized["catchup_rounds"])
            return normalized
        if (set(config) != TOOL_RESUME_FIELDS
                or not isinstance(config.get("task_type"), str)
                or config["task_type"] not in {"catalog", "visits", "video_time", "read_time", "download", "homework_list", "homework"}
                or not isinstance(config.get("course_list"), list)
                or not isinstance(config.get("tool_options"), dict)):
            raise ValueError("恢复配置必须仅包含学习参数")
        return deepcopy(config)

    def checkpoint(self, task_id: str) -> None:
        """Persist a utility's acknowledged progress before its next operation."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            pending_write = self._prepare_write_locked(task_id, task)
        if pending_write is not None:
            self._write_record(*pending_write)

    def get_resume_config(self, task_id: str, account: str) -> dict | None:
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None or task.account != account:
                raise TaskNotFound(task_id)
            return deepcopy(task.resume_config) if task.status["status"] == "interrupted" else None

    def resume(self, task_id: str, account: str, status: dict, details: dict) -> dict | None:
        """Claim an interrupted task once, retaining its ID and account lock."""
        pending_write = None
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None or task.account != account:
                raise TaskNotFound(task_id)
            if task.status["status"] != "interrupted":
                return None
            if task.resume_config is None:
                raise TaskNotFound(task_id)
            previous = task.status, task.details, task.logs, task.sequence
            # A resumed run is a new run: never inherit an earlier stop or interrupt signal.
            task.cancel.clear()
            task.review_event.clear()
            task.review_decision = None
            task.active_review_id = None
            task.face_event.clear()
            task.face_action = None
            task.active_face_verify_id = None
            task.captcha_event.clear()
            task.captcha_action = None
            task.active_captcha_id = None
            task.status = deepcopy(status)
            task.status.update(status="running", start_time=self._wall_time())
            task.status.pop("captcha_prompt", None)
            task.details = deepcopy(details)
            task.details.pop("captcha_prompt", None)
            completion_stats = _normalize_completion_stats_list(
                task.status.get("completion_stats")
                if "completion_stats" in task.status
                else task.details.get("completion_stats")
            )
            manual_review_tasks = _normalize_manual_review_list(
                task.status.get("manual_review_tasks")
                if "manual_review_tasks" in task.status
                else task.details.get("manual_review_tasks")
            )
            task.status["completion_stats"] = deepcopy(completion_stats)
            task.status["manual_review_tasks"] = deepcopy(manual_review_tasks)
            task.status["live_preview"] = default_live_preview()
            task.details["completion_stats"] = deepcopy(completion_stats)
            task.details["manual_review_tasks"] = deepcopy(manual_review_tasks)
            task.details["live_preview"] = default_live_preview()
            task.logs = deque(maxlen=self._max_logs)
            task.sequence = 0
            try:
                self._start_cleaner_locked()
                pending_write = self._prepare_write_locked(task_id, task)
                resume_cfg = deepcopy(task.resume_config)
            except BaseException:
                task.status, task.details, task.logs, task.sequence = previous
                raise
        if pending_write is not None:
            try:
                self._write_record(*pending_write)
            except BaseException:
                with self._lock:
                    cur = self._tasks.get(task_id)
                    if cur is task:
                        task.status, task.details, task.logs, task.sequence = previous
                raise
        return resume_cfg

    def interrupt(self, task_id: str, error: str) -> None:
        """A worker that could not start remains eligible for explicit retry."""
        pending_write = None
        recovery_msg = "保存任务恢复信息失败，请检查数据目录后重试"
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            if task.status["status"] in TERMINAL_STATES:
                return
            if task.cancel.is_set():
                pending_write = self._finish_locked(task_id, task, "cancelled")
                recovery_msg = "任务已结束，但保存结果失败；重新打开时可能需要再次核对学习进度"
            else:
                task.status.update(status="interrupted", resume_error=error)
                self._pause_video_preview_locked(task)
                pending_write = self._prepare_write_locked(task_id, task)
        if pending_write is not None:
            try:
                self._write_record(*pending_write)
            except OSError:
                with self._lock:
                    cur = self._tasks.get(task_id)
                    if cur is not None:
                        cur.status["recovery_error"] = recovery_msg

    def request_cancel(self, task_id: str, account: str) -> str:
        """Ask a task to stop, reporting what the request actually changed.

        An interrupted task has no worker to notice the signal, so it becomes
        terminal here; that also releases the account for a new task.
        """
        pending_write = None
        recovery_msg = "已请求停止，但保存任务状态失败，请检查数据目录"
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None or task.account != account:
                raise TaskNotFound(task_id)
            if task.status["status"] in TERMINAL_STATES:
                return "already_finished"
            task.cancel.set()
            task.status.pop("pending_quiz_review", None)
            task.active_review_id = None
            task.review_event.set()
            task.status.pop("pending_face_verify", None)
            task.active_face_verify_id = None
            task.face_action = "cancel"
            task.face_event.set()
            task.status.pop("captcha_prompt", None)
            task.details.pop("captcha_prompt", None)
            task.active_captcha_id = None
            pending_captcha = task.captcha_action
            if isinstance(pending_captcha, dict) and isinstance(pending_captcha.get("done_event"), threading.Event):
                pending_captcha["done_event"].set()
            task.captcha_action = {"action": "cancelled"}
            task.captcha_event.set()
            if task.status["status"] == "interrupted":
                pending_write = self._finish_locked(task_id, task, "cancelled")
                recovery_msg = "任务已结束，但保存结果失败；重新打开时可能需要再次核对学习进度"
                outcome = "cancelled"
            else:
                task.status["cancel_requested"] = True
                self._pause_video_preview_locked(task)
                pending_write = self._prepare_write_locked(task_id, task)
                outcome = "stopping"
        if pending_write is not None:
            try:
                self._write_record(*pending_write)
            except OSError:
                # The stop itself is in memory and still takes effect.
                with self._lock:
                    cur = self._tasks.get(task_id)
                    if cur is not None:
                        cur.status["recovery_error"] = recovery_msg
        return outcome

    def running_count(self) -> int:
        """Tasks with a live worker; interrupted ones have none to lose."""
        with self._lock:
            self._cleanup_locked()
            return sum(task.status.get("status") == "running" for task in self._tasks.values())

    def running_task_counts(self) -> dict[str, int]:
        """Fast in-memory count of running study vs course-tool tasks (no disk I/O)."""
        study = 0
        course_tool = 0
        with self._lock:
            for task in self._tasks.values():
                if task.status.get("status") != "running":
                    continue
                task_type = task.status.get("task_type")
                if not task_type or task_type == "study":
                    study += 1
                else:
                    course_tool += 1
        return {"study": study, "course_tool": course_tool}

    def get_active_task_id(self, account: str) -> str | None:
        """Return the active (non-terminal) task_id for an account, if any."""
        with self._lock:
            self._cleanup_locked()
            return self._active_accounts.get(account)

    def list_account_tasks(self, account: str, limit: int = 5) -> list[dict]:
        """Return recent tasks owned by an account, newest first."""
        with self._lock:
            self._cleanup_locked()
            items = []
            for task_id, task in self._tasks.items():
                if task.account != account:
                    continue
                status = task.status
                items.append({
                    "task_id": task_id,
                    "status": status.get("status"),
                    "task_type": status.get("task_type", "study"),
                    "task_label": status.get("task_label"),
                    "progress": status.get("progress", 0),
                    "total": status.get("total", 0),
                    "current_course": status.get("current_course", ""),
                    "current_chapter": status.get("current_chapter", ""),
                    "start_time": status.get("start_time", 0) or 0,
                    "end_time": status.get("end_time"),
                })
            items.sort(key=lambda item: item["start_time"], reverse=True)
            return items[:max(1, int(limit))]

    def belongs_to(self, task_id: str, account: str) -> bool:
        """Check whether a non-expired task exists and is owned by account."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            return task is not None and task.account == account

    def is_cancelled(self, task_id: str) -> bool:
        """Report the stop signal for workers; a vanished task must also stop."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            return True if task is None else task.cancel.is_set()

    def wait_for_quiz_review(
        self,
        task_id: str,
        review_payload: dict,
        *,
        poll_interval: float = 0.1,
    ) -> dict | None:
        """Suspend the calling worker until the user submits a quiz review decision or cancels."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None or task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                return None
            review_lock = task.review_lock

        # Serialize concurrent quiz reviews across worker threads while honoring cancellation.
        acquired = False
        while not acquired:
            if self.is_cancelled(task_id):
                return None
            acquired = review_lock.acquire(timeout=poll_interval)

        review_id = uuid4().hex[:12]
        try:
            with self._lock:
                self._cleanup_locked()
                task = self._tasks.get(task_id)
                if task is None or task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                    return None
                pending = deepcopy(review_payload)
                pending["review_id"] = review_id
                pending["created_at"] = self._wall_time()
                sanitize_errors(pending)
                task.active_review_id = review_id
                task.review_decision = None
                task.review_event.clear()
                task.status["pending_quiz_review"] = pending
                self._pause_video_preview_locked(task)
                review_event = task.review_event

            while True:
                if self.is_cancelled(task_id):
                    return None
                if review_event.wait(timeout=poll_interval):
                    with self._lock:
                        task = self._tasks.get(task_id)
                        if task is None or task.cancel.is_set():
                            return None
                        if task.review_decision is not None:
                            return deepcopy(task.review_decision)
                        return None
        finally:
            with self._lock:
                task = self._tasks.get(task_id)
                if task is not None and task.active_review_id == review_id:
                    task.status.pop("pending_quiz_review", None)
                    task.active_review_id = None
                    task.review_decision = None
            review_lock.release()

    def submit_quiz_review(self, task_id: str, account: str, decision: dict) -> dict:
        """Deliver a user's review decision (submit / save_only / skip) to the waiting worker."""
        with self.edit(task_id) as task:
            if task.account != account:
                raise TaskNotFound(task_id)
            if task.status.get("status") in TERMINAL_STATES:
                raise ValueError("任务已结束，无法提交核验结果")
            pending = task.status.get("pending_quiz_review")
            if not pending or not task.active_review_id:
                raise ValueError("当前任务没有待核验的测验")
            expected_id = decision.get("review_id")
            if expected_id and str(expected_id) != task.active_review_id:
                raise ValueError("核验请求已过期，请刷新后重试")
            review_id = task.active_review_id
            task.review_decision = deepcopy(decision)
            task.status.pop("pending_quiz_review", None)
            task.review_event.set()
            return {
                "task_id": task_id,
                "review_id": review_id,
                "action": decision.get("action"),
            }

    def wait_for_face_verify(
        self,
        task_id: str,
        payload: dict,
        *,
        poll_interval: float = 3.0,
        wait_step: float = 0.2,
        poller=None,
    ) -> dict:
        """Suspend the calling worker while exposing a face QR and polling every 3s."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None or task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                return {"status": "cancelled"}
            face_lock = task.face_lock

        acquired = False
        while not acquired:
            if self.is_cancelled(task_id):
                return {"status": "cancelled"}
            acquired = face_lock.acquire(timeout=wait_step)

        verify_id = uuid4().hex[:12]
        poll_fn = poller or poll_face_status
        session = payload.get("session")
        status_tokens = payload.get("status_tokens") or {}
        raw_qr = payload.get("qr_data_uri") or payload.get("qr_base64") or ""
        qr_data_uri = (
            raw_qr
            if isinstance(raw_qr, str) and raw_qr.startswith("data:")
            else f"data:image/png;base64,{raw_qr}"
        )

        try:
            with self._lock:
                self._cleanup_locked()
                task = self._tasks.get(task_id)
                if task is None or task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                    return {"status": "cancelled"}
                pending = {
                    "verify_id": verify_id,
                    "course_id": str(payload.get("course_id", "")),
                    "course_name": str(payload.get("course_name", "")),
                    "chapter_id": str(payload.get("chapter_id", "")),
                    "chapter_name": str(payload.get("chapter_name", "")),
                    "job_id": str(payload.get("job_id", "")),
                    "job_name": str(payload.get("job_name", "")),
                    "qr_base64": qr_data_uri,
                    "qr_content_url": str(payload.get("qr_content_url") or ""),
                    "state": "waiting",
                    "message": "请使用登录当前账号的学习通 App 扫描二维码完成人脸识别",
                    "poll_count": 0,
                    "created_at": self._wall_time(),
                }
                sanitize_errors(pending)
                task.active_face_verify_id = verify_id
                task.face_action = None
                task.face_event.clear()
                task.status["pending_face_verify"] = pending
                self._pause_video_preview_locked(task)
                face_event = task.face_event

            poll_count = 0
            while True:
                if self.is_cancelled(task_id):
                    return {"status": "cancelled"}
                with self._lock:
                    task = self._tasks.get(task_id)
                    if task is None or task.cancel.is_set():
                        return {"status": "cancelled"}
                    if task.face_action == "skip":
                        return {"status": "skipped"}

                try:
                    state = poll_fn(session, status_tokens)
                except Exception as exc:
                    err = redact(str(exc))
                    logger.warning("人脸验证状态轮询异常: {}", err)
                    return {"status": "failed", "error": err}

                poll_count += 1
                if state.get("done"):
                    with self._lock:
                        task = self._tasks.get(task_id)
                        if task is not None and task.active_face_verify_id == verify_id:
                            cur = task.status.get("pending_face_verify")
                            if isinstance(cur, dict):
                                cur["state"] = "verified"
                                cur["poll_count"] = poll_count
                                cur["message"] = "人脸验证已通过，正在继续学习..."
                    return {"status": "verified"}

                if state.get("failed"):
                    err = redact(state.get("error") or f"验证状态异常 (status={state.get('status')})")
                    logger.warning("人脸验证状态轮询失败: {}", err)
                    return {"status": "failed", "error": err}

                with self._lock:
                    task = self._tasks.get(task_id)
                    if task is not None and task.active_face_verify_id == verify_id:
                        cur = task.status.get("pending_face_verify")
                        if isinstance(cur, dict):
                            cur["state"] = "waiting"
                            cur["poll_count"] = poll_count

                if face_event.wait(timeout=poll_interval):
                    with self._lock:
                        task = self._tasks.get(task_id)
                        if task is None or task.cancel.is_set():
                            return {"status": "cancelled"}
                        if task.face_action == "skip":
                            return {"status": "skipped"}
                        face_event.clear()
        finally:
            with self._lock:
                task = self._tasks.get(task_id)
                if task is not None and task.active_face_verify_id == verify_id:
                    task.status.pop("pending_face_verify", None)
                    task.active_face_verify_id = None
                    task.face_action = None
            face_lock.release()

    def resolve_face_verify(
        self,
        task_id: str,
        account: str,
        action: str,
        verify_id: str | None = None,
    ) -> dict:
        """Allow the user to skip an active face verification prompt."""
        with self.edit(task_id) as task:
            if task.account != account:
                raise TaskNotFound(task_id)
            if task.status.get("status") in TERMINAL_STATES:
                raise ValueError("任务已结束，无法处理人脸验证")
            pending = task.status.get("pending_face_verify")
            if not pending or not task.active_face_verify_id:
                raise ValueError("当前任务没有待处理的人脸验证")
            if verify_id and str(verify_id) != task.active_face_verify_id:
                raise ValueError("人脸验证请求已过期，请刷新后重试")
            current_id = task.active_face_verify_id
            task.face_action = action
            task.status.pop("pending_face_verify", None)
            task.face_event.set()
            return {
                "task_id": task_id,
                "verify_id": current_id,
                "action": action,
            }

    def get_captcha_prompt(self, task_id: str) -> dict | None:
        """Return the active interactive captcha prompt for a task, or None."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            raw_prompt = task.status.get("captcha_prompt")
            prompt = deepcopy(raw_prompt) if isinstance(raw_prompt, dict) else None
        if prompt is not None:
            sanitize_errors(prompt)
        return prompt

    def request_captcha(
        self,
        task_id: str,
        *,
        image_base64: str,
        mime_type: str = "image/png",
        reason: str = "",
        course_title: str = "",
        chapter_title: str = "",
        attempt: int = 1,
        max_attempts: int = 3,
        timeout_seconds: float = 180.0,
        refresh_image_cb=None,
        cancel_check=None,
        wait_step: float = 0.1,
    ) -> dict:
        """Suspend the calling worker while awaiting manual captcha input, refresh, skip, timeout, or cancel."""
        if not math.isfinite(timeout_seconds):
            raise ValueError("timeout_seconds must be finite")
        if not math.isfinite(wait_step) or wait_step <= 0:
            raise ValueError("wait_step must be positive and finite")

        def _is_cancelled() -> bool:
            if cancel_check is not None:
                try:
                    if cancel_check():
                        return True
                except Exception:
                    return True
            return self.is_cancelled(task_id)

        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            if task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                return {"action": "cancelled", "captcha_id": ""}
            captcha_lock = task.captcha_lock

        if _is_cancelled():
            return {"action": "cancelled", "captcha_id": ""}

        deadline = self._clock() + float(timeout_seconds)
        acquired = False
        while not acquired:
            if _is_cancelled():
                return {"action": "cancelled", "captcha_id": ""}
            remaining = deadline - self._clock()
            if remaining <= 0:
                return {"action": "timeout", "captcha_id": ""}
            acquired = captcha_lock.acquire(timeout=min(wait_step, remaining))

        captcha_id = uuid4().hex[:12]
        image_data_url, effective_mime = _format_captcha_data_url(image_base64, mime_type)

        try:
            with self._lock:
                self._cleanup_locked()
                task = self._tasks.get(task_id)
                if task is None or task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                    return {"action": "cancelled", "captcha_id": captcha_id}
                if _is_cancelled():
                    return {"action": "cancelled", "captcha_id": captcha_id}
                created_at = self._wall_time()
                prompt = {
                    "captcha_id": captcha_id,
                    "image_data_url": image_data_url,
                    "mime_type": effective_mime,
                    "reason": redact(str(reason or "")),
                    "course_title": str(course_title or ""),
                    "chapter_title": str(chapter_title or ""),
                    "attempt": max(1, int(attempt or 1)),
                    "max_attempts": max(1, int(max_attempts or 1)),
                    "created_at": created_at,
                    "expires_at": created_at + max(0.0, float(timeout_seconds)),
                    "status": "waiting",
                    "refresh_count": 0,
                }
                sanitize_errors(prompt)
                task.active_captcha_id = captcha_id
                task.captcha_action = None
                task.captcha_event.clear()
                task.status["captcha_prompt"] = deepcopy(prompt)
                task.details["captcha_prompt"] = deepcopy(prompt)
                self._pause_video_preview_locked(task)
                captcha_event = task.captcha_event

            while True:
                if _is_cancelled():
                    return {"action": "cancelled", "captcha_id": captcha_id}
                remaining = deadline - self._clock()
                if remaining <= 0:
                    return {"action": "timeout", "captcha_id": captcha_id}

                woken = captcha_event.wait(timeout=min(wait_step, remaining))
                if not woken:
                    continue

                with self._lock:
                    task = self._tasks.get(task_id)
                    if task is None or task.cancel.is_set() or task.status.get("status") in TERMINAL_STATES:
                        pending_action = task.captcha_action if task is not None else None
                        if isinstance(pending_action, dict) and isinstance(pending_action.get("done_event"), threading.Event):
                            pending_action["done_event"].set()
                        return {"action": "cancelled", "captcha_id": captcha_id}
                    pending_action = task.captcha_action
                    task.captcha_action = None
                    task.captcha_event.clear()

                if not isinstance(pending_action, dict):
                    continue

                action = str(pending_action.get("action") or "").strip().lower()
                if action == "submit":
                    return {
                        "action": "submit",
                        "code": str(pending_action.get("code") or ""),
                        "captcha_id": captcha_id,
                    }
                if action == "skip":
                    return {"action": "skip", "captcha_id": captcha_id}
                if action in {"cancel", "cancelled"}:
                    return {"action": "cancelled", "captcha_id": captcha_id}
                if action == "refresh":
                    done_event = pending_action.get("done_event")
                    result_box = pending_action.get("result")
                    refreshed = False
                    new_data_url = ""
                    new_mime = effective_mime
                    if callable(refresh_image_cb):
                        try:
                            refreshed_payload = refresh_image_cb()
                        except Exception as exc:
                            logger.warning("刷新验证码图片失败: {}", redact(str(exc)))
                            refreshed_payload = None
                        if isinstance(refreshed_payload, tuple) and len(refreshed_payload) == 2:
                            new_data_url, new_mime = _format_captcha_data_url(
                                refreshed_payload[0],
                                refreshed_payload[1] or effective_mime,
                            )
                        elif isinstance(refreshed_payload, dict):
                            raw_img = refreshed_payload.get("image_data_url") or refreshed_payload.get("image_base64") or ""
                            raw_mime = refreshed_payload.get("mime_type") or effective_mime
                            new_data_url, new_mime = _format_captcha_data_url(raw_img, raw_mime)
                        elif refreshed_payload is not None:
                            new_data_url, new_mime = _format_captcha_data_url(refreshed_payload, effective_mime)
                        refreshed = bool(new_data_url)

                    updated_prompt = None
                    with self._lock:
                        task = self._tasks.get(task_id)
                        if task is not None and task.active_captcha_id == captcha_id:
                            cur = task.status.get("captcha_prompt")
                            if isinstance(cur, dict):
                                if refreshed:
                                    effective_mime = new_mime
                                    cur["image_data_url"] = new_data_url
                                    cur["mime_type"] = new_mime
                                    cur["refresh_count"] = int(cur.get("refresh_count") or 0) + 1
                                    cur["updated_at"] = self._wall_time()
                                task.details["captcha_prompt"] = deepcopy(cur)
                                updated_prompt = deepcopy(cur)

                    if isinstance(result_box, dict):
                        result_box["refreshed"] = refreshed
                        result_box["captcha_prompt"] = updated_prompt
                    if isinstance(done_event, threading.Event):
                        done_event.set()
        finally:
            with self._lock:
                task = self._tasks.get(task_id)
                if task is not None and task.active_captcha_id == captcha_id:
                    pending_action = task.captcha_action
                    if isinstance(pending_action, dict) and isinstance(pending_action.get("done_event"), threading.Event):
                        pending_action["done_event"].set()
                    task.status.pop("captcha_prompt", None)
                    task.details.pop("captcha_prompt", None)
                    task.active_captcha_id = None
                    task.captcha_action = None
            captcha_lock.release()

    def resolve_captcha(
        self,
        task_id: str,
        username: str,
        action: str,
        *,
        code: str | None = "",
        captcha_id: str | None = "",
    ) -> dict:
        """Deliver a user's captcha action (`submit`, `refresh`, or `skip`) to the waiting worker."""
        normalized_action = str(action or "").strip().lower()
        cleaned_code = "" if code is None else str(code).strip()
        expected_id = "" if captcha_id is None else str(captcha_id).strip()

        done_event = None
        result_box = None
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None or task.account != username:
                raise TaskNotFound(task_id)
            if normalized_action not in CAPTCHA_ACTIONS:
                raise ValueError("不支持的验证码操作，仅支持 submit / refresh / skip")
            if normalized_action == "submit" and not cleaned_code:
                raise ValueError("请输入验证码")
            if task.status.get("status") in TERMINAL_STATES:
                raise ValueError("任务已结束，无法处理验证码")
            pending = task.status.get("captcha_prompt")
            if not isinstance(pending, dict) or not task.active_captcha_id:
                raise ValueError("当前任务没有待处理的验证码")
            if expected_id and expected_id != task.active_captcha_id:
                raise ValueError("验证码请求已过期，请刷新后重试")

            current_id = task.active_captcha_id
            prev_action = task.captcha_action
            if isinstance(prev_action, dict) and isinstance(prev_action.get("done_event"), threading.Event):
                prev_action["done_event"].set()
            if normalized_action == "refresh":
                done_event = threading.Event()
                result_box = {}
                task.captcha_action = {
                    "action": "refresh",
                    "done_event": done_event,
                    "result": result_box,
                }
                task.captcha_event.set()
            else:
                task.captcha_action = {
                    "action": normalized_action,
                    **({"code": cleaned_code} if normalized_action == "submit" else {}),
                }
                task.status.pop("captcha_prompt", None)
                task.details.pop("captcha_prompt", None)
                task.captcha_event.set()
                return {
                    "task_id": task_id,
                    "captcha_id": current_id,
                    "action": normalized_action,
                }

        # Wait outside self._lock for the worker thread to fetch and store the refreshed image.
        done_event.wait(timeout=10.0)
        prompt_snap = result_box.get("captcha_prompt") if isinstance(result_box, dict) else None
        if prompt_snap is None:
            try:
                prompt_snap = self.get_captcha_prompt(task_id)
            except TaskNotFound:
                prompt_snap = None
        elif isinstance(prompt_snap, dict):
            sanitize_errors(prompt_snap)
        return {
            "task_id": task_id,
            "captcha_id": current_id,
            "action": "refresh",
            "refreshed": bool(result_box.get("refreshed")) if isinstance(result_box, dict) else False,
            "captcha_prompt": prompt_snap,
        }

    def cancel_all_running(self) -> int:
        """Cancel every currently running task and wake any blocked interactive waiters."""
        pending_writes = []
        cancelled = 0
        with self._lock:
            self._load_locked()
            for task_id, task in self._tasks.items():
                if task.status.get("status") != "running":
                    continue
                task.cancel.set()
                task.status.pop("pending_quiz_review", None)
                task.active_review_id = None
                task.review_event.set()
                task.status.pop("pending_face_verify", None)
                task.active_face_verify_id = None
                task.face_action = "cancel"
                task.face_event.set()
                task.status.pop("captcha_prompt", None)
                task.details.pop("captcha_prompt", None)
                task.active_captcha_id = None
                pending_captcha = task.captcha_action
                if isinstance(pending_captcha, dict) and isinstance(pending_captcha.get("done_event"), threading.Event):
                    pending_captcha["done_event"].set()
                task.captcha_action = {"action": "cancelled"}
                task.captcha_event.set()
                task.status["cancel_requested"] = True
                self._pause_video_preview_locked(task)
                pending_writes.append(self._prepare_write_locked(task_id, task))
                cancelled += 1
        for pending in pending_writes:
            if pending is not None:
                try:
                    self._write_record(*pending)
                except OSError:
                    pass
        return cancelled

    def _start_cleaner_locked(self):
        if self._cleanup_interval is None:
            return
        if self._cleaner is not None and self._cleaner.is_alive():
            return
        self._stop.clear()
        self._cleaner = threading.Thread(target=self._cleanup_loop, name="web-task-cleanup", daemon=True)
        try:
            self._cleaner.start()
        except BaseException:
            self._cleaner = None
            raise

    def _decode_record(self, task_id, record):
        """Validate one persisted record and apply restart/expiry semantics."""
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", task_id) or not isinstance(record, dict):
            raise ValueError("invalid task record")
        account, status, details = record["account"], record["status"], record["details"]
        if not isinstance(account, str) or not account.strip() or not isinstance(status, dict) or not isinstance(details, dict):
            raise ValueError("invalid task snapshot")
        state = status.get("status")
        if state not in TERMINAL_STATES | {"running", "interrupted"}:
            raise ValueError("invalid task state")
        stopped = state not in TERMINAL_STATES and status.get("cancel_requested") is True
        if stopped:
            # Persist the stop time once; restarting again must not extend TTL.
            state = "cancelled"
            status.update(status=state, end_time=self._wall_time())
            status.pop("pending_quiz_review", None)
            status.pop("pending_face_verify", None)
            status.pop("captcha_prompt", None)
            details.pop("captcha_prompt", None)
            details["active_jobs"] = {}
        expires_at = None
        if state in TERMINAL_STATES:
            ended = status.get("end_time")
            if isinstance(ended, bool) or not isinstance(ended, (int, float)) or not math.isfinite(ended):
                raise ValueError("invalid task end time")
            remaining = min(self._ttl, self._ttl - (self._wall_time() - ended))
            if remaining <= 0:
                return None, False
            expires_at = self._clock() + remaining
        else:
            status["status"] = "interrupted"
            status.pop("pending_quiz_review", None)
            status.pop("pending_face_verify", None)
            status.pop("captcha_prompt", None)
            details.pop("captcha_prompt", None)
            details["active_jobs"] = {}
        sequence, logs = record["sequence"], record["logs"]
        if type(sequence) is not int or sequence < 0 or not isinstance(logs, list):
            raise ValueError("invalid task logs")
        last_seq = 0
        for entry in logs:
            if (not isinstance(entry, dict) or type(entry.get("seq")) is not int
                    or not last_seq < entry["seq"] <= sequence or not isinstance(entry.get("message"), str)):
                raise ValueError("invalid log entry")
            last_seq = entry["seq"]
        resume_config = self._resume_settings(record["resume_config"])
        if resume_config is None:
            raise ValueError("missing recovery settings")
        completion_stats = _normalize_completion_stats_list(
            status.get("completion_stats")
            if "completion_stats" in status
            else details.get("completion_stats")
        )
        manual_review_tasks = _normalize_manual_review_list(
            status.get("manual_review_tasks")
            if "manual_review_tasks" in status
            else details.get("manual_review_tasks")
        )
        status["completion_stats"] = deepcopy(completion_stats)
        status["manual_review_tasks"] = deepcopy(manual_review_tasks)
        status["live_preview"] = default_live_preview()
        details["completion_stats"] = deepcopy(completion_stats)
        details["manual_review_tasks"] = deepcopy(manual_review_tasks)
        details["live_preview"] = default_live_preview()
        return _Task(
            account=account, status=status, details=details, resume_config=resume_config,
            logs=deque(logs[-self._max_logs:], maxlen=self._max_logs),
            sequence=sequence, expires_at=expires_at,
        ), stopped

    def _read_record(self, path):
        with path.open("r", encoding="utf-8") as source:
            saved = json.load(source)
        if not isinstance(saved, dict) or type(saved.get("version")) is not int or saved["version"] != 1:
            raise ValueError("invalid task file version")
        return self._decode_record(path.stem, saved["task"])

    @staticmethod
    def _record(task):
        return {
            "account": task.account, "status": task.status, "details": task.details,
            "resume_config": task.resume_config, "sequence": task.sequence, "logs": list(task.logs),
        }

    def _migrate_legacy(self):
        try:
            with self._state_file.open("r", encoding="utf-8") as source:
                saved = json.load(source)
        except FileNotFoundError:
            return
        except (OSError, ValueError) as exc:
            raise OSError("读取保存的任务失败，请检查数据目录后重试") from exc
        try:
            if not isinstance(saved, dict) or saved.get("version") != 1 or not isinstance(saved.get("tasks"), dict):
                raise ValueError("invalid legacy task file")
            tasks, accounts = {}, set()
            # Validate the entire old snapshot before writing any migration files.
            for task_id, record in saved["tasks"].items():
                task, _ = self._decode_record(task_id, record)
                if task is None:
                    continue
                if task.expires_at is None:
                    if task.account in accounts:
                        raise ValueError("duplicate active account")
                    accounts.add(task.account)
                tasks[task_id] = task
        except (KeyError, TypeError, ValueError) as exc:
            raise OSError("保存的任务格式错误，原文件已保留") from exc
        backup = self._state_file.with_name(self._state_file.name + ".migrated")
        if backup.exists():
            raise OSError("任务迁移备份已存在，旧文件与备份均已保留，请检查数据目录")
        for task_id, task in tasks.items():
            target = self._state_dir / (task_id + ".json")
            if target.exists():
                # An interrupted migration may already have published this task.
                # Never replace it, especially its once-assigned cancellation time.
                try:
                    existing, _ = self._read_record(target)
                    if existing is not None and existing.account != task.account:
                        raise ValueError("migration account conflict")
                except (OSError, KeyError, TypeError, ValueError) as exc:
                    raise OSError("任务迁移目标冲突或损坏，原文件已保留") from exc
            else:
                self._write_payload_to_disk(task_id, self._serialize_task(task))
        # Windows rename refuses an existing destination; keep the original on failure.
        self._state_file.rename(backup)

    def _load_locked(self):
        if self._loaded:
            return
        self._migrate_legacy()
        try:
            paths = sorted(path for path in self._state_dir.iterdir() if path.suffix == ".json")
        except FileNotFoundError:
            paths = []
        except OSError as exc:
            raise OSError("读取任务目录失败，请检查数据目录后重试") from exc
        tasks, accounts, expirations, stopped_tasks = {}, {}, [], []
        for path in paths:
            task_id = path.stem
            try:
                task, stopped = self._read_record(path)
                if task is None:
                    self._delete_record(task_id)
                    continue
                if task.expires_at is None and task.account in accounts:
                    raise ValueError("duplicate active account")
            except (OSError, KeyError, TypeError, ValueError) as exc:
                # Leave the damaged file for diagnosis; other tasks remain usable.
                logger.error("任务文件 {} 无法加载，已保留并跳过：{}", path.name, type(exc).__name__)
                continue
            tasks[task_id] = task
            if task.expires_at is None:
                accounts[task.account] = task_id
            else:
                heappush(expirations, (task.expires_at, task_id))
            if stopped:
                stopped_tasks.append(task_id)
        self._tasks, self._active_accounts, self._expirations = tasks, accounts, expirations
        self._loaded = True
        for task_id in stopped_tasks:
            try:
                task = self._tasks[task_id]
                sanitize_errors(task.status)
                sanitize_errors(task.details)
                if self._state_dir is not None and task.resume_config is not None:
                    self._write_payload_to_disk(task_id, self._serialize_task(task))
            except OSError:
                self._tasks[task_id].status["recovery_error"] = "任务已停止，但保存结果失败，请检查数据目录"

    def _serialize_task(self, task: _Task) -> str:
        try:
            return json.dumps({"version": 1, "task": self._record(task)}, ensure_ascii=False, allow_nan=False)
        except (ValueError, TypeError) as exc:
            raise OSError("保存任务恢复信息失败，请检查数据目录后重试") from exc

    def _prepare_write_locked(self, task_id: str, task: _Task):
        """Sanitize and serialize snapshot under self._lock; caller writes outside global lock."""
        sanitize_errors(task.status)
        sanitize_errors(task.details)
        if self._state_dir is None or task.resume_config is None:
            return None
        payload = self._serialize_task(task)
        task.write_seq += 1
        write_lock = self._write_locks.setdefault(task_id, threading.Lock())
        return (task_id, payload, write_lock, task.write_seq)

    def _write_payload_to_disk(self, task_id: str, payload: str) -> None:
        target = self._state_dir / (task_id + ".json")
        temporary = None
        try:
            self._state_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self._state_dir,
                prefix=target.name + ".", suffix=".tmp", delete=False,
            ) as output:
                temporary = output.name
                output.write(payload)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, target)
        except (OSError, ValueError, TypeError) as exc:
            raise OSError("保存任务恢复信息失败，请检查数据目录后重试") from exc
        finally:
            if temporary is not None:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass

    def _write_record(self, task_id: str, payload_or_task, write_lock=None, seq: int | None = None) -> None:
        """Write a serialized task snapshot to disk outside self._lock using a per-task lock."""
        if isinstance(payload_or_task, _Task):
            payload = self._serialize_task(payload_or_task)
        else:
            payload = payload_or_task
        lock = write_lock
        if lock is None:
            with self._lock:
                lock = self._write_locks.setdefault(task_id, threading.Lock())
        with lock:
            if seq is not None and seq <= self._last_written_seq.get(task_id, 0):
                return
            self._write_payload_to_disk(task_id, payload)
            if seq is not None:
                self._last_written_seq[task_id] = seq

    def _delete_record(self, task_id):
        if self._state_dir is None:
            return
        try:
            (self._state_dir / (task_id + ".json")).unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            logger.warning("清理过期任务文件 {} 失败：{}", task_id, type(exc).__name__)

    @contextmanager
    def edit(self, task_id: str, *, sanitize: Callable[[_Task], None] | None = None):
        """Yield mutable state only while the store lock is held.

        By default every error field in status and details is scrubbed after
        the edit. Hot per-chunk writers pass ``sanitize`` to scrub only the
        subtree they actually changed; API readers and checkpoints still
        sanitize full snapshots, so narrowing cannot leak unsanitized text.
        """
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            try:
                yield task
            finally:
                if sanitize is None:
                    sanitize_errors(task.status)
                    sanitize_errors(task.details)
                else:
                    sanitize(task)

    def get_status(self, task_id: str) -> dict:
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            snapshot = deepcopy(task.status)
        snapshot.setdefault("completion_stats", [])
        snapshot.setdefault("manual_review_tasks", [])
        snapshot.setdefault("captcha_prompt", None)
        snapshot.setdefault("live_preview", default_live_preview())
        sanitize_errors(snapshot)
        return snapshot

    def get_details(self, task_id: str) -> dict:
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            snapshot = deepcopy(task.details)
        snapshot.setdefault("completion_stats", [])
        snapshot.setdefault("manual_review_tasks", [])
        snapshot.setdefault("captcha_prompt", None)
        snapshot.setdefault("live_preview", default_live_preview())
        sanitize_errors(snapshot)
        return snapshot

    def get_snapshot(self, task_id: str) -> dict:
        """Return an atomic combined snapshot of status, details, completion_stats, manual_review_tasks, captcha_prompt, and live_preview."""
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            status_snap = deepcopy(task.status)
            details_snap = deepcopy(task.details)
        status_snap.setdefault("completion_stats", [])
        status_snap.setdefault("manual_review_tasks", [])
        status_snap.setdefault("captcha_prompt", None)
        status_snap.setdefault("live_preview", default_live_preview())
        details_snap.setdefault("completion_stats", deepcopy(status_snap["completion_stats"]))
        details_snap.setdefault("manual_review_tasks", deepcopy(status_snap["manual_review_tasks"]))
        details_snap.setdefault("captcha_prompt", deepcopy(status_snap["captcha_prompt"]))
        details_snap.setdefault("live_preview", deepcopy(status_snap["live_preview"]))
        sanitize_errors(status_snap)
        sanitize_errors(details_snap)
        return {
            "status": status_snap,
            "details": details_snap,
            "completion_stats": deepcopy(status_snap["completion_stats"]),
            "manual_review_tasks": deepcopy(status_snap["manual_review_tasks"]),
            "captcha_prompt": deepcopy(status_snap["captcha_prompt"]),
            "live_preview": deepcopy(status_snap["live_preview"]),
        }

    def _pause_video_preview_locked(self, task: _Task) -> None:
        now = self._wall_time()
        for container in (task.status, task.details):
            preview = container.get("live_preview")
            if isinstance(preview, dict) and isinstance(preview.get("video"), dict):
                preview["video"]["paused"] = True
                preview["video"]["updated_at"] = now

    def get_cancel_event(self, task_id: str) -> threading.Event | None:
        with self._lock:
            task = self._tasks.get(task_id)
            return task.cancel if task is not None else None

    def get_face_verify_image(self, task_id: str) -> tuple[bytes, str] | None:
        """Decode the active face-verification QR image bytes for HTTP image download."""
        import base64

        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                return None
            pending = task.status.get("pending_face_verify")
            if not isinstance(pending, dict):
                return None
            raw = str(pending.get("qr_base64") or "").strip()
        if not raw:
            return None
        mime = "image/png"
        b64_part = raw
        if raw.startswith("data:"):
            head, sep, body = raw.partition(",")
            if not sep:
                return None
            mime_candidate = head[5:].split(";", 1)[0].strip().lower()
            if mime_candidate.startswith("image/"):
                mime = mime_candidate
            b64_part = body
        try:
            decoded = base64.b64decode(b64_part, validate=False)
        except Exception:
            return None
        if not decoded:
            return None
        return decoded, mime

    def update_video_preview(
        self,
        task_id: str,
        *,
        video_id,
        title,
        stream_url="",
        mirrors=None,
        position=0.0,
        duration=0.0,
        paused=False,
        updated_at=None,
    ) -> dict:
        """Update the read-only live video preview payload for a task."""
        entry = normalize_video_preview(
            video_id=video_id,
            title=title,
            stream_url=stream_url,
            mirrors=mirrors,
            position=position,
            duration=duration,
            paused=paused,
            updated_at=updated_at,
            default_updated_at=self._wall_time(),
        )
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            if task.status.get("status") in TERMINAL_STATES:
                entry["paused"] = True
            if os.environ.get("CHAOXING_ANDROID") == "1" and not entry.get("paused"):
                existing_preview = task.status.get("live_preview")
                existing_video = existing_preview.get("video") if isinstance(existing_preview, dict) else None
                if (
                    isinstance(existing_video, dict)
                    and existing_video.get("video_id") == entry.get("video_id")
                    and not existing_video.get("paused")
                ):
                    prev_ts = float(existing_video.get("updated_at") or 0.0)
                    curr_ts = float(entry.get("updated_at") or 0.0)
                    if 0.0 <= (curr_ts - prev_ts) < 3.5:
                        return deepcopy(existing_video)
            for container in (task.status, task.details):
                preview = container.get("live_preview")
                if not isinstance(preview, dict):
                    preview = default_live_preview()
                    container["live_preview"] = preview
                preview["video"] = deepcopy(entry)
        return deepcopy(entry)

    def update_quiz_preview(
        self,
        task_id: str,
        *,
        title,
        stage,
        questions=None,
        updated_at=None,
    ) -> dict:
        """Update the read-only live quiz preview payload for a task."""
        entry = normalize_quiz_preview(
            title=title,
            stage=stage,
            questions=questions,
            updated_at=updated_at,
            default_updated_at=self._wall_time(),
        )
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            for container in (task.status, task.details):
                preview = container.get("live_preview")
                if not isinstance(preview, dict):
                    preview = default_live_preview()
                    container["live_preview"] = preview
                preview["quiz"] = deepcopy(entry)
        return deepcopy(entry)

    def clear_live_preview(self, task_id: str, *, section: str | None = None) -> dict:
        """Clear video, quiz, or both sections of a task's live_preview state."""
        if section is not None and section not in LIVE_PREVIEW_SECTIONS:
            raise ValueError(f"无效的实时预览分区: {section}")
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            for container in (task.status, task.details):
                preview = container.get("live_preview")
                if not isinstance(preview, dict):
                    preview = default_live_preview()
                    container["live_preview"] = preview
                if section is None:
                    preview["video"] = None
                    preview["quiz"] = None
                else:
                    preview[section] = None
            snapshot = deepcopy(task.status["live_preview"])
        return snapshot

    def set_completion_stats(self, task_id: str, stats: list[dict]) -> list[dict]:
        """Replace structured per-course completion_stats in both status and details."""
        normalized = _normalize_completion_stats_list(stats)
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            task.status["completion_stats"] = deepcopy(normalized)
            task.details["completion_stats"] = deepcopy(normalized)
        return deepcopy(normalized)

    def upsert_completion_stat(self, task_id: str, stat: dict) -> dict:
        """Insert or update one course completion stat keyed by `(course_id, clazz_id)`."""
        entry = normalize_completion_stat(stat)
        target_key = (entry["course_id"], entry["clazz_id"])
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            items = list(task.status.get("completion_stats") or [])
            updated = False
            for idx, existing in enumerate(items):
                if (
                    isinstance(existing, dict)
                    and str(existing.get("course_id", "")) == target_key[0]
                    and str(existing.get("clazz_id", "")) == target_key[1]
                ):
                    items[idx] = deepcopy(entry)
                    updated = True
                    break
            if not updated:
                items.append(deepcopy(entry))
            task.status["completion_stats"] = deepcopy(items)
            task.details["completion_stats"] = deepcopy(items)
        return deepcopy(entry)

    def get_completion_stats(self, task_id: str) -> list[dict]:
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            snapshot = deepcopy(task.status.get("completion_stats") or [])
        return snapshot

    def upsert_manual_review(self, task_id: str, item: dict) -> dict:
        """Insert or update a manual review entry keyed strictly by 4-tuple `(course_id, chapter_id, job_id, type)`."""
        entry = normalize_manual_review_task(item)
        target_key = manual_review_key(
            entry["course_id"], entry["chapter_id"], entry["job_id"], entry["type"]
        )
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            items = list(task.status.get("manual_review_tasks") or [])
            updated = False
            for idx, existing in enumerate(items):
                if not isinstance(existing, dict):
                    continue
                existing_key = manual_review_key(
                    existing.get("course_id"),
                    existing.get("chapter_id"),
                    existing.get("job_id"),
                    existing.get("type"),
                )
                if existing_key == target_key:
                    items[idx] = deepcopy(entry)
                    updated = True
                    break
            if not updated:
                items.append(deepcopy(entry))
            task.status["manual_review_tasks"] = deepcopy(items)
            task.details["manual_review_tasks"] = deepcopy(items)
        return deepcopy(entry)

    def resolve_manual_review(
        self,
        task_id: str,
        course_id: str,
        chapter_id: str,
        job_id: str,
        job_type: str = "workid",
    ) -> bool:
        """Resolve ONLY the manual review entry matching the exact 4-tuple key."""
        target_key = manual_review_key(course_id, chapter_id, job_id, job_type)
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            items = list(task.status.get("manual_review_tasks") or [])
            changed = False
            for existing in items:
                if not isinstance(existing, dict):
                    continue
                existing_key = manual_review_key(
                    existing.get("course_id"),
                    existing.get("chapter_id"),
                    existing.get("job_id"),
                    existing.get("type"),
                )
                if existing_key == target_key:
                    if existing.get("status") != "resolved":
                        existing["status"] = "resolved"
                        changed = True
                    break
            if changed:
                task.status["manual_review_tasks"] = deepcopy(items)
                task.details["manual_review_tasks"] = deepcopy(items)
        return changed

    def get_manual_review_tasks(self, task_id: str, *, include_resolved: bool = True) -> list[dict]:
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            items = deepcopy(task.status.get("manual_review_tasks") or [])
        sanitize_errors(items)
        if include_resolved:
            return items
        return [item for item in items if item.get("status") != "resolved"]

    def finish(self, task_id: str, status: str, *, error: str | None = None) -> None:
        if status not in TERMINAL_STATES:
            raise ValueError("Invalid terminal task status")
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            pending_write = self._finish_locked(task_id, task, status, error=error)
        if pending_write is not None:
            try:
                self._write_record(*pending_write)
            except OSError:
                # Completion must remain terminal even when storage becomes
                # unavailable. The UI exposes the durability failure.
                with self._lock:
                    cur = self._tasks.get(task_id)
                    if cur is not None:
                        cur.status["recovery_error"] = "任务已结束，但保存结果失败；重新打开时可能需要再次核对学习进度"

    def _finish_locked(self, task_id: str, task: _Task, status: str, *, error: str | None = None):
        if task.expires_at is not None:
            return None
        # Resolve the race with request_cancel under the same lock. Cleanup
        # and logger flushing may have happened after the worker chose a result.
        if task.cancel.is_set():
            status, error = "cancelled", None
            task.status.pop("error", None)
        task.status["status"] = status
        task.status["end_time"] = self._wall_time()
        task.status.pop("pending_quiz_review", None)
        task.active_review_id = None
        task.review_event.set()
        task.status.pop("pending_face_verify", None)
        task.active_face_verify_id = None
        task.face_action = "cancel"
        task.face_event.set()
        task.status.pop("captcha_prompt", None)
        task.details.pop("captcha_prompt", None)
        task.active_captcha_id = None
        pending_captcha = task.captcha_action
        if isinstance(pending_captcha, dict) and isinstance(pending_captcha.get("done_event"), threading.Event):
            pending_captcha["done_event"].set()
        task.captcha_action = {"action": "cancelled"}
        task.captcha_event.set()
        if error is not None:
            task.status["error"] = redact(error)
        task.details["active_jobs"] = {}
        task.status["live_preview"] = default_live_preview()
        task.details["live_preview"] = default_live_preview()
        task.expires_at = self._clock() + self._ttl
        heappush(self._expirations, (task.expires_at, task_id))
        if self._active_accounts.get(task.account) == task_id:
            del self._active_accounts[task.account]
        return self._prepare_write_locked(task_id, task)

    def append_log(
        self, task_id: str, message: str, *, level: str = "info",
        timestamp: float | None = None, redacted: bool = False,
    ) -> int | None:
        # 调用方已做过 patch_record 全量脱敏（task_log_sink）时可跳过二次 redact。
        text = (message if redacted else redact(message)).strip()
        if not text:
            return None
        if len(text) > self._max_message_chars:
            text = text[: self._max_message_chars - 1] + "…"
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            # Late logger messages must not revive expired or finished tasks.
            if task is None or task.expires_at is not None:
                return None
            task.sequence += 1
            task.logs.append({
                "seq": task.sequence,
                "message": text,
                "level": level,
                "timestamp": self._wall_time() if timestamp is None else timestamp,
            })
            return task.sequence

    def read_logs(self, task_id: str, after: int = 0) -> dict:
        if not isinstance(after, int) or isinstance(after, bool) or after < 0:
            raise ValueError("after must be a non-negative integer")
        with self._lock:
            self._cleanup_locked()
            task = self._tasks.get(task_id)
            if task is None:
                raise TaskNotFound(task_id)
            entries = [dict(entry) for entry in task.logs if entry["seq"] > after]
            next_cursor = max(after, task.sequence)
            truncated = bool(task.logs and after < task.logs[0]["seq"] - 1)
        return {
            "data": entries,
            "next_cursor": next_cursor,
            "truncated": truncated,
        }

    def cleanup(self) -> int:
        with self._lock:
            return self._cleanup_locked()

    def _cleanup_locked(self) -> int:
        self._load_locked()
        now = self._clock()
        removed = 0
        while self._expirations and self._expirations[0][0] <= now:
            _, task_id = heappop(self._expirations)
            self._delete_record(task_id)
            self._tasks.pop(task_id, None)
            self._write_locks.pop(task_id, None)
            self._last_written_seq.pop(task_id, None)
            removed += 1
        return removed

    def _cleanup_loop(self) -> None:
        while not self._stop.wait(self._cleanup_interval):
            self.cleanup()

    def close(self) -> None:
        self._stop.set()
        with self._lock:
            cleaner = self._cleaner
        if cleaner is not None and cleaner is not threading.current_thread():
            cleaner.join(timeout=2.0)
