# -*- coding: utf-8 -*-
"""
Web / Desktop 后台学习与课程工具任务服务层

统一承载参数校验、学习进度追踪 (`StudyProgress`)、后台任务运行与通知、
以及 Flask 路由和 AI Agent 桥接器共用的启动/恢复服务函数。
"""
import math
import os
import threading
import time
from contextvars import copy_context

from api import course_tool_tasks, study_runner, task_state
from api.ai import get_ai_config
from api.ai.config import VALID_PRIORITIES
from api.answer import normalize_submit_mode
from api.exceptions import InputFormatError, LoginError
from api.logger import logger
from api.notification import Notification
from api.privacy import redact, sanitize_errors
from api.shutdown import shutdown_manager
from api.task_logging import task_log_sink
from api.task_state import TaskNotFound


def parse_credentials(data):
    username = data.get("username")
    password = data.get("password", "")
    use_cookies = data.get("use_cookies", False)
    if not isinstance(use_cookies, bool):
        raise ValueError("use_cookies 必须为布尔值")
    if not isinstance(username, str) or not username.strip():
        raise ValueError("用户名不能为空")
    if not isinstance(password, str) or (not use_cookies and not password.strip()):
        raise ValueError("密码不能为空")
    return username.strip(), password, use_cookies


def parse_course_ids(value, *, allow_empty=False):
    if not isinstance(value, list) or (not value and not allow_empty):
        raise ValueError("请选择至少一门有效课程")
    ids = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (str, int)) or not str(item).strip():
            raise ValueError("课程 ID 格式错误")
        course_id = str(item).strip()
        if course_id not in ids:
            ids.append(course_id)
    return ids


def parse_finite_number(value, name):
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError(f"{name} 必须为有限数值")
    try:
        number = float(value)
    except (ValueError, OverflowError) as exc:
        raise ValueError(f"{name} 必须为有限数值") from exc
    if not math.isfinite(number):
        raise ValueError(f"{name} 必须为有限数值")
    return number


def close_resource(resource):
    if resource is not None:
        try:
            resource.close()
        except Exception as exc:
            logger.warning(f"清理学习资源失败: {exc}")
            return redact(exc)
    return None


def initial_study_status(
    shutdown_on_complete=False,
    include_homework=False,
    homework_submit_mode="save",
):
    return {
        "progress": 0,
        "total": 0,
        "current_course": "",
        "current_chapter": "",
        "current_task": "",
        "shutdown_on_complete": bool(shutdown_on_complete),
        "include_homework": bool(include_homework),
        "homework_submit_mode": normalize_submit_mode(homework_submit_mode),
        "completion_stats": [],
        "manual_review_tasks": [],
        "live_preview": {"video": None, "quiz": None},
        "stats": {
            "total_courses": 0, "completed_courses": 0, "failed_courses": 0,
            "skipped_courses": 0, "partial_courses": 0,
            "total_chapters": 0, "completed_chapters": 0, "empty_chapters": 0,
            "failed_chapters": 0, "skipped_chapters": 0,
            "total_tasks": 0, "completed_tasks": 0, "failed_tasks": 0, "skipped_tasks": 0,
            "total_homeworks": 0, "saved_homeworks": 0, "submitted_homeworks": 0,
            "partial_homeworks": 0, "failed_homeworks": 0, "skipped_homeworks": 0,
        },
    }


def job_count(point):
    try:
        return max(0, int(point.get("jobCount", 0)))
    except (TypeError, ValueError, OverflowError):
        return 0


def _chapter_task_stats(point, result_name):
    supplied = point.get("_task_stats")
    fields = ("total", "completed", "failed", "skipped")
    if isinstance(supplied, dict) and all(
        isinstance(supplied.get(key), int) and not isinstance(supplied[key], bool)
        and supplied[key] >= 0 for key in fields
    ):
        stats = {key: supplied[key] for key in fields}
        stats["total"] = max(stats["total"], sum(stats[key] for key in fields[1:]))
        return stats
    count = 0 if result_name == "EMPTY" else job_count(point)
    category = {"SUCCESS": "completed", "SKIPPED": "skipped"}.get(result_name, "failed")
    return {
        "total": count,
        "completed": count if category == "completed" else 0,
        "failed": count if category == "failed" else 0,
        "skipped": count if category == "skipped" else 0,
    }


class StudyProgress:
    """Update chapter counters from final results, once per chapter."""

    def __init__(self, store, task_id):
        self.store = store
        self.task_id = task_id
        self._finalized = set()
        self._points = {}

    @staticmethod
    def _course_key(course):
        return (str(course["courseId"]), str(course.get("clazzId", "")))

    @classmethod
    def _course(cls, task, course):
        course_id, clazz_id = cls._course_key(course)
        for item in task.details["courses"]:
            if str(item["id"]) == course_id and str(item.get("clazz_id", "")) == clazz_id:
                return item
        return next(item for item in task.details["courses"] if str(item["id"]) == course_id)

    @staticmethod
    def _replace_chapter(task, chapter, state, counts):
        stats = task.status["stats"]
        previous = chapter["status"]
        stats["completed_chapters"] += int(state in {"completed", "empty"}) - int(previous in {"completed", "empty"})
        for status, field in (("empty", "empty_chapters"), ("error", "failed_chapters"), ("skipped", "skipped_chapters")):
            stats[field] += int(state == status) - int(previous == status)
        for key in ("total", "completed", "failed", "skipped"):
            stats[f"{key}_tasks"] += counts[key] - chapter["task_stats"][key]
        chapter.update(status=state, has_finished=state in {"completed", "empty"}, task_stats=counts, jobCount=counts["total"])

    def set_courses(self, courses):
        with self.store.edit(self.task_id) as task:
            task.status["total"] = len(courses)
            task.status["stats"]["total_courses"] = len(courses)
            task.details["courses"] = [
                {"id": course["courseId"], "clazz_id": str(course.get("clazzId", "")),
                 "title": course["title"], "status": "pending",
                 "chapters": [], "homeworks": [], "start_time": None, "end_time": None}
                for course in courses
            ]
        for course in courses:
            self.store.upsert_completion_stat(self.task_id, {
                "course_id": str(course["courseId"]),
                "clazz_id": str(course.get("clazzId", "")),
                "title": str(course.get("title") or course["courseId"]),
                "done_chapters": 0,
                "total_chapters": 0,
                "percent": 0,
            })

    def _sync_course_completion_stat(self, course, stat=None):
        if isinstance(stat, dict):
            self.store.upsert_completion_stat(self.task_id, stat)
            return
        details = self.store.get_details(self.task_id)
        course_id, clazz_id = self._course_key(course)
        detail = None
        for item in details.get("courses") or []:
            if str(item.get("id")) == course_id and str(item.get("clazz_id", "")) == clazz_id:
                detail = item
                break
        if detail is None:
            for item in details.get("courses") or []:
                if str(item.get("id")) == course_id:
                    detail = item
                    break
        if detail is None:
            return
        chapters = detail.get("chapters") or []
        total = len(chapters)
        done = sum(1 for ch in chapters if ch.get("status") in {"completed", "empty"})
        percent = (done * 100 // total) if total > 0 else 100
        self.store.upsert_completion_stat(self.task_id, {
            "course_id": course_id,
            "clazz_id": clazz_id,
            "title": str(detail.get("title") or course.get("title") or course_id),
            "done_chapters": done,
            "total_chapters": total,
            "percent": percent,
        })

    def record_manual_review(self, item):
        return self.store.upsert_manual_review(self.task_id, item)

    def resolve_manual_review(self, course_id, chapter_id, job_id, job_type="workid"):
        return self.store.resolve_manual_review(
            self.task_id, course_id, chapter_id, job_id, job_type
        )

    def begin_course(self, course, index):
        with self.store.edit(self.task_id) as task:
            self._course(task, course).update(status="running", start_time=time.time())
            task.status.update(current_course=course["title"], current_chapter="", progress=index)

    def add_chapters(self, course, point_list):
        if not isinstance(point_list, dict):
            raise ValueError("章节列表格式错误")
        points = point_list["points"]
        if not isinstance(points, list) or any(not isinstance(point, dict) for point in points):
            raise ValueError("章节列表格式错误")
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            self._points[self._course_key(course)] = points
            task.status["stats"]["total_chapters"] += len(points)
            for point in points:
                chapter = {
                    "id": point.get("id"), "title": point.get("title", ""), "status": "pending",
                    "has_finished": False, "jobCount": 0,
                    "task_stats": {"total": 0, "completed": 0, "failed": 0, "skipped": 0},
                }
                detail["chapters"].append(chapter)
                count = job_count(point)
                finished = bool(point.get("has_finished"))
                self._replace_chapter(task, chapter, "completed" if finished else "pending", {
                    "total": count, "completed": count if finished else 0, "failed": 0, "skipped": 0,
                })
        self._sync_course_completion_stat(course)

    def chapter_start(self, course, point):
        with self.store.edit(self.task_id) as task:
            task.status.update(current_course=course.get("title", ""), current_chapter=point.get("title", ""))
            for chapter in self._course(task, course)["chapters"]:
                if chapter["id"] == point.get("id") and chapter["status"] == "pending":
                    chapter["status"] = "running"
                    break

    def chapter_result(self, course, point, result, *, allow_upgrade=False):
        result_name = getattr(result, "name", "ERROR")
        course_key = self._course_key(course)
        updated = False
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            for index, chapter in enumerate(detail["chapters"]):
                if chapter["id"] != point.get("id"):
                    continue
                key = (*course_key, index)
                if key in self._finalized:
                    if not (
                        allow_upgrade
                        and result_name in {"SUCCESS", "EMPTY"}
                        and chapter.get("status") in {"skipped", "error"}
                    ):
                        return
                state = {"SUCCESS": "completed", "EMPTY": "empty", "SKIPPED": "skipped"}.get(result_name, "error")
                counts = _chapter_task_stats(point, result_name)
                if counts["failed"]:
                    state = "error"
                elif counts["skipped"] and state in {"completed", "empty"}:
                    state = "skipped"
                self._replace_chapter(task, chapter, state, counts)
                self._finalized.add(key)
                updated = True
                break
            else:
                raise ValueError("章节结果不属于当前课程快照")
        if updated:
            self._sync_course_completion_stat(course)

    @staticmethod
    def _replace_homework(task, entry, state, fields=None):
        stats = task.status["stats"]
        previous = entry["status"]
        previous_submitted = bool(entry.get("submitted"))
        for status, field in (
            ("completed", "saved_homeworks"),
            ("partial", "partial_homeworks"),
            ("error", "failed_homeworks"),
            ("skipped", "skipped_homeworks"),
        ):
            stats[field] += int(state == status) - int(previous == status)
        entry["status"] = state
        if fields:
            entry.update(fields)
        next_submitted = bool(entry.get("submitted"))
        stats["submitted_homeworks"] = stats.get("submitted_homeworks", 0) + int(next_submitted) - int(previous_submitted)

    def begin_homework_scan(self, course):
        with self.store.edit(self.task_id) as task:
            task.status.update(
                current_course=course.get("title", ""),
                current_chapter="扫描独立作业",
            )

    def add_homeworks(self, course, homeworks):
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            hw_list = detail.setdefault("homeworks", [])
            existing_ids = {item["id"] for item in hw_list}
            added = 0
            for hw in homeworks:
                hw_id = str(hw.get("id") or "")
                if hw_id in existing_ids:
                    continue
                existing_ids.add(hw_id)
                hw_list.append({
                    "id": hw_id,
                    "name": str(hw.get("name") or hw.get("title") or "未命名作业")[:120],
                    "status": "pending",
                    "deadline": str(hw.get("deadline") or "")[:80],
                    "saved": False,
                    "submitted": False,
                    "total_questions": 0,
                    "solved_count": 0,
                    "unanswered_numbers": [],
                    "unsupported_numbers": [],
                    "undecodable_numbers": [],
                    "message": "",
                })
                added += 1
            task.status["stats"]["total_homeworks"] += added

    def homework_start(self, course, hw):
        hw_id = str(hw.get("id") or "")
        hw_name = str(hw.get("name") or hw.get("title") or "未命名作业")[:120]
        with self.store.edit(self.task_id) as task:
            task.status.update(
                current_course=course.get("title", ""),
                current_chapter=f"独立作业：{hw_name}",
            )
            for entry in self._course(task, course).get("homeworks", ()):
                if entry["id"] == hw_id and entry["status"] == "pending":
                    entry["status"] = "running"
                    break

    def homework_result(
        self,
        course,
        hw,
        state,
        *,
        saved=False,
        submitted=False,
        total_questions=0,
        solved_count=0,
        unanswered_numbers=None,
        unsupported_numbers=None,
        undecodable_numbers=None,
        message="",
    ):
        hw_id = str(hw.get("id") or "")
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            for entry in detail.get("homeworks", ()):
                if entry["id"] != hw_id:
                    continue
                self._replace_homework(task, entry, state, {
                    "saved": bool(saved),
                    "submitted": bool(submitted),
                    "total_questions": int(total_questions or 0),
                    "solved_count": int(solved_count or 0),
                    "unanswered_numbers": list(unanswered_numbers or [])[:80],
                    "unsupported_numbers": list(unsupported_numbers or [])[:80],
                    "undecodable_numbers": list(undecodable_numbers or [])[:80],
                    "message": redact(message) if message else "",
                })
                return

    def fail_homework_scan(self, course, error):
        with self.store.edit(self.task_id) as task:
            self._course(task, course)["homework_error"] = redact(error)

    def skip_homework_scan(self, course, notice):
        with self.store.edit(self.task_id) as task:
            self._course(task, course)["homework_notice"] = redact(notice)

    @staticmethod
    def _end_course(task, detail, *, failed, skipped, unconfirmed=False, has_partial=False):
        has_success = (
            any(chapter["has_finished"] or chapter["task_stats"]["completed"] for chapter in detail["chapters"])
            or any(hw.get("saved") or hw.get("submitted") for hw in detail.get("homeworks", ()))
        )
        state = "completed"
        if failed or skipped:
            state = "partial" if has_success or skipped else "error"
        if (unconfirmed or has_partial) and state == "completed":
            state = "partial"
        detail.update(status=state, end_time=time.time())
        stats = task.status["stats"]
        stats["completed_courses"] += int(state == "completed")
        stats["partial_courses"] += int(state == "partial")
        stats["failed_courses"] += int(failed)
        stats["skipped_courses"] += int(skipped)

    def finish_course(self, course, result):
        if result is None:
            raise RuntimeError("课程未返回有效学习结果")
        for chapter_task in result.tasks:
            self.chapter_result(
                course, chapter_task.point, chapter_task.result, allow_upgrade=True
            )
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            if any(chapter["status"] in {"pending", "running"} for chapter in detail["chapters"]):
                raise RuntimeError("课程存在未返回结果的章节")
            hw_items = detail.get("homeworks") or []
            hw_failed = bool(detail.get("homework_error")) or any(
                hw.get("status") == "error" for hw in hw_items
            )
            hw_partial = any(hw.get("status") == "partial" for hw in hw_items)
            hw_skipped = bool(detail.get("homework_notice")) or any(
                hw.get("status") == "skipped" for hw in hw_items
            )
            failed = bool(result.failed) or any(
                chapter["status"] == "error" or chapter["task_stats"]["failed"]
                for chapter in detail["chapters"]
            ) or hw_failed
            skipped = bool(result.skipped) or any(
                chapter["status"] == "skipped" or chapter["task_stats"]["skipped"]
                for chapter in detail["chapters"]
            ) or hw_skipped
            failed = failed or (not result.success and not skipped)
            verification = result.verification or {"status": "unknown", "reason": "未执行平台完成复核"}
            detail["verification"] = verification
            self._end_course(
                task, detail, failed=failed, skipped=skipped,
                unconfirmed=verification.get("status") != "confirmed",
                has_partial=hw_partial,
            )
        for item in getattr(result, "manual_reviews", ()) or ():
            if isinstance(item, dict):
                self.record_manual_review(item)
        self._sync_course_completion_stat(course, getattr(result, "completion_stat", None))

    def fail_course(self, course, error):
        course_key = self._course_key(course)
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            points = self._points.get(course_key, [])
            for index, chapter in enumerate(detail["chapters"]):
                key = (*course_key, index)
                if key not in self._finalized and not chapter["has_finished"]:
                    self._replace_chapter(task, chapter, "error", _chapter_task_stats(points[index], "ERROR"))
                    self._finalized.add(key)
            detail["error"] = redact(error)
            skipped = any(chapter["task_stats"]["skipped"] or chapter["status"] == "skipped" for chapter in detail["chapters"])
            self._end_course(task, detail, failed=True, skipped=skipped)
        self._sync_course_completion_stat(course)

    def video_progress(self, course, job, current_time, duration):
        now = time.time()
        # 心跳只改 active_jobs；擦洗范围收窄，避免每个心跳全树扫描 details。
        with self.store.edit(
            self.task_id,
            sanitize=lambda task: sanitize_errors(task.details.get("active_jobs")),
        ) as task:
            active = task.details["active_jobs"]
            expired = [key for key, info in active.items() if now - info["timestamp"] > 10]
            for key in expired:
                del active[key]
            course_id, clazz_id = self._course_key(course)
            active_key = f"{course_id}:{clazz_id}:{job['jobid']}" if clazz_id else f"{course_id}:{job['jobid']}"
            active[active_key] = {
                "course_name": course["title"], "job_name": job.get("name", "未知任务"),
                "job_type": job.get("type", "video"),
                "current_time": current_time, "duration": duration,
                "progress": (current_time / duration * 100) if duration > 0 else 0,
                "timestamp": now,
            }

    def cancel_remaining(self):
        with self.store.edit(self.task_id) as task:
            for detail in task.details["courses"]:
                if detail["status"] not in {"pending", "running"}:
                    continue
                for chapter in detail["chapters"]:
                    if chapter["status"] not in {"pending", "running"}:
                        continue
                    counts = dict(chapter["task_stats"])
                    counts["skipped"] += max(0, counts["total"] - sum(
                        counts[key] for key in ("completed", "failed", "skipped")
                    ))
                    self._replace_chapter(task, chapter, "skipped", counts)
                for hw in detail.get("homeworks", ()):
                    if hw.get("status") in {"pending", "running"}:
                        self._replace_homework(task, hw, "skipped", {"message": "已停止"})
                failed = (
                    any(chapter["task_stats"]["failed"] for chapter in detail["chapters"])
                    or bool(detail.get("homework_error"))
                    or any(hw.get("status") == "error" for hw in detail.get("homeworks", ()))
                )
                self._end_course(task, detail, failed=failed, skipped=True)

    def outcome(self, *, fatal=False):
        stats = self.store.get_status(self.task_id)["stats"]
        failed = (
            fatal or stats["failed_courses"] or stats["failed_chapters"]
            or stats["failed_tasks"] or stats["failed_homeworks"]
        )
        skipped = (
            stats["skipped_courses"] or stats["skipped_chapters"]
            or stats["skipped_tasks"] or stats["skipped_homeworks"]
        )
        successful = (
            stats["completed_courses"] or stats["completed_chapters"] or stats["completed_tasks"]
            or stats["saved_homeworks"] or stats["partial_homeworks"]
        )
        if failed and not successful and not skipped:
            return "error"
        return (
            "partial"
            if failed or skipped or stats["partial_courses"] or stats["partial_homeworks"]
            else "completed"
        )


_StudyProgress = StudyProgress


def _notification_message(store, task_id, outcome, error):
    status_snapshot = store.get_status(task_id)
    stats = status_snapshot["stats"]
    manual_items = [
        item for item in (status_snapshot.get("manual_review_tasks") or [])
        if isinstance(item, dict) and item.get("status") == "manual_required"
    ]
    manual_suffix = ""
    if manual_items:
        titles = "、".join(
            f"{item.get('course_title', '')}/{item.get('title', '')}".strip("/")
            for item in manual_items[:5]
        )
        more = f" 等 {len(manual_items)} 项" if len(manual_items) > 5 else ""
        manual_suffix = f"\n需人工处理的章节测验（{len(manual_items)} 项）：{titles}{more}"
    processed_hw = stats.get("saved_homeworks", 0) + stats.get("partial_homeworks", 0)
    submitted_hw = stats.get("submitted_homeworks", 0)
    saved_only_hw = max(0, processed_hw - submitted_hw)
    if submitted_hw > 0 and saved_only_hw > 0:
        hw_suffix = f"（已提交 {submitted_hw} 项、暂存 {saved_only_hw} 项独立作业）"
    elif submitted_hw > 0:
        hw_suffix = f"（已提交 {submitted_hw} 项独立作业）"
    elif saved_only_hw > 0:
        hw_suffix = f"（已暂存 {saved_only_hw} 项独立作业，请前往学习通核对后交卷）"
    else:
        hw_suffix = ""
    if outcome == "completed":
        return f"超星学习通: 所有课程学习任务已完成{hw_suffix}{manual_suffix}"
    if outcome == "cancelled":
        return (
            f"超星学习通: 学习任务已手动停止，已完成课程 {stats['completed_courses']}，"
            f"已完成任务 {stats['completed_tasks']}{hw_suffix}{manual_suffix}"
        )
    message = (
        f"超星学习通: 学习任务结束，完成课程 {stats['completed_courses']}，"
        f"失败课程 {stats['failed_courses']}，跳过课程 {stats['skipped_courses']}，"
        f"失败任务 {stats['failed_tasks']}，跳过任务 {stats['skipped_tasks']}{hw_suffix}{manual_suffix}"
    )
    return f"{message}\n{error}" if error else message


def _run_course_homeworks(chaoxing, course, tiku_config, progress, cancelled):
    """Scan and solve doable standalone homeworks governed by unified tiku submit mode."""
    from api.homework import HomeworkService

    if cancelled():
        return
    tiku = getattr(chaoxing, "tiku", None)
    if tiku is None or getattr(tiku, "DISABLE", False):
        logger.warning("课程「{}」跳过独立作业：未启用 AI 答题或外部 OCS 题库", course["title"])
        progress.skip_homework_scan(course, "未启用 AI 答题或外部 OCS 题库，已跳过独立作业处理")
        return

    # 独立作业是否自动提交受「自动提交答题」统一调控（save / review / auto）
    hw_tiku_config = dict(tiku_config) if isinstance(tiku_config, dict) else {}
    hw_mode = normalize_submit_mode(hw_tiku_config.get("submit", getattr(tiku, "SUBMIT_MODE", "save")))
    mode_label = {"auto": "自动提交模式", "review": "人工核验模式", "save": "仅保存模式"}.get(hw_mode, "仅保存模式")
    hw_service = HomeworkService(chaoxing, cancel_check=cancelled, tiku_config=hw_tiku_config)
    progress.begin_homework_scan(course)
    try:
        scanned = hw_service.list_course_homeworks(course)
    except Exception as exc:
        if cancelled():
            return
        logger.error("课程「{}」读取独立作业列表失败：{}", course["title"], exc)
        progress.fail_homework_scan(course, f"读取独立作业列表失败：{exc}")
        return

    doable = [hw for hw in scanned if hw.get("doable") is True]
    if not doable:
        logger.info("课程「{}」共检测到 {} 项独立作业，暂无待做项", course["title"], len(scanned))
        return

    logger.info("课程「{}」检测到 {} 项待做独立作业，开始按{}处理", course["title"], len(doable), mode_label)
    progress.add_homeworks(course, doable)
    for hw in doable:
        if cancelled():
            break
        progress.homework_start(course, hw)
        hw_name = str(hw.get("name") or hw.get("title") or "未命名作业")
        try:
            result = hw_service.solve_and_save_homework(course, hw, tiku=tiku)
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
            message = str(result.get("message") or "")
            progress.homework_result(
                course,
                hw,
                row_state,
                saved=bool(result.get("saved")),
                submitted=bool(result.get("submitted")),
                total_questions=int(result.get("total_questions") or 0),
                solved_count=solved_count,
                unanswered_numbers=list(result.get("unanswered_numbers") or [])[:80],
                unsupported_numbers=list(result.get("unsupported_numbers") or [])[:80],
                undecodable_numbers=list(result.get("undecodable_numbers") or [])[:80],
                message=message,
            )
            logger.info("独立作业「{}」：{}", hw_name, message)
        except Exception as exc:
            if cancelled():
                break
            logger.error("独立作业「{}」处理失败：{}", hw_name, exc)
            progress.homework_result(
                course,
                hw,
                "error",
                saved=False,
                submitted=False,
                message=str(exc),
            )


def _send_task_notification(store, task_id, notification, outcome, error):
    failure = "通知服务未确认送达"
    try:
        if notification.send(_notification_message(store, task_id, outcome, error)):
            return
    except Exception as exc:
        failure = redact(exc)
    logger.warning(f"通知发送失败: {failure}")
    try:
        with store.edit(task_id) as task:
            task.status["notification_error"] = failure
    except TaskNotFound:
        pass


def run_study_task(
    task_id,
    store,
    common_config,
    tiku_config,
    notification_config,
    *,
    notification_cls=None,
    shutdown_mgr=None,
):
    notification_factory = notification_cls or Notification
    active_shutdown = shutdown_mgr or shutdown_manager
    progress = StudyProgress(store, task_id)

    def cancelled():
        return store.is_cancelled(task_id)

    cancelled.cancel_event = store.get_cancel_event(task_id)

    chaoxing = None
    notification = None
    outcome = "error"
    error = None
    try:
        with task_log_sink(store, task_id):
            try:
                if cancelled():
                    return
                try:
                    from api.vision_ocr import ocr_context
                except ImportError:
                    from contextlib import nullcontext as ocr_context

                with ocr_context({}):
                    try:
                        try:
                            configured = notification_factory()
                            configured.config_set(notification_config or {"provider": ""})
                            notification = configured.get_notification_from_config()
                            notification.init_notification()
                        except Exception as exc:
                            notification = None
                            logger.warning(f"通知初始化失败: {exc}")
                            with store.edit(task_id) as task:
                                task.status["notification_error"] = redact(exc)

                        if cancelled():
                            return
                        manual_relogin_state = {}

                        def _notify_manual_reviews(items):
                            if not items or notification is None:
                                return
                            lines = [
                                f"- {entry.get('course_title', '')} / {entry.get('title', '')}：{entry.get('reason', '')}"
                                for entry in items[:10]
                            ]
                            msg = f"超星学习通: 以下 {len(items)} 项章节测验需人工处理\n" + "\n".join(lines)
                            try:
                                notification.send(msg)
                            except Exception as exc:
                                logger.warning("发送人工复核提醒通知失败: {}", redact(exc))

                        def _on_video_preview(payload):
                            if not isinstance(payload, dict):
                                return
                            try:
                                store.update_video_preview(
                                    task_id,
                                    video_id=payload.get("video_id", ""),
                                    title=payload.get("title", ""),
                                    stream_url=payload.get("stream_url", ""),
                                    mirrors=payload.get("mirrors"),
                                    position=payload.get("position", 0.0),
                                    duration=payload.get("duration", 0.0),
                                    paused=payload.get("paused", False),
                                    updated_at=payload.get("updated_at"),
                                )
                            except Exception as exc:
                                logger.debug("更新视频实时预览状态失败: {}", redact(exc))

                        def _on_quiz_preview(payload):
                            if not isinstance(payload, dict):
                                return
                            try:
                                store.update_quiz_preview(
                                    task_id,
                                    title=payload.get("title", ""),
                                    stage=payload.get("stage", "questions"),
                                    questions=payload.get("questions"),
                                    updated_at=payload.get("updated_at"),
                                )
                            except Exception as exc:
                                logger.debug("更新答题实时预览状态失败: {}", redact(exc))

                        common_config.update(
                            chapter_start_callback=progress.chapter_start,
                            chapter_result_callback=progress.chapter_result,
                            video_progress_callback=progress.video_progress,
                            manual_review_callback=progress.record_manual_review,
                            manual_review_resolve_callback=progress.resolve_manual_review,
                            manual_review_notify_callback=_notify_manual_reviews,
                            completion_stats_callback=lambda _c, stat: store.upsert_completion_stat(task_id, stat),
                            on_video_preview=_on_video_preview,
                            on_quiz_preview=_on_quiz_preview,
                            task_store=store,
                            task_id=task_id,
                            _manual_review_relogin_state=manual_relogin_state,
                            cancel_check=cancelled,
                            quiz_review_handler=lambda payload: store.wait_for_quiz_review(task_id, payload),
                            face_verify_handler=lambda payload: store.wait_for_face_verify(task_id, payload),
                        )
                        request_captcha_fn = getattr(store, "request_captcha", None)
                        if callable(request_captcha_fn):
                            def _captcha_handler(payload=None, **kwargs):
                                params = dict(payload) if isinstance(payload, dict) else {}
                                params.update(kwargs)
                                params.setdefault("cancel_check", cancelled)
                                return request_captcha_fn(task_id, **params)
                            common_config["captcha_handler"] = _captcha_handler
                        chaoxing = study_runner.init_chaoxing(common_config, tiku_config)
                        if cancelled():
                            return
                        result = chaoxing.login(login_with_cookies=common_config["use_cookies"])
                        if cancelled():
                            return
                        if not result["status"]:
                            raise LoginError(result.get("msg", "登录失败"))
                        courses = study_runner.filter_courses(
                            chaoxing.get_course_list(cancel_check=cancelled), common_config["course_list"], interactive=False
                        )
                        if cancelled():
                            return
                        progress.set_courses(courses)
                        for index, course in enumerate(courses):
                            if cancelled():
                                logger.warning("任务已被手动停止，剩余课程不再开始")
                                break
                            progress.begin_course(course, index)
                            try:
                                point_list = chaoxing.get_course_point(course["courseId"], course["clazzId"], course["cpi"])
                                if cancelled():
                                    break
                                progress.add_chapters(course, point_list)
                                course_result = study_runner.process_course(
                                    chaoxing, course, common_config, point_list=point_list
                                )
                                if cancelled():
                                    break
                                if common_config.get("include_homework"):
                                    _run_course_homeworks(
                                        chaoxing, course, tiku_config, progress, cancelled
                                    )
                                    if cancelled():
                                        break
                                progress.finish_course(course, course_result)
                            except Exception as exc:
                                if cancelled():
                                    break
                                logger.error(f"课程处理失败 {course['title']}: {exc}")
                                progress.fail_course(course, exc)
                            with store.edit(task_id) as task:
                                task.status["progress"] = index + 1
                        outcome = progress.outcome()
                        if outcome != "completed":
                            error = "部分课程失败、被跳过或平台完成状态未确认，请查看课程详情"
                        if cancelled():
                            # A user-requested stop is not an error, so no error text.
                            outcome, error = "cancelled", None
                    finally:
                        cleanup_error = close_resource(chaoxing)
                        if cleanup_error:
                            with store.edit(task_id) as task:
                                task.status["cleanup_error"] = cleanup_error
            except Exception as exc:
                error = redact(exc)
                outcome = progress.outcome(fatal=True)
                logger.error(f"任务执行错误: {exc}")
                if cancelled():
                    # Tearing down mid-flight can surface as an exception; the user
                    # asked for the stop, so report it as a stop.
                    outcome, error = "cancelled", None
            finally:
                # A stop may arrive while sessions or answer caches are closing.
                if cancelled():
                    outcome, error = "cancelled", None
                    progress.cancel_remaining()
    finally:
        # Publish the terminal state before any notification I/O: a slow or
        # unreachable provider must not delay the outcome the UI waits on.
        # finish is idempotent, so the outer fallback stays safe. The send's
        # logs can no longer enter task logs (append_log rejects post-finish
        # messages); failures surface through the notification_error status.
        active_shutdown.finish_task(store, task_id, outcome, error=error)
        if notification is not None:
            _send_task_notification(store, task_id, notification, outcome, error)


def launch_study_task(*args, runner=run_study_task):
    context = copy_context()
    thread = threading.Thread(
        target=context.run,
        args=(runner, *args),
        name=f"study-{args[0]}",
        daemon=True,
    )
    thread.start()
    return thread


def build_study_config(data):
    username, password, use_cookies = parse_credentials(data)
    course_list = parse_course_ids(data.get("course_list"))
    jobs = study_runner.validate_jobs(data.get("jobs", 4))
    speed = parse_finite_number(data.get("speed", 1.0), "speed")
    retry_interval = parse_finite_number(data.get("retry_interval", 1.0), "retry_interval")
    if speed <= 0:
        raise ValueError("speed 必须大于 0")
    if not 0 <= retry_interval <= 300:
        raise ValueError("retry_interval 必须在 0 到 300 秒之间")
    notopen_action = data.get("notopen_action", "retry")
    if notopen_action not in ("retry", "continue"):
        raise ValueError("Web 任务仅支持 retry 或 continue，不能交互询问")
    configs = []
    for key in ("tiku_config", "notification_config"):
        config = data.get(key, {})
        if not isinstance(config, dict):
            raise ValueError(f"{key} 必须为对象")
        configs.append(config)
    # Older front ends and recovery records still send it; tasks never use it.
    if not isinstance(data.get("ocr_config", {}), (dict, type(None))):
        raise ValueError("ocr_config 必须为对象")
    shutdown_on_complete = data.get("shutdown_on_complete", False)
    if not isinstance(shutdown_on_complete, bool):
        raise ValueError("shutdown_on_complete 必须为布尔值")
    if shutdown_on_complete and os.environ.get("CHAOXING_ANDROID") == "1":
        raise ValueError("Android 端不支持完成后自动关机")
    include_homework = data.get("include_homework", False)
    if not isinstance(include_homework, bool):
        raise ValueError("include_homework 必须为布尔值")
    parallel_media = data.get("parallel_media", False)
    if not isinstance(parallel_media, bool):
        raise ValueError("parallel_media 必须为布尔值")
    catchup_rounds = study_runner.validate_catchup_rounds(
        data.get("catchup_rounds", study_runner.DEFAULT_CATCHUP_ROUNDS)
    )
    # Older front ends and recovery records may still send force_video_time; merged into video_time tool.
    if not isinstance(data.get("force_video_time", False), bool):
        raise ValueError("force_video_time 必须为布尔值")
    common_config = {
        "username": username, "password": password, "use_cookies": use_cookies,
        "course_list": course_list, "jobs": jobs, "speed": min(2.0, max(1.0, speed)),
        "retry_interval": retry_interval, "notopen_action": notopen_action, "interactive": False,
        "shutdown_on_complete": shutdown_on_complete,
        "include_homework": include_homework,
        "parallel_media": parallel_media,
        "catchup_rounds": catchup_rounds,
    }
    return common_config, configs


def strip_tiku_ai_fields(settings):
    """Return a shallow copy of web settings without AI-owned fields in tiku_config."""
    if not isinstance(settings, dict):
        return settings
    tiku = settings.get("tiku_config")
    if not isinstance(tiku, dict):
        return dict(settings)
    cleaned_tiku = {k: v for k, v in tiku.items() if k not in ("ai_enabled", "ai_priority")}
    return {**settings, "tiku_config": cleaned_tiku}


def resolve_homework_tiku_config(data, *, load_web_config_fn):
    stored = load_web_config_fn()
    settings = stored.get("settings") if isinstance(stored, dict) else None
    base_tiku = (
        {
            k: v
            for k, v in settings.get("tiku_config").items()
            if k not in ("ai_enabled", "ai_priority")
        }
        if isinstance(settings, dict) and isinstance(settings.get("tiku_config"), dict)
        else {}
    )
    override = data.get("tiku_config")
    if override is not None:
        if not isinstance(override, dict):
            raise ValueError("tiku_config 必须为对象")
        base_tiku.update(override)
    return base_tiku


def build_tool_config(data, *, load_web_config_fn):
    username, password, use_cookies = parse_credentials(data)
    kind = data.get("task_type")
    if not isinstance(kind, str) or kind not in course_tool_tasks.TOOL_TYPES:
        raise ValueError("不支持的执行功能")
    tool_options = course_tool_tasks.parse_options(kind, data.get("tool_options", {}))
    url_mode = kind in {"read_time", "homework", "homework_list"} and "urls" in tool_options
    raw_courses = data.get("course_list")
    if url_mode and raw_courses is None:
        raw_courses = []
    course_list = parse_course_ids(raw_courses, allow_empty=url_mode)
    if url_mode and not course_list:
        parser = (
            course_tool_tasks.parse_studentstudy_url
            if kind == "read_time"
            else course_tool_tasks.parse_homework_url
        )
        course_list = list(dict.fromkeys(parser(item)["courseId"] for item in tool_options["urls"]))
    if len(course_list) > 100:
        raise ValueError("请分批选择课程，每次最多 100 门")
    if any(len(course_id) > 128 for course_id in course_list):
        raise ValueError("课程 ID 格式错误")
    shutdown_on_complete = data.get("shutdown_on_complete", False)
    if not isinstance(shutdown_on_complete, bool):
        raise ValueError("shutdown_on_complete 必须为布尔值")
    if shutdown_on_complete and os.environ.get("CHAOXING_ANDROID") == "1":
        raise ValueError("Android 端不支持完成后自动关机")
    config = {
        "username": username, "password": password, "use_cookies": use_cookies,
        "task_type": kind, "course_list": course_list,
        "tool_options": tool_options,
        "shutdown_on_complete": shutdown_on_complete if kind not in course_tool_tasks.CATALOG_TYPES else False,
    }
    if kind == "homework":
        config["tiku_config"] = resolve_homework_tiku_config(data, load_web_config_fn=load_web_config_fn)
    return config


def launch_tool_task(task_id, store, config, *, data_dir_path, login_client_factory):
    context = copy_context()
    thread = threading.Thread(
        target=context.run,
        args=(course_tool_tasks.run_tool_task, task_id, store, config, data_dir_path, login_client_factory),
        name=f"course-tool-{task_id}",
        daemon=True,
    )
    thread.start()
    return thread


class TaskLaunchError(RuntimeError):
    """Wrap a launch-time failure while retaining the created task_id."""

    def __init__(self, task_id: str, cause: Exception):
        super().__init__(str(cause))
        self.task_id = task_id
        self.cause = cause


def start_study_task(store, common_config, configs, *, launch_study=None) -> str:
    resume_keys = [
        "course_list", "jobs", "speed", "retry_interval", "notopen_action",
        "include_homework", "parallel_media",
    ]
    if "catchup_rounds" in getattr(task_state, "OPTIONAL_RESUME_FIELDS", ()):
        resume_keys.append("catchup_rounds")
    resume_config = {
        key: common_config[key]
        for key in resume_keys
        if key in common_config
    }
    resume_config.update(zip(("tiku_config", "notification_config"), configs))
    task_id = store.create(
        common_config["username"],
        initial_study_status(
            shutdown_on_complete=common_config["shutdown_on_complete"],
            include_homework=common_config["include_homework"],
            homework_submit_mode=(configs[0] if configs else {}).get("submit", "save"),
        ),
        {"courses": [], "active_jobs": {}},
        resume_config=resume_config,
    )
    launcher = launch_study or launch_study_task
    try:
        launcher(task_id, store, common_config, *configs)
    except Exception as exc:
        store.finish(task_id, "error", error=redact(exc))
        raise TaskLaunchError(task_id, exc) from exc
    return task_id


def start_course_tool_task(
    store,
    config,
    *,
    launch_tool,
    load_catalog=True,
) -> str:
    needs_catalog = (
        load_catalog
        and config["task_type"] in course_tool_tasks.RESOURCE_FLAGS
        and "source_task_id" in config["tool_options"]
    )
    resources = (
        course_tool_tasks.selected_resources(
            store, config["username"], config["course_list"], config["task_type"], config["tool_options"],
        )
        if needs_catalog
        else []
    )
    task_id = store.create(
        config["username"],
        course_tool_tasks.initial_status(config),
        course_tool_tasks.initial_details(config, resources),
        resume_config=course_tool_tasks.resume_config(config),
    )
    try:
        launch_tool(task_id, store, config)
    except Exception as exc:
        store.finish(task_id, "error", error=redact(exc))
        raise TaskLaunchError(task_id, exc) from exc
    return task_id


def resume_study_task(
    store,
    task_id,
    username,
    password,
    use_cookies,
    *,
    data_dir_path,
    login_client_factory,
    load_web_config_fn,
    launch_study=None,
    launch_tool=None,
    require_saved=False,
):
    """Unified resume workflow shared by Flask /api/task/<id>/resume and ChaoxingAgentBridge."""
    with login_client_factory(username, password) as chaoxing:
        result = chaoxing.login(login_with_cookies=use_cookies)
        if not result.get("status"):
            raise LoginError(result.get("msg", "登录会话已失效，请重新登录"))

    saved = store.get_resume_config(task_id, username)
    if saved is None:
        if require_saved:
            raise ValueError("该任务没有可恢复的断点记录（或任务未处于中断状态）")
        return {"task_id": task_id, "status": store.get_status(task_id)["status"]}

    if "task_type" in saved:
        config = build_tool_config(
            {**saved, "username": username, "password": "", "use_cookies": True},
            load_web_config_fn=load_web_config_fn,
        )
        if config["task_type"] in {"visits", "homework", *course_tool_tasks.TIMED_TOOLS}:
            # A sent request may have reached Chaoxing before the process
            # died. Keep the last acknowledgement without replaying it.
            store.finish(
                task_id,
                "partial",
                error="上次执行被程序退出中断，已保留执行记录。为避免重复累计或重复暂存，请核对平台状态后重新开始。",
            )
        else:
            details = course_tool_tasks.restored_details(config, store.get_details(task_id), data_dir_path, task_id)
            claimed = store.resume(task_id, username, course_tool_tasks.initial_status(config, details), details)
            if claimed is not None:
                try:
                    if launch_tool is not None:
                        launch_tool(task_id, store, config)
                    else:
                        launch_tool_task(
                            task_id, store, config,
                            data_dir_path=data_dir_path,
                            login_client_factory=login_client_factory,
                        )
                except Exception as exc:
                    store.interrupt(task_id, redact(exc))
                    raise
        return {"task_id": task_id, "status": store.get_status(task_id)["status"]}

    # Revalidate disk data and use the refreshed account cookies. Login
    # passwords never enter the persisted execution recipe.
    common_config, configs = build_study_config({
        **saved, "username": username, "password": "", "use_cookies": True,
    })
    claimed = store.resume(
        task_id,
        username,
        initial_study_status(
            include_homework=common_config["include_homework"],
            homework_submit_mode=(configs[0] if configs else {}).get("submit", "save"),
        ),
        {"courses": [], "active_jobs": {}},
    )
    if claimed is not None:
        launcher = launch_study or launch_study_task
        try:
            launcher(task_id, store, common_config, *configs)
        except Exception as exc:
            store.interrupt(task_id, redact(exc))
            raise
    return {"task_id": task_id, "status": store.get_status(task_id)["status"]}


def parse_bool_flag(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes"):
            return True
        if low in ("false", "0", "no"):
            return False
    return None


def sync_ai_engine_from_tiku(tiku_cfg, *, get_ai_config_fn=None) -> None:
    """Keep ai_config.json engine cooperation fields aligned with web tiku_config."""
    if not isinstance(tiku_cfg, dict):
        return
    engine_patch = {}
    if "ai_enabled" in tiku_cfg:
        parsed = parse_bool_flag(tiku_cfg.get("ai_enabled"))
        if parsed is not None:
            engine_patch["enabled"] = parsed
    if "ai_priority" in tiku_cfg:
        raw_priority = str(tiku_cfg.get("ai_priority") or "").strip()
        if raw_priority in VALID_PRIORITIES:
            engine_patch["priority"] = raw_priority
    if engine_patch:
        try:
            (get_ai_config_fn or get_ai_config)().update({"engine": engine_patch})
        except Exception as exc:
            logger.warning(f"同步 AI 题库协同配置失败: {exc}")


def enrich_web_config_with_ai_engine(data: dict, *, get_ai_config_fn=None) -> dict:
    data.pop("selectedCourses", None)
    try:
        ai_store = (get_ai_config_fn or get_ai_config)()
        settings = data.get("settings")
        legacy_tiku = settings.get("tiku_config") if isinstance(settings, dict) else None
        config_path = getattr(ai_store, "config_path", None)
        if (
            isinstance(config_path, str)
            and config_path
            and not os.path.isfile(config_path)
            and isinstance(legacy_tiku, dict)
            and ("ai_enabled" in legacy_tiku or "ai_priority" in legacy_tiku)
        ):
            sync_ai_engine_from_tiku(legacy_tiku, get_ai_config_fn=lambda: ai_store)

        ai_engine = ai_store.load().get("engine", {})
        ai_enabled = bool(ai_engine.get("enabled", False))
        ai_priority = ai_engine.get("priority", "local_ocs_ai")
        if ai_priority not in VALID_PRIORITIES:
            ai_priority = "local_ocs_ai"
        data["aiEngine"] = {"enabled": ai_enabled, "priority": ai_priority}
        if isinstance(settings, dict) and isinstance(settings.get("tiku_config"), dict):
            tiku = dict(settings["tiku_config"])
            tiku["ai_enabled"] = ai_enabled
            tiku["ai_priority"] = ai_priority
            data["settings"] = {**settings, "tiku_config": tiku}
    except Exception as exc:
        logger.warning(f"读取 AI 题库协同配置失败: {exc}")
    return data


def parse_web_config_update(data: dict) -> dict:
    if "settings" in data:
        if not isinstance(data["settings"], dict):
            raise ValueError("settings 必须为对象")
        if "parallel_media" in data["settings"] and not isinstance(data["settings"]["parallel_media"], bool):
            raise ValueError("parallel_media 必须为布尔值")
        if "catchup_rounds" in data["settings"]:
            raw_catchup = data["settings"]["catchup_rounds"]
            if raw_catchup is None or isinstance(raw_catchup, bool):
                raise ValueError("catchup_rounds 必须为非负整数")
            try:
                data["settings"]["catchup_rounds"] = study_runner.validate_catchup_rounds(raw_catchup)
            except InputFormatError as exc:
                raise ValueError(str(exc)) from exc
    selections = data.get("selectedCoursesByAccount", {})
    if not isinstance(selections, dict):
        raise ValueError("selectedCoursesByAccount 必须为对象")
    normalized = {}
    for account, ids in selections.items():
        if not isinstance(account, str) or not account.strip():
            raise ValueError("选课配置缺少账号")
        normalized[account.strip()] = parse_course_ids(ids, allow_empty=True)
    return normalized


def parse_quiz_review_decision(data: dict) -> tuple[str, dict]:
    username = data.get("username")
    if not isinstance(username, str) or not username.strip():
        raise ValueError("提交核验结果需要当前账号")
    action = data.get("action")
    if not isinstance(action, str) or action.strip().lower() not in ("submit", "save_only", "skip"):
        raise ValueError("action 必须为 submit、save_only 或 skip")
    review_id = data.get("review_id")
    if review_id is not None and not isinstance(review_id, str):
        raise ValueError("review_id 格式错误")
    raw_edits = data.get("editedAnswers", {})
    if raw_edits is None:
        raw_edits = {}
    if not isinstance(raw_edits, dict):
        raise ValueError("editedAnswers 必须为对象")
    edited_answers = {}
    for k, v in raw_edits.items():
        if not isinstance(k, str) or not k.strip():
            raise ValueError("editedAnswers 包含无效题号")
        if v is not None and not isinstance(v, (str, int, float)):
            raise ValueError("editedAnswers 答案格式错误")
        edited_answers[k.strip()] = "" if v is None else str(v)
    save_corrections = data.get("saveCorrections", False)
    if not isinstance(save_corrections, bool):
        raise ValueError("saveCorrections 必须为布尔值")
    decision = {
        "action": action.strip().lower(),
        "review_id": review_id.strip() if isinstance(review_id, str) and review_id.strip() else None,
        "editedAnswers": edited_answers,
        "saveCorrections": save_corrections,
    }
    return username.strip(), decision


def parse_face_verify_action(data: dict) -> tuple[str, str, str | None]:
    username = data.get("username")
    if not isinstance(username, str) or not username.strip():
        raise ValueError("处理人脸验证需要当前账号")
    action = data.get("action")
    if not isinstance(action, str) or action.strip().lower() not in ("skip",):
        raise ValueError("action 必须为 skip")
    verify_id = data.get("verify_id")
    if verify_id is not None and not isinstance(verify_id, str):
        raise ValueError("verify_id 格式错误")
    normalized_id = verify_id.strip() if isinstance(verify_id, str) and verify_id.strip() else None
    return username.strip(), action.strip().lower(), normalized_id


def parse_captcha_action(payload: dict) -> tuple[str, str, str, str]:
    """Validate POST /api/task/<task_id>/captcha payload -> (username, action, code, captcha_id)."""
    if not isinstance(payload, dict):
        raise ValueError("请求必须为 JSON 对象")
    username = payload.get("username")
    if not isinstance(username, str) or not username.strip():
        raise ValueError("处理验证码需要当前账号")
    raw_action = payload.get("action")
    if not isinstance(raw_action, str):
        raise ValueError("action 必须为 submit、refresh 或 skip")
    action = raw_action.strip().lower()
    if action not in ("submit", "refresh", "skip"):
        raise ValueError("action 必须为 submit、refresh 或 skip")
    raw_code = payload.get("code")
    if raw_code is None:
        code = ""
    elif isinstance(raw_code, str):
        code = raw_code.strip()
    else:
        raise ValueError("code 必须为字符串")
    if action == "submit" and not code:
        raise ValueError("提交验证码时 code 不能为空")
    raw_captcha_id = payload.get("captcha_id")
    if raw_captcha_id is None:
        captcha_id = ""
    elif isinstance(raw_captcha_id, str):
        captcha_id = raw_captcha_id.strip()
    else:
        raise ValueError("captcha_id 格式错误")
    return username.strip(), action, code, captcha_id


def _parse_required_id(value, label: str) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValueError(f"{label}格式无效")
    cleaned = str(value).strip()
    if not cleaned:
        raise ValueError(f"{label}不能为空")
    return cleaned


def _parse_optional_id(value, label: str) -> str:
    if value is None:
        return ""
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValueError(f"{label}格式无效")
    return str(value).strip()


def parse_course_statistics_request(data: dict) -> tuple[str, str, bool, dict]:
    """Validate POST /api/course/statistics payload -> (username, password, use_cookies, course_spec)."""
    username, password, use_cookies = parse_credentials(data)
    raw_course = data.get("course")
    if raw_course is not None:
        if not isinstance(raw_course, dict):
            raise ValueError("course 必须为对象")
        raw_course_id = raw_course.get("courseId") if "courseId" in raw_course else raw_course.get("course_id")
        raw_clazz_id = raw_course.get("clazzId") if "clazzId" in raw_course else raw_course.get("clazz_id")
        raw_cpi = raw_course.get("cpi")
        raw_title = raw_course.get("title", "")
    else:
        raw_course_id = data.get("course_id") if "course_id" in data else data.get("courseId")
        raw_clazz_id = data.get("clazz_id") if "clazz_id" in data else data.get("clazzId")
        raw_cpi = data.get("cpi")
        raw_title = data.get("title", "")

    course_id = _parse_required_id(raw_course_id, "course_id")
    clazz_id = _parse_required_id(raw_clazz_id, "clazz_id")
    cpi = _parse_optional_id(raw_cpi, "cpi")
    title = str(raw_title).strip() if isinstance(raw_title, str) else ""
    course_spec = {
        "courseId": course_id,
        "clazzId": clazz_id,
        "cpi": cpi,
        "title": title,
    }
    return username, password, use_cookies, course_spec
