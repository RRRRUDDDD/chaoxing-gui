import os
import sys

# Validate the actual frozen OCR payload before Flask, logging or account state
# is initialized. This diagnostic is also safe in a console=False executable.
if __name__ == "__main__" and sys.argv[1:2] == ["--check-captcha-ocr"]:
    if len(sys.argv) not in (2, 3):
        raise SystemExit(2)
    from api.captcha_ocr import check_captcha_ocr
    raise SystemExit(check_captcha_ocr(sys.argv[2] if len(sys.argv) == 3 else None))

from flask import Flask, request, jsonify, send_from_directory
from werkzeug.exceptions import NotFound
from flask_cors import CORS
import threading
import time
import json
import logging
import atexit
import math
from contextlib import contextmanager
from contextvars import copy_context
from typing import Dict
import webbrowser
import socket

# 确定静态文件目录（支持便携版）
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)
STATIC_DIR = os.path.join(SCRIPT_DIR, "web", "dist")

from api.base import Chaoxing, Account
from api.answer import Tiku, normalize_submit_mode
from api.exceptions import InputFormatError, LoginError
from api.logger import logger
from api.paths import data_dir
from api.privacy import redact, sanitize_errors
from api.task_logging import task_log_sink
from api.notification import Notification
from api.shutdown import shutdown_manager
from api.task_state import TaskAlreadyRunning, TaskNotFound, TaskStore
from api import course_tool_tasks
from api.ai import init_ai_runtime, shutdown_ai_runtime, ai_blueprint, get_ai_config
from api.ai.config import VALID_PRIORITIES
import main as main_module

# === 托盘图标相关导入 ===
try:
    from pystray import Icon, Menu, MenuItem
    from PIL import Image, ImageDraw
    TRAY_AVAILABLE = True
except ImportError:
    TRAY_AVAILABLE = False
    logger.warning("pystray 未安装，托盘图标功能不可用")


# 如果存在构建好的前端，则使用静态文件服务
if os.path.exists(STATIC_DIR):
    app = Flask(__name__, static_folder=STATIC_DIR, static_url_path='')
else:
    app = Flask(__name__)

# === 环境变量：桌面版无头模式 ===
HEADLESS = os.environ.get("CHAOXING_HEADLESS") == "1"
TAURI_MODE = os.environ.get("CHAOXING_TAURI") == "1"
PORT = 0 if TAURI_MODE else int(os.environ.get("CHAOXING_PORT", "5000"))
if TAURI_MODE or HEADLESS:
    # The desktop host polls several times a second; one access line per poll
    # would fill backend.log.
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
# 仅限本机访问时也绑定回环地址, 避免局域网内其他设备访问控制台/配置接口
HOST = "127.0.0.1"
# CORS 限定为本机来源, 防止用户浏览器中打开的任意网页跨域读取配置接口
if not TAURI_MODE:
    CORS(app, origins=[f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"])
# 桌面宿主指定数据目录；独立 exe 写到程序旁，开发模式写到脚本目录。
DATA_DIR = data_dir()

# Web 配置文件路径
CONFIG_FILE = os.path.join(DATA_DIR, "web_config.json")


config_lock = threading.RLock()
task_store = TaskStore(cleanup_interval=60, state_file=os.path.join(DATA_DIR, "study_tasks.json"))
atexit.register(task_store.close)
atexit.register(shutdown_ai_runtime)
app.register_blueprint(ai_blueprint(get_chaoxing_bridge=lambda: chaoxing_agent_bridge))


def load_web_config() -> Dict:
    """Read a complete configuration snapshot."""
    with config_lock:
        try:
            with open(CONFIG_FILE, "r", encoding="utf-8") as config_file:
                data = json.load(config_file)
                return data if isinstance(data, dict) else {}
        except FileNotFoundError:
            return {}
        except Exception as exc:
            logger.error(f"读取 Web 配置失败: {exc}")
            return {}


def save_web_config(data: Dict) -> bool:
    """Atomically save configuration under the same lock used for merging."""
    with config_lock:
        try:
            parent = os.path.dirname(CONFIG_FILE)
            if parent:
                os.makedirs(parent, exist_ok=True)
            tmp_path = CONFIG_FILE + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as config_file:
                json.dump(data, config_file, ensure_ascii=False, indent=2)
            os.replace(tmp_path, CONFIG_FILE)
            return True
        except Exception as exc:
            logger.error(f"保存 Web 配置失败: {exc}")
            return False


def _json_body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ValueError("请求必须为 JSON 对象")
    return data


def _credentials(data):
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


def _course_ids(value, *, allow_empty=False):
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


def _finite_number(value, name):
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError(f"{name} 必须为有限数值")
    try:
        number = float(value)
    except (ValueError, OverflowError) as exc:
        raise ValueError(f"{name} 必须为有限数值") from exc
    if not math.isfinite(number):
        raise ValueError(f"{name} 必须为有限数值")
    return number


def _close_resource(resource):
    if resource is not None:
        try:
            resource.close()
        except Exception as exc:
            logger.warning(f"清理学习资源失败: {exc}")
            return redact(exc)
    return None


@contextmanager
def _login_client(username, password):
    tiku = Tiku()
    chaoxing = None
    try:
        chaoxing = Chaoxing(account=Account(username, password), tiku=tiku, query_delay=0)
        yield chaoxing
    finally:
        _close_resource(chaoxing if chaoxing is not None else tiku)


@app.route('/api/login', methods=['POST'])
def login():
    try:
        username, password, use_cookies = _credentials(_json_body())
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    try:
        with _login_client(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result["status"]:
                return jsonify({"status": False, "msg": result.get("msg", "登录失败")}), 401
            return jsonify({"status": True, "msg": "登录成功", "data": {"username": username}})
    except Exception as exc:
        logger.error(f"登录错误: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500


@app.route('/api/courses', methods=['POST'])
def get_courses():
    try:
        username, password, use_cookies = _credentials(_json_body())
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    try:
        with _login_client(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result["status"]:
                return jsonify({"status": False, "msg": result.get("msg", "登录失败")}), 401
            return jsonify({"status": True, "data": chaoxing.get_course_list()})
    except Exception as exc:
        logger.error(f"获取课程列表错误: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500


def _parse_bool_flag(value):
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


def _sync_ai_engine_from_tiku(tiku_cfg) -> None:
    """Keep ai_config.json engine cooperation fields aligned with web tiku_config."""
    if not isinstance(tiku_cfg, dict):
        return
    engine_patch = {}
    if "ai_enabled" in tiku_cfg:
        parsed = _parse_bool_flag(tiku_cfg.get("ai_enabled"))
        if parsed is not None:
            engine_patch["enabled"] = parsed
    if "ai_priority" in tiku_cfg:
        raw_priority = str(tiku_cfg.get("ai_priority") or "").strip()
        if raw_priority in VALID_PRIORITIES:
            engine_patch["priority"] = raw_priority
    if engine_patch:
        try:
            get_ai_config().update({"engine": engine_patch})
        except Exception as exc:
            logger.warning(f"同步 AI 题库协同配置失败: {exc}")


@app.route('/api/config', methods=['GET', 'POST'])
def web_config():
    if request.method == 'GET':
        data = load_web_config()
        data.pop("selectedCourses", None)
        try:
            ai_engine = get_ai_config().load().get("engine", {})
            ai_enabled = bool(ai_engine.get("enabled", False))
            ai_priority = ai_engine.get("priority", "local_ocs_ai")
            if ai_priority not in VALID_PRIORITIES:
                ai_priority = "local_ocs_ai"
            data["aiEngine"] = {"enabled": ai_enabled, "priority": ai_priority}
            settings = data.get("settings")
            if isinstance(settings, dict) and isinstance(settings.get("tiku_config"), dict):
                tiku = dict(settings["tiku_config"])
                tiku["ai_enabled"] = ai_enabled
                tiku["ai_priority"] = ai_priority
                data["settings"] = {**settings, "tiku_config": tiku}
        except Exception as exc:
            logger.warning(f"读取 AI 题库协同配置失败: {exc}")
        return jsonify({"status": True, "data": data})
    try:
        data = _json_body()
        if "settings" in data and not isinstance(data["settings"], dict):
            raise ValueError("settings 必须为对象")
        selections = data.get("selectedCoursesByAccount", {})
        if not isinstance(selections, dict):
            raise ValueError("selectedCoursesByAccount 必须为对象")
        normalized = {}
        for account, ids in selections.items():
            if not isinstance(account, str) or not account.strip():
                raise ValueError("选课配置缺少账号")
            normalized[account.strip()] = _course_ids(ids, allow_empty=True)
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400

    with config_lock:
        stored = load_web_config()
        stored.pop("selectedCourses", None)
        if "settings" in data:
            stored["settings"] = data["settings"]
        accounts = stored.get("selectedCoursesByAccount", {})
        accounts = dict(accounts) if isinstance(accounts, dict) else {}
        accounts.update(normalized)
        stored["selectedCoursesByAccount"] = accounts
        if not save_web_config(stored):
            return jsonify({"status": False, "msg": "保存失败"}), 500
        if "settings" in data:
            _sync_ai_engine_from_tiku(data["settings"].get("tiku_config"))
    return jsonify({"status": True, "msg": "保存成功"})


def _initial_status(shutdown_on_complete=False, include_homework=False, homework_submit_mode="save"):
    return {
        "progress": 0, "total": 0,
        "current_course": "", "current_chapter": "", "current_task": "",
        "shutdown_on_complete": bool(shutdown_on_complete),
        "include_homework": bool(include_homework),
        "homework_submit_mode": normalize_submit_mode(homework_submit_mode),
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


def _job_count(point):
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
    count = 0 if result_name == "EMPTY" else _job_count(point)
    category = {"SUCCESS": "completed", "SKIPPED": "skipped"}.get(result_name, "failed")
    return {
        "total": count,
        "completed": count if category == "completed" else 0,
        "failed": count if category == "failed" else 0,
        "skipped": count if category == "skipped" else 0,
    }


class _StudyProgress:
    """Update chapter counters from final results, once per chapter."""

    def __init__(self, store, task_id):
        self.store = store
        self.task_id = task_id
        self._finalized = set()
        self._points = {}

    @staticmethod
    def _course(task, course):
        return next(item for item in task.details["courses"] if str(item["id"]) == str(course["courseId"]))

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
                {"id": course["courseId"], "title": course["title"], "status": "pending",
                 "chapters": [], "homeworks": [], "start_time": None, "end_time": None}
                for course in courses
            ]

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
            self._points[str(course["courseId"])] = points
            task.status["stats"]["total_chapters"] += len(points)
            for point in points:
                chapter = {
                    "id": point.get("id"), "title": point.get("title", ""), "status": "pending",
                    "has_finished": False, "jobCount": 0,
                    "task_stats": {"total": 0, "completed": 0, "failed": 0, "skipped": 0},
                }
                detail["chapters"].append(chapter)
                count = _job_count(point)
                finished = bool(point.get("has_finished"))
                self._replace_chapter(task, chapter, "completed" if finished else "pending", {
                    "total": count, "completed": count if finished else 0, "failed": 0, "skipped": 0,
                })

    def chapter_start(self, course, point):
        with self.store.edit(self.task_id) as task:
            task.status.update(current_course=course.get("title", ""), current_chapter=point.get("title", ""))
            for chapter in self._course(task, course)["chapters"]:
                if chapter["id"] == point.get("id") and chapter["status"] == "pending":
                    chapter["status"] = "running"
                    break

    def chapter_result(self, course, point, result):
        result_name = getattr(result, "name", "ERROR")
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            for index, chapter in enumerate(detail["chapters"]):
                if chapter["id"] != point.get("id"):
                    continue
                key = (str(course["courseId"]), index)
                if key in self._finalized:
                    return
                state = {"SUCCESS": "completed", "EMPTY": "empty", "SKIPPED": "skipped"}.get(result_name, "error")
                counts = _chapter_task_stats(point, result_name)
                if counts["failed"]:
                    state = "error"
                elif counts["skipped"] and state in {"completed", "empty"}:
                    state = "skipped"
                self._replace_chapter(task, chapter, state, counts)
                self._finalized.add(key)
                return
            raise ValueError("章节结果不属于当前课程快照")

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
            self.chapter_result(course, chapter_task.point, chapter_task.result)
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

    def fail_course(self, course, error):
        with self.store.edit(self.task_id) as task:
            detail = self._course(task, course)
            points = self._points.get(str(course["courseId"]), [])
            for index, chapter in enumerate(detail["chapters"]):
                key = (str(course["courseId"]), index)
                if key not in self._finalized and not chapter["has_finished"]:
                    self._replace_chapter(task, chapter, "error", _chapter_task_stats(points[index], "ERROR"))
                    self._finalized.add(key)
            detail["error"] = redact(error)
            skipped = any(chapter["task_stats"]["skipped"] or chapter["status"] == "skipped" for chapter in detail["chapters"])
            self._end_course(task, detail, failed=True, skipped=skipped)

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
            active[f"{course['courseId']}:{job['jobid']}"] = {
                "course_name": course["title"], "job_name": job.get("name", "未知任务"),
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


def _notification_message(store, task_id, outcome, error):
    stats = store.get_status(task_id)["stats"]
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
        return f"超星学习通: 所有课程学习任务已完成{hw_suffix}"
    if outcome == "cancelled":
        return (
            f"超星学习通: 学习任务已手动停止，已完成课程 {stats['completed_courses']}，"
            f"已完成任务 {stats['completed_tasks']}{hw_suffix}"
        )
    message = (
        f"超星学习通: 学习任务结束，完成课程 {stats['completed_courses']}，"
        f"失败课程 {stats['failed_courses']}，跳过课程 {stats['skipped_courses']}，"
        f"失败任务 {stats['failed_tasks']}，跳过任务 {stats['skipped_tasks']}{hw_suffix}"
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


def _run_study_task(task_id, store, common_config, tiku_config, notification_config):
    progress = _StudyProgress(store, task_id)

    def cancelled():
        return store.is_cancelled(task_id)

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
                            configured = Notification()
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
                        common_config.update(
                            chapter_start_callback=progress.chapter_start,
                            chapter_result_callback=progress.chapter_result,
                            video_progress_callback=progress.video_progress,
                            cancel_check=cancelled,
                            quiz_review_handler=lambda payload: store.wait_for_quiz_review(task_id, payload),
                        )
                        chaoxing = main_module.init_chaoxing(common_config, tiku_config)
                        if cancelled():
                            return
                        result = chaoxing.login(login_with_cookies=common_config["use_cookies"])
                        if cancelled():
                            return
                        if not result["status"]:
                            raise LoginError(result.get("msg", "登录失败"))
                        courses = main_module.filter_courses(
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
                                course_result = main_module.process_course(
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
                        cleanup_error = _close_resource(chaoxing)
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
        shutdown_manager.finish_task(store, task_id, outcome, error=error)
        if notification is not None:
            _send_task_notification(store, task_id, notification, outcome, error)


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


def _launch_study_task(*args):
    context = copy_context()
    thread = threading.Thread(
        target=context.run, args=(_run_study_task, *args),
        name=f"study-{args[0]}", daemon=True,
    )
    thread.start()
    return thread


def _study_config(data):
    username, password, use_cookies = _credentials(data)
    course_list = _course_ids(data.get("course_list"))
    jobs = main_module.validate_jobs(data.get("jobs", 4))
    speed = _finite_number(data.get("speed", 1.0), "speed")
    retry_interval = _finite_number(data.get("retry_interval", 1.0), "retry_interval")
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
    include_homework = data.get("include_homework", False)
    if not isinstance(include_homework, bool):
        raise ValueError("include_homework 必须为布尔值")
    common_config = {
        "username": username, "password": password, "use_cookies": use_cookies,
        "course_list": course_list, "jobs": jobs, "speed": min(2.0, max(1.0, speed)),
        "retry_interval": retry_interval, "notopen_action": notopen_action, "interactive": False,
        "shutdown_on_complete": shutdown_on_complete,
        "include_homework": include_homework,
    }
    return common_config, configs


def _resolve_homework_tiku_config(data):
    stored = load_web_config()
    settings = stored.get("settings") if isinstance(stored, dict) else None
    base_tiku = dict(settings.get("tiku_config")) if isinstance(settings, dict) and isinstance(settings.get("tiku_config"), dict) else {}
    override = data.get("tiku_config")
    if override is not None:
        if not isinstance(override, dict):
            raise ValueError("tiku_config 必须为对象")
        base_tiku.update(override)
    return base_tiku


def _tool_config(data):
    username, password, use_cookies = _credentials(data)
    kind = data.get("task_type")
    if not isinstance(kind, str) or kind not in course_tool_tasks.TOOL_TYPES:
        raise ValueError("不支持的执行功能")
    tool_options = course_tool_tasks.parse_options(kind, data.get("tool_options", {}))
    url_mode = kind == "read_time" and "urls" in tool_options
    raw_courses = data.get("course_list")
    if url_mode and raw_courses is None:
        raw_courses = []
    course_list = _course_ids(raw_courses, allow_empty=url_mode)
    if url_mode and not course_list:
        course_list = list(dict.fromkeys(
            course_tool_tasks.parse_studentstudy_url(item)["courseId"] for item in tool_options["urls"]
        ))
    if len(course_list) > 100:
        raise ValueError("请分批选择课程，每次最多 100 门")
    if any(len(course_id) > 128 for course_id in course_list):
        raise ValueError("课程 ID 格式错误")
    shutdown_on_complete = data.get("shutdown_on_complete", False)
    if not isinstance(shutdown_on_complete, bool):
        raise ValueError("shutdown_on_complete 必须为布尔值")
    config = {
        "username": username, "password": password, "use_cookies": use_cookies,
        "task_type": kind, "course_list": course_list,
        "tool_options": tool_options,
        "shutdown_on_complete": shutdown_on_complete if kind not in course_tool_tasks.CATALOG_TYPES else False,
    }
    if kind == "homework":
        config["tiku_config"] = _resolve_homework_tiku_config(data)
    return config


def _launch_tool_task(task_id, store, config):
    context = copy_context()
    thread = threading.Thread(
        target=context.run,
        args=(course_tool_tasks.run_tool_task, task_id, store, config, DATA_DIR, _login_client),
        name=f"course-tool-{task_id}", daemon=True,
    )
    thread.start()
    return thread


def _start_course_tool(data):
    config = _tool_config(data)
    store = task_store
    try:
        needs_catalog = (
            config["task_type"] in course_tool_tasks.RESOURCE_FLAGS
            and "source_task_id" in config["tool_options"]
        )
        resources = course_tool_tasks.selected_resources(
            store, config["username"], config["course_list"], config["task_type"], config["tool_options"],
        ) if needs_catalog else []
        task_id = store.create(
            config["username"], course_tool_tasks.initial_status(config),
            course_tool_tasks.initial_details(config, resources),
            resume_config=course_tool_tasks.resume_config(config),
        )
    except TaskNotFound:
        label = "作业" if config["task_type"] == "homework" else "资源"
        return jsonify({"status": False, "msg": f"{label}列表已过期或不属于当前账号，请重新读取{label}"}), 404
    except TaskAlreadyRunning as exc:
        return jsonify({"status": False, "msg": redact(exc), "data": {"task_id": exc.task_id}}), 409
    except ValueError:
        raise
    except Exception as exc:
        logger.error(f"创建课程工具任务失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500
    try:
        _launch_tool_task(task_id, store, config)
    except Exception as exc:
        store.finish(task_id, "error", error=redact(exc))
        logger.error(f"启动课程工具失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc), "data": {"task_id": task_id}}), 500
    return jsonify({"status": True, "data": {"task_id": task_id}})


@app.route('/api/start', methods=['POST'])
def start_study():
    try:
        data = _json_body()
        if data.get("task_type", "study") != "study":
            return _start_course_tool(data)
        common_config, configs = _study_config(data)
    except (ValueError, InputFormatError) as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400

    store = task_store
    try:
        resume_config = {
            key: common_config[key]
            for key in ("course_list", "jobs", "speed", "retry_interval", "notopen_action", "include_homework")
        }
        resume_config.update(zip(("tiku_config", "notification_config"), configs))
        task_id = store.create(
            common_config["username"],
            _initial_status(
                shutdown_on_complete=common_config["shutdown_on_complete"],
                include_homework=common_config["include_homework"],
                homework_submit_mode=(configs[0] if configs else {}).get("submit", "save"),
            ),
            {"courses": [], "active_jobs": {}},
            resume_config=resume_config,
        )
    except TaskAlreadyRunning as exc:
        return jsonify({"status": False, "msg": redact(exc), "data": {"task_id": exc.task_id}}), 409
    except Exception as exc:
        logger.error(f"创建任务失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500
    try:
        _launch_study_task(task_id, store, common_config, *configs)
    except Exception as exc:
        store.finish(task_id, "error", error=redact(exc))
        logger.error(f"启动任务错误: {exc}")
        return jsonify({"status": False, "msg": redact(exc), "data": {"task_id": task_id}}), 500
    return jsonify({"status": True, "data": {"task_id": task_id}})


@app.route('/api/homework/list', methods=['POST'])
def start_homework_list():
    """Scan standalone homeworks for selected courses as a background task."""
    try:
        data = _json_body()
        payload = {**data, "task_type": "homework_list", "tool_options": {}}
        return _start_course_tool(payload)
    except (ValueError, InputFormatError) as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400


@app.route('/api/homework/run', methods=['POST'])
def start_homework_run():
    """Solve selected standalone homeworks governed by unified tiku submit settings."""
    try:
        data = _json_body()
        raw_options = data.get("tool_options")
        if raw_options is not None and not isinstance(raw_options, dict):
            raise ValueError("tool_options 必须为对象")
        merged_options = dict(raw_options or {})
        for key in ("source_task_id", "homework_ids", "resource_ids"):
            if key in data and key not in merged_options:
                merged_options[key] = data[key]
        payload = {**data, "task_type": "homework", "tool_options": merged_options}
        return _start_course_tool(payload)
    except (ValueError, InputFormatError) as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400


@app.route('/api/task/<task_id>/resume', methods=['POST'])
def resume_study(task_id):
    store = task_store
    try:
        username, password, use_cookies = _credentials(_json_body())
        with _login_client(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result["status"]:
                return jsonify({"status": False, "msg": result.get("msg", "登录会话已失效，请重新登录")}), 401
        saved = store.get_resume_config(task_id, username)
        if saved is not None and "task_type" in saved:
            config = _tool_config({**saved, "username": username, "password": "", "use_cookies": True})
            if config["task_type"] in {"visits", "homework", *course_tool_tasks.TIMED_TOOLS}:
                # A sent request may have reached Chaoxing before the process
                # died. Keep the last acknowledgement without replaying it.
                store.finish(task_id, "partial", error="上次执行被程序退出中断，已保留执行记录。为避免重复累计或重复暂存，请核对平台状态后重新开始。")
            else:
                details = course_tool_tasks.restored_details(config, store.get_details(task_id), DATA_DIR, task_id)
                claimed = store.resume(task_id, username, course_tool_tasks.initial_status(config, details), details)
                if claimed is not None:
                    try:
                        _launch_tool_task(task_id, store, config)
                    except Exception as exc:
                        store.interrupt(task_id, redact(exc))
                        raise
            return jsonify({"status": True, "data": {
                "task_id": task_id, "status": store.get_status(task_id)["status"],
            }})
        if saved is not None:
            # Revalidate disk data and use the refreshed account cookies. Login
            # passwords never enter the persisted execution recipe.
            common_config, configs = _study_config({
                **saved, "username": username, "password": "", "use_cookies": True,
            })
            claimed = store.resume(
                task_id,
                username,
                _initial_status(
                    include_homework=common_config["include_homework"],
                    homework_submit_mode=(configs[0] if configs else {}).get("submit", "save"),
                ),
                {"courses": [], "active_jobs": {}},
            )
            if claimed is not None:
                try:
                    _launch_study_task(task_id, store, common_config, *configs)
                except Exception as exc:
                    store.interrupt(task_id, redact(exc))
                    raise
        return jsonify({"status": True, "data": {
            "task_id": task_id, "status": store.get_status(task_id)["status"],
        }})
    except TaskNotFound:
        return jsonify({"status": False, "msg": "上次任务已过期或没有可恢复的记录"}), 404
    except (ValueError, InputFormatError) as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    except LoginError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 401
    except Exception as exc:
        logger.error(f"恢复任务失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500


@app.route('/api/task/<task_id>/stop', methods=['POST'])
def stop_study(task_id):
    """Stop a task on request. Ownership comes from the stored account, so no
    password or fresh login is needed to abandon work already started here."""
    try:
        data = _json_body()
        username = data.get("username")
        if not isinstance(username, str) or not username.strip():
            raise ValueError("用户名不能为空")
        state = task_store.request_cancel(task_id, username.strip())
        return jsonify({"status": True, "data": {"task_id": task_id, "state": state}})
    except TaskNotFound:
        # A missing task and an account mismatch
        # are reported the same way, so a stop cannot probe other accounts.
        return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    except Exception as exc:
        logger.error(f"停止任务失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500


@app.route('/api/task/<task_id>/open-downloads', methods=['POST'])
def open_task_downloads(task_id):
    try:
        data = _json_body()
        username = data.get("username")
        if set(data) != {"username"} or not isinstance(username, str) or not username.strip():
            raise ValueError("打开下载目录需要当前账号，不能指定文件路径")
        path = course_tool_tasks.open_download_directory(task_store, username.strip(), task_id, DATA_DIR)
        return jsonify({"status": True, "data": {"path": path}})
    except TaskNotFound:
        return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    except Exception as exc:
        logger.error(f"打开下载目录失败: {exc}")
        return jsonify({"status": False, "msg": f"无法打开下载目录：{exc}"}), 500


@app.route('/api/task/<task_id>/cancel-shutdown', methods=['POST'])
def cancel_task_shutdown(task_id):
    """Cancel a scheduled shutdown or disarm auto-shutdown on a running task."""
    try:
        data = _json_body()
        username = data.get("username")
        if set(data) != {"username"} or not isinstance(username, str) or not username.strip():
            raise ValueError("取消关机需要当前账号")
        result = shutdown_manager.cancel_for_task(task_store, task_id, username.strip())
        return jsonify({"status": True, "data": {"task_id": task_id, **result}})
    except TaskNotFound:
        return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    except Exception as exc:
        logger.error(f"取消关机失败: {exc}")
        return jsonify({"status": False, "msg": f"取消关机失败：{redact(exc)}"}), 500


@app.route('/api/task/<task_id>/quiz-review', methods=['POST'])
def submit_task_quiz_review(task_id):
    """Submit a human review decision for a suspended chapter quiz."""
    try:
        data = _json_body()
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
        result = task_store.submit_quiz_review(task_id, username.strip(), decision)
        return jsonify({"status": True, "data": result})
    except TaskNotFound:
        return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
    except ValueError as exc:
        return jsonify({"status": False, "msg": redact(exc)}), 400
    except Exception as exc:
        logger.error(f"提交人工核验决策失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500


@app.route('/api/task/<task_id>', methods=['GET'])
def get_task_status(task_id):
    try:
        return jsonify({"status": True, "data": task_store.get_status(task_id)})
    except KeyError:
        return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404


@app.route('/api/task/<task_id>/details', methods=['GET'])
def get_task_details(task_id):
    try:
        return jsonify({"status": True, "data": task_store.get_details(task_id)})
    except KeyError:
        return jsonify({"status": False, "msg": "任务详情不存在或已过期"}), 404


@app.route('/api/logs/<task_id>', methods=['GET'])
def get_logs(task_id):
    cursor = request.args.get("after", "0")
    if not cursor.isascii() or not cursor.isdecimal():
        return jsonify({"status": False, "msg": "after 必须为非负整数"}), 400
    try:
        after = int(cursor)
    except ValueError:
        return jsonify({"status": False, "msg": "after 必须为非负整数"}), 400
    try:
        return jsonify({"status": True, **task_store.read_logs(task_id, after)})
    except KeyError:
        return jsonify({"status": False, "msg": "任务日志不存在或已过期"}), 404

@app.route('/api/health', methods=['GET'])
def health():
    """健康检查"""
    return jsonify({'status': True, 'msg': 'OK'})


class _ChaoxingAgentBridge:
    """In-process bridge letting AI Agent inspect and control Chaoxing courses & tasks."""

    def _logged_in_client(self, creds):
        username, password, use_cookies = _credentials(creds)
        return username, password, use_cookies

    def list_courses(self, creds):
        username, password, use_cookies = self._logged_in_client(creds)
        with _login_client(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result.get("status"):
                raise LoginError(result.get("msg", "学习通登录失败，请重新登录"))
            return chaoxing.get_course_list()

    def get_course_chapters(self, creds, course_id, course_obj=None):
        username, password, use_cookies = self._logged_in_client(creds)
        with _login_client(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result.get("status"):
                raise LoginError(result.get("msg", "学习通登录失败，请重新登录"))
            course = course_obj
            if not isinstance(course, dict) or not course.get("clazzId"):
                courses = chaoxing.get_course_list()
                course = next((c for c in courses if str(c.get("courseId")) == str(course_id)), None)
            if not course:
                raise ValueError(f"未找到课程 ID: {course_id}")
            point_list = chaoxing.get_course_point(course["courseId"], course["clazzId"], course["cpi"])
            points = point_list.get("points") if isinstance(point_list, dict) else []
            total = len(points)
            completed = sum(1 for p in points if p.get("has_finished"))
            total_jobs = sum(_job_count(p) for p in points)
            pending_list = [
                {
                    "id": str(p.get("id", "")),
                    "title": str(p.get("title") or ""),
                    "jobCount": _job_count(p),
                }
                for p in points
                if not p.get("has_finished")
            ]
            pending_jobs = sum(item["jobCount"] for item in pending_list)
            return {
                "totalChapters": total,
                "completedChapters": completed,
                "pendingChapters": len(pending_list),
                "completionRate": round((completed / total) * 100, 1) if total > 0 else 100.0,
                "totalJobs": total_jobs,
                "pendingJobs": pending_jobs,
                "pendingSample": pending_list[:25],
            }

    def start_study(self, creds, *, course_ids, speed=None, jobs=None, notopen_action=None, shutdown_on_complete=False, include_homework=None):
        saved = load_web_config().get("settings")
        defaults = saved if isinstance(saved, dict) else {}
        payload = {
            "username": creds["username"],
            "password": creds.get("password", ""),
            "use_cookies": bool(creds.get("use_cookies", True)),
            "course_list": list(course_ids),
            "speed": defaults.get("speed", 1.0) if speed is None else speed,
            "jobs": defaults.get("jobs", 1) if jobs is None else jobs,
            "notopen_action": defaults.get("notopen_action", "retry") if notopen_action is None else notopen_action,
            "tiku_config": defaults.get("tiku_config") if isinstance(defaults.get("tiku_config"), dict) else {},
            "notification_config": defaults.get("notification_config") if isinstance(defaults.get("notification_config"), dict) else {},
            "shutdown_on_complete": bool(shutdown_on_complete),
            "include_homework": bool(defaults.get("include_homework", False)) if include_homework is None else bool(include_homework),
        }
        common_config, configs = _study_config(payload)
        resume_config = {
            key: common_config[key]
            for key in ("course_list", "jobs", "speed", "retry_interval", "notopen_action", "include_homework")
        }
        resume_config.update(zip(("tiku_config", "notification_config"), configs))
        task_id = task_store.create(
            common_config["username"],
            _initial_status(
                shutdown_on_complete=common_config["shutdown_on_complete"],
                include_homework=common_config["include_homework"],
                homework_submit_mode=(configs[0] if configs else {}).get("submit", "save"),
            ),
            {"courses": [], "active_jobs": {}},
            resume_config=resume_config,
        )
        try:
            _launch_study_task(task_id, task_store, common_config, *configs)
        except Exception as exc:
            task_store.finish(task_id, "error", error=redact(exc))
            raise
        return {
            "task_id": task_id,
            "speed": common_config["speed"],
            "jobs": common_config["jobs"],
            "notopen_action": common_config["notopen_action"],
        }

    def start_course_tool(self, creds, *, task_type, course_ids, tool_options, shutdown_on_complete=False):
        payload = {
            "username": creds["username"],
            "password": creds.get("password", ""),
            "use_cookies": bool(creds.get("use_cookies", True)),
            "task_type": task_type,
            "course_list": list(course_ids or []),
            "tool_options": dict(tool_options or {}),
            "shutdown_on_complete": bool(shutdown_on_complete),
        }
        config = _tool_config(payload)
        task_id = task_store.create(
            config["username"],
            course_tool_tasks.initial_status(config),
            course_tool_tasks.initial_details(config, []),
            resume_config=course_tool_tasks.resume_config(config),
        )
        try:
            _launch_tool_task(task_id, task_store, config)
        except Exception as exc:
            task_store.finish(task_id, "error", error=redact(exc))
            raise
        return {"task_id": task_id, "task_type": config["task_type"]}

    def _resolve_task_id(self, username, task_id=None):
        if task_id and task_store.belongs_to(task_id, username):
            return task_id
        active = task_store.get_active_task_id(username)
        if active:
            return active
        recent = task_store.list_account_tasks(username, limit=1)
        if recent:
            return recent[0]["task_id"]
        return None

    def get_task_status(self, username, task_id=None, log_limit=15):
        recent_raw = task_store.list_account_tasks(username, limit=5) or []
        recent_tasks = [
            {
                "taskId": item.get("task_id"),
                "status": item.get("status"),
                "taskType": item.get("task_type") or "study",
            }
            for item in recent_raw
        ]
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            return {"hasTask": False, "recentTasks": recent_tasks}
        status = task_store.get_status(resolved)
        details = task_store.get_details(resolved)
        logs_res = task_store.read_logs(resolved, 0)
        recent_logs = [
            {"level": entry.get("level"), "message": entry.get("message")}
            for entry in (logs_res.get("data") or [])[-log_limit:]
        ]
        courses_summary = [
            {
                "id": c.get("id"),
                "title": c.get("title"),
                "status": c.get("status"),
                "chaptersTotal": len(c.get("chapters") or []),
                "chaptersFinished": sum(1 for ch in (c.get("chapters") or []) if ch.get("has_finished")),
                "error": c.get("error"),
            }
            for c in (details.get("courses") or [])[:20]
        ]
        active_jobs = list((details.get("active_jobs") or {}).values())[:8]
        return {
            "hasTask": True,
            "taskId": resolved,
            "status": status,
            "courses": courses_summary,
            "activeJobs": active_jobs,
            "recentLogs": recent_logs,
            "recentTasks": recent_tasks,
        }

    def resume_task(self, creds, task_id=None):
        username, password, use_cookies = self._logged_in_client(creds)
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            raise ValueError("当前没有可恢复的任务记录")
        with _login_client(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result.get("status"):
                raise LoginError(result.get("msg", "登录会话已失效，请重新登录"))
        saved = task_store.get_resume_config(resolved, username)
        if saved is None:
            raise ValueError("该任务没有可恢复的断点记录（或任务未处于中断状态）")
        if "task_type" in saved:
            config = _tool_config({**saved, "username": username, "password": "", "use_cookies": True})
            if config["task_type"] in {"visits", "homework", *course_tool_tasks.TIMED_TOOLS}:
                task_store.finish(
                    resolved,
                    "partial",
                    error="上次执行被程序退出中断，已保留执行记录。为避免重复累计或重复暂存，请核对平台状态后重新开始。",
                )
            else:
                details = course_tool_tasks.restored_details(config, task_store.get_details(resolved), DATA_DIR, resolved)
                claimed = task_store.resume(resolved, username, course_tool_tasks.initial_status(config, details), details)
                if claimed is not None:
                    try:
                        _launch_tool_task(resolved, task_store, config)
                    except Exception as exc:
                        task_store.interrupt(resolved, redact(exc))
                        raise
            return {"task_id": resolved, "status": task_store.get_status(resolved)["status"]}
        common_config, configs = _study_config({**saved, "username": username, "password": "", "use_cookies": True})
        claimed = task_store.resume(
            resolved,
            username,
            _initial_status(
                include_homework=common_config["include_homework"],
                homework_submit_mode=(configs[0] if configs else {}).get("submit", "save"),
            ),
            {"courses": [], "active_jobs": {}},
        )
        if claimed is not None:
            try:
                _launch_study_task(resolved, task_store, common_config, *configs)
            except Exception as exc:
                task_store.interrupt(resolved, redact(exc))
                raise
        return {"task_id": resolved, "status": task_store.get_status(resolved)["status"]}

    def stop_task(self, username, task_id=None):
        resolved = task_id if (task_id and task_store.belongs_to(task_id, username)) else task_store.get_active_task_id(username)
        if not resolved:
            raise ValueError("当前没有正在运行的学习通任务")
        state = task_store.request_cancel(resolved, username)
        return {"task_id": resolved, "state": state}

    def cancel_shutdown(self, username, task_id=None):
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            raise ValueError("当前没有可取消关机的任务")
        result = shutdown_manager.cancel_for_task(task_store, resolved, username)
        return {"task_id": resolved, **result}

    def get_web_settings(self, username=None):
        data = load_web_config()
        settings = data.get("settings") if isinstance(data.get("settings"), dict) else {}
        selected = []
        if username:
            by_acc = data.get("selectedCoursesByAccount")
            if isinstance(by_acc, dict) and isinstance(by_acc.get(username), list):
                selected = list(by_acc[username])
        return {
            "speed": settings.get("speed", 1.0),
            "jobs": settings.get("jobs", 1),
            "notopen_action": settings.get("notopen_action", "retry"),
            "shutdown_on_complete": bool(settings.get("shutdown_on_complete", False)),
            "selectedCourseIds": selected,
        }

    def update_web_settings(self, patch):
        with config_lock:
            stored = load_web_config()
            settings = dict(stored.get("settings") or {})
            for key in ("speed", "jobs", "notopen_action"):
                if key in patch:
                    settings[key] = patch[key]
            stored["settings"] = settings
            save_web_config(stored)
        return self.get_web_settings()

    def sync_tiku_ai_settings(self, *, ai_enabled=None, ai_priority=None):
        if ai_enabled is None and ai_priority is None:
            return
        with config_lock:
            stored = load_web_config()
            settings = dict(stored.get("settings") or {})
            tiku = dict(settings.get("tiku_config") or {})
            if ai_enabled is not None:
                tiku["ai_enabled"] = bool(ai_enabled)
            if isinstance(ai_priority, str) and ai_priority in VALID_PRIORITIES:
                tiku["ai_priority"] = ai_priority
            settings["tiku_config"] = tiku
            stored["settings"] = settings
            save_web_config(stored)


chaoxing_agent_bridge = _ChaoxingAgentBridge()


# ==================== 静态文件服务（便携版支持） ====================

@app.route('/')
def serve_index():
    """服务前端首页"""
    if os.path.exists(STATIC_DIR):
        return send_from_directory(STATIC_DIR, 'index.html')
    return jsonify({'status': False, 'msg': '前端未构建，请访问 http://localhost:5173 使用开发模式'}), 404


@app.route('/<path:path>')
def serve_static(path):
    """服务静态文件，支持 SPA 客户端路由"""
    if not os.path.exists(STATIC_DIR):
        return jsonify({'status': False, 'msg': '前端未构建'}), 404
    # 如果请求的是 API 路径，跳过（已被上面的路由处理）
    if path.startswith('api/'):
        return jsonify({'status': False, 'msg': 'Not Found'}), 404

    # 尝试提供静态文件；未命中时回退到 SPA 客户端路由
    try:
        return send_from_directory(STATIC_DIR, path)
    except NotFound:
        return send_from_directory(STATIC_DIR, 'index.html')



def is_port_in_use(port: int) -> bool:
    """检查端口是否已被占用"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(('localhost', port)) == 0


def wait_for_server_ready(url: str, timeout: int = 60) -> bool:
    """等待服务器就绪"""
    import urllib.request
    start = time.time()
    while time.time() - start < timeout:
        try:
            with urllib.request.urlopen(url, timeout=1):
                return True
        except Exception:
            time.sleep(0.5)
    return False


def create_tray_icon():
    """创建托盘图标（从 fav.jpg 加载）"""
    if getattr(sys, 'frozen', False):
        # 打包态：从 _MEIPASS 临时解包目录读取
        icon_path = os.path.join(sys._MEIPASS, "fav.jpg")
    else:
        icon_path = os.path.join(SCRIPT_DIR, "fav.jpg")

    if not os.path.exists(icon_path):
        icon_path = os.path.join(SCRIPT_DIR, "fav.jpg")

    if os.path.exists(icon_path):
        return Image.open(icon_path)
    else:
        # 兜底：纯色圆形图标
        logger.warning(f"未找到图标文件 {icon_path}，使用默认图标")
        img = Image.new('RGB', (64, 64), color=(33, 150, 243))
        draw = ImageDraw.Draw(img)
        draw.ellipse([4, 4, 60, 60], fill=(33, 150, 243), outline=(255, 255, 255), width=2)
        return img


def open_browser():
    """打开浏览器"""
    webbrowser.open(f"http://localhost:{PORT}")


def _confirm_exit_with_running_tasks() -> bool:
    """pystray has no dialogs; ask with a native message box on Windows."""
    running = task_store.running_count()
    if not running or sys.platform != "win32":
        return True
    import ctypes
    MB_YESNO, MB_ICONWARNING, MB_TOPMOST, IDYES = 0x4, 0x30, 0x40000, 6
    answer = ctypes.windll.user32.MessageBoxW(
        None,
        f"还有 {running} 个任务正在运行，退出会中断它们，下次启动可恢复。确定退出吗？",
        "超星学习通 · 自动化学习助手",
        MB_YESNO | MB_ICONWARNING | MB_TOPMOST,
    )
    return answer == IDYES


def tray_exit(icon, _item=None):
    """Close the task store so interrupted work can resume, then exit."""
    if not _confirm_exit_with_running_tasks():
        return
    icon.stop()
    try:
        task_store.close()
        logger.complete()
    finally:
        # Workers and Flask are daemon threads blocked in I/O.
        os._exit(0)


def setup_tray_icon():
    """设置托盘图标"""
    if not TRAY_AVAILABLE:
        return None

    menu = Menu(
        MenuItem("打开控制台", lambda: open_browser()),
        MenuItem("退出", tray_exit),
    )

    icon = Icon("chaoxing-gui", create_tray_icon(), "超星学习通 · 自动化学习助手", menu)
    return icon


def watch_parent_stdin():
    """stdin 守护线程：监测父进程退出，防止孤儿进程"""
    try:
        # 阻塞读取，父进程关闭管道时触发 EOF
        while sys.stdin.buffer.read(1):
            pass
    except Exception:
        pass
    logger.info("父进程已退出，正在终止后端...")
    os._exit(0)


if __name__ == "__main__":
    # === Tauri 宿主模式（CHAOXING_TAURI=1）===
    # 置于 frozen/HEADLESS 分支之前：随机端口握手 + token 鉴权由
    # api/desktop_runtime.py 承载；不读 CHAOXING_PORT。
    if os.environ.get("CHAOXING_TAURI") == "1":
        try:
            from api.desktop_runtime import parse_ready_env, run_tauri_server
        except ImportError as e:
            logger.error(f"Tauri 运行时模块缺失: {e}")
            sys.exit(1)
        try:
            token, instance_id = parse_ready_env()
        except Exception as e:
            logger.error(str(e))
            sys.exit(1)

        # cwd/CHAOXING_DATA_DIR 兜底：导入期路径由宿主 spawn 时设定，
        # 这里保证 chaoxing.log 等运行时文件仍写数据目录而非安装目录
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            os.chdir(DATA_DIR)
        except Exception as e:
            logger.error(f"Tauri 数据目录不可用: {e}")
            sys.exit(1)

        # Tauri 的原生代理无需 CORS；导入期已跳过注册。
        threading.Thread(target=watch_parent_stdin, daemon=True).start()
        try:
            init_ai_runtime()
        except Exception as e:
            logger.warning(f"AI 运行时初始化失败: {e}")
        try:
            run_tauri_server(app, token, instance_id)
        except Exception as e:
            logger.error(f"Tauri 服务器启动失败: {e}")
            sys.exit(1)

        # serve_forever 在后台线程，主线程保持存活直至 stdin EOF 触发 os._exit
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            sys.exit(0)

    # === 打包态特殊处理 ===
    if getattr(sys, 'frozen', False) and not HEADLESS:
        # 独立 exe 模式（向后兼容）
        if sys.stdout is None or sys.stderr is None:
            # console=False 时 stdout/stderr 为 None，重定向到 devnull 防止 loguru/tqdm 崩溃
            sys.stdout = open(os.devnull, 'w', encoding='utf-8')
            sys.stderr = open(os.devnull, 'w', encoding='utf-8')

        # 检查端口是否已占用（实例复用逻辑）
        if is_port_in_use(PORT):
            logger.info("检测到已有实例运行，直接打开浏览器")
            open_browser()
            sys.exit(0)

        # 修复 web_config.json 路径：冻结态下写到 exe 同目录，而非临时解包目录
        base_path = os.path.dirname(sys.executable)
        os.chdir(base_path)
    elif HEADLESS:
        # 无头模式：cookies.txt / chaoxing.log 等运行时文件写入数据目录
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            os.chdir(DATA_DIR)
        except Exception as e:
            logger.warning(f"切换数据目录失败，沿用当前目录: {e}")
        logger.info(f"无头模式启动，工作目录: {os.getcwd()}")

    # 检测是否存在前端构建
    if os.path.exists(STATIC_DIR):
        logger.info(f"检测到前端构建，将提供静态文件服务: {STATIC_DIR}")
    else:
        logger.info("未检测到前端构建，仅提供 API 服务")

    # 启动托盘图标（仅独立 exe 模式 + pystray 可用时）
    tray_icon = None
    if getattr(sys, 'frozen', False) and TRAY_AVAILABLE and not HEADLESS:
        tray_icon = setup_tray_icon()
        threading.Thread(target=tray_icon.run, daemon=True).start()
        logger.info("托盘图标已启动，右键可退出")

    try:
        init_ai_runtime()
    except Exception as e:
        logger.warning(f"AI 运行时初始化失败: {e}")

    # 后台启动 Flask
    flask_thread = threading.Thread(
        target=lambda: app.run(host=HOST, port=PORT, debug=False, use_reloader=False),
        daemon=True
    )
    flask_thread.start()

    # HEADLESS 模式：启动 stdin 守护 + 等待就绪
    if HEADLESS:
        threading.Thread(target=watch_parent_stdin, daemon=True).start()
        if wait_for_server_ready(f"http://127.0.0.1:{PORT}/api/health", timeout=60):
            logger.info(f"后端就绪: http://127.0.0.1:{PORT}")
        else:
            logger.error("服务器启动超时")
    # 独立 exe 模式：等待就绪后打开浏览器
    elif getattr(sys, 'frozen', False):
        if wait_for_server_ready(f"http://localhost:{PORT}/api/health", timeout=60):
            logger.info("服务器就绪，正在打开浏览器...")
            open_browser()
        else:
            logger.error("服务器启动超时")
    else:
        # 开发模式：直接提示 URL，不自动开浏览器
        logger.info(f"开发模式：请手动访问 http://localhost:{PORT}")

    # 主线程保持运行（托盘图标需要主线程存活）
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        logger.info("接收到退出信号")
        if tray_icon:
            tray_icon.stop()
