"""Course utility validation, progress snapshots and cooperative task execution."""

from copy import deepcopy
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time

from api.course_tools import parse_studentstudy_url
from api.exceptions import LoginError
from api.fs_policy import (
    parse_download_dir,
    reject_links,
)
from api.homework import parse_homework_url
from api.logger import logger
from api.privacy import sanitize_errors
from api.shutdown import shutdown_manager
from api.task_logging import task_log_sink
from api.task_state import TaskNotFound
from api.work_submit_pipeline import (
    classify_homework_result_row,
    execute_homework_solve_item,
)


TOOL_TYPES = frozenset({"visits", "catalog", "video_time", "read_time", "download", "homework_list", "homework"})
TIMED_TOOLS = frozenset({"video_time", "read_time"})
CATALOG_TYPES = frozenset({"catalog", "homework_list"})
RESOURCE_FLAGS = {
    "video_time": "watchable",
    "read_time": "readable",
    "download": "downloadable",
    "homework": "doable",
}
TASK_LABELS = {
    "visits": "课程学习次数",
    "catalog": "读取课程资源",
    "video_time": "视频观看时长",
    "read_time": "阅读时长",
    "download": "课程资源下载",
    "homework_list": "读取独立作业列表",
    "homework": "独立作业",
}
MAX_ITEMS = 1000
MAX_CATALOG_ITEMS = 5000
MAX_READ_URLS = 50
MAX_HOMEWORK_URLS = 50
# Keep every complete task snapshot within the native proxy's MAX_RESPONSE_BODY
# (4 MiB in desktop/src-tauri/src/api_proxy.rs).
MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
# Reserve a bounded result row for every selected resource in a follow-up task
# (download / video_time / read_time), including Unicode JSON escaping.
RESULT_RESERVE_BYTES = 4096
SNAPSHOT_OVERHEAD_BYTES = 65536
SAFE_ID = re.compile(r"[a-zA-Z0-9_-]{1,128}\Z")
PUBLIC_RESOURCE_FIELDS = frozenset({
    "id", "course_id", "course_title", "chapter_id", "chapter_title", "name",
    "kind", "downloadable", "watchable", "readable", "duration",
    "work_id", "work_answer_id", "title", "status", "deadline",
    "expired", "submitted", "not_started", "doable",
})


class CheckpointError(RuntimeError):
    """Stop sending requests when acknowledged work cannot be saved."""


def _checkpoint(store, task_id):
    try:
        store.checkpoint(task_id)
    except OSError as exc:
        raise CheckpointError("保存执行记录失败，已停止后续操作；请检查数据目录") from exc


def _number(value, label, low, high, *, integer=False):
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError(f"{label}必须为有效数值")
    try:
        number = float(value)
    except (ValueError, OverflowError) as exc:
        raise ValueError(f"{label}必须为有效数值") from exc
    if not math.isfinite(number) or not low <= number <= high or (integer and not number.is_integer()):
        raise ValueError(f"{label}必须在 {low} 到 {high} 之间" + ("，且为整数" if integer else ""))
    return int(number) if integer else number


def _minutes_text(value):
    """Platform counters arrive as floats or missing; show either honestly."""
    if value is None:
        return "未知"
    try:
        return f"{float(value):g}"
    except (TypeError, ValueError):
        return "未知"


def _parse_download_dir(value):
    """Return a trimmed custom download directory, or None for the default."""
    return parse_download_dir(value, platform=sys.platform)


def parse_options(task_type, options):
    if not isinstance(task_type, str) or task_type not in TOOL_TYPES or not isinstance(options, dict):
        raise ValueError("课程工具类型或参数格式错误")
    allowed = {
        "visits": {"count", "interval"}, "catalog": {"purpose"},
        "video_time": {"mode", "source_task_id", "resource_ids", "minutes", "speed"},
        "read_time": {"source_task_id", "resource_ids", "urls", "minutes"},
        "download": {"source_task_id", "resource_ids", "download_dir"},
        "homework_list": {"urls"},
        "homework": {"source_task_id", "homework_ids", "resource_ids", "urls"},
    }[task_type]
    if set(options) - allowed:
        raise ValueError("课程工具包含不支持的参数")
    if task_type == "homework_list":
        if "urls" in options:
            raw_urls = options.get("urls")
            if not isinstance(raw_urls, list) or not 1 <= len(raw_urls) <= MAX_HOMEWORK_URLS:
                raise ValueError(f"请输入 1 到 {MAX_HOMEWORK_URLS} 条作业列表链接")
            urls = []
            for item in raw_urls:
                parsed = parse_homework_url(item)
                if parsed["kind"] not in {"course_stu", "work_list", "active_list"}:
                    raise ValueError("读取作业列表仅支持课程作业/任务列表链接（mycourse/stu、mooc2/work/list 或 stuActiveList）")
                urls.append(parsed["url"])
            return {"urls": list(dict.fromkeys(urls))}
        return {}
    if task_type == "visits":
        return {"count": _number(options.get("count", 10), "学习次数", 1, 1000, integer=True),
                "interval": _number(options.get("interval", 30), "请求间隔（秒）", 1, 3600)}
    if task_type == "catalog":
        if not isinstance(options.get("purpose"), str) or options["purpose"] not in {"video_time", "read_time", "download"}:
            raise ValueError("请选择视频时长、阅读时长或资源下载功能")
        return {"purpose": options["purpose"]}
    if task_type == "video_time":
        raw_mode = options.get("mode", "custom")
        if not isinstance(raw_mode, str) or raw_mode not in {"custom", "full", "full_course"}:
            raise ValueError("视频时长模式仅支持 custom、full 或 full_course")
        if raw_mode == "full_course":
            if any(key in options for key in ("source_task_id", "resource_ids", "minutes")):
                raise ValueError("强制刷满全课模式不需要传入资源列表或自定义分钟数")
            return {
                "mode": "full_course",
                "speed": _number(options.get("speed", 1.0), "播放倍速", 1.0, 2.0),
            }
        if raw_mode == "full" and "minutes" in options:
            raise ValueError("按原片完整播放模式不需要传入自定义分钟数")
    if task_type == "read_time" and "urls" in options:
        if "source_task_id" in options or "resource_ids" in options:
            raise ValueError("按链接阅读时不能同时传入资源列表参数")
        raw_urls = options.get("urls")
        if not isinstance(raw_urls, list) or not 1 <= len(raw_urls) <= MAX_READ_URLS:
            raise ValueError(f"请输入 1 到 {MAX_READ_URLS} 条章节链接")
        urls = list(dict.fromkeys(parse_studentstudy_url(item)["url"] for item in raw_urls))
        return {
            "urls": urls,
            "minutes": _number(options.get("minutes", 30), "每个链接的目标阅读分钟数", 0.1, 1440),
        }
    if task_type == "homework" and "urls" in options:
        if any(key in options for key in ("source_task_id", "homework_ids", "resource_ids")):
            raise ValueError("按链接处理作业时不能同时传入作业列表参数")
        raw_urls = options.get("urls")
        if not isinstance(raw_urls, list) or not 1 <= len(raw_urls) <= MAX_HOMEWORK_URLS:
            raise ValueError(f"请输入 1 到 {MAX_HOMEWORK_URLS} 条作业链接")
        urls = list(dict.fromkeys(parse_homework_url(item)["url"] for item in raw_urls))
        return {"urls": urls}
    source = options.get("source_task_id")
    ids = options.get("homework_ids") if task_type == "homework" and "homework_ids" in options else options.get("resource_ids")
    item_label = "作业" if task_type == "homework" else "资源"
    if not isinstance(source, str) or not SAFE_ID.fullmatch(source):
        raise ValueError(f"{item_label}列表任务 ID 格式错误，请重新读取{item_label}")
    if not isinstance(ids, list) or not 1 <= len(ids) <= MAX_ITEMS:
        raise ValueError(f"请选择 1 到 {MAX_ITEMS} 个{item_label}")
    if any(not isinstance(item, str) or not SAFE_ID.fullmatch(item) for item in ids):
        raise ValueError(f"{item_label} ID 格式错误，请重新读取{item_label}")
    normalized = {"source_task_id": source, "resource_ids": list(dict.fromkeys(ids))}
    if task_type == "download":
        normalized["download_dir"] = _parse_download_dir(options.get("download_dir"))
    if task_type == "video_time" and options.get("mode") == "full":
        normalized["mode"] = "full"
        normalized["speed"] = _number(options.get("speed", 1.0), "播放倍速", 1.0, 2.0)
    elif task_type in TIMED_TOOLS:
        if task_type == "video_time" and "speed" in options:
            raise ValueError("自定义时长模式不支持设置播放倍速")
        label = "每项的目标阅读分钟数" if task_type == "read_time" else "每个视频的目标分钟数"
        normalized["minutes"] = _number(options.get("minutes", 30), label, 0.1, 1440)
    return normalized


def resume_config(config):
    saved = deepcopy({key: config[key] for key in ("task_type", "course_list", "tool_options")})
    if saved["task_type"] == "read_time" and "urls" in saved["tool_options"]:
        # Strip signed tokens (enc/openc) from disk persistence; timed tasks never auto-replay.
        saved["tool_options"]["urls"] = [
            parse_studentstudy_url(item)["sanitized_url"] for item in saved["tool_options"]["urls"]
        ]
    elif saved["task_type"] in {"homework", "homework_list"} and "urls" in saved["tool_options"]:
        # Strip signed tokens (enc/standardEnc/stuenc) from disk persistence.
        saved["tool_options"]["urls"] = [
            parse_homework_url(item)["sanitized_url"] for item in saved["tool_options"]["urls"]
        ]
    return saved


def initial_status(config, details=None):
    kind = config["task_type"]
    options = config["tool_options"]
    if kind in {"read_time", "homework", "homework_list"} and "urls" in options:
        total = len(options["urls"])
    else:
        total = len(options.get("resource_ids", config["course_list"]))
    label = TASK_LABELS[kind]
    if kind == "catalog":
        label = {"video_time": "读取视频列表", "read_time": "读取阅读列表", "download": label}[options["purpose"]]
    elif kind == "video_time" and options.get("mode") in {"full", "full_course"}:
        label = "强制刷满音视频时长"
    status = {
        "task_type": kind, "task_label": label, "progress": 0, "total": total,
        "current_course": "", "current_chapter": "", "current_task": "",
        "shutdown_on_complete": bool(config.get("shutdown_on_complete")) and kind not in CATALOG_TYPES,
        "stats": {"total_courses": len(config["course_list"]), "completed_courses": 0,
                  "failed_courses": 0, "skipped_courses": 0, "partial_courses": 0,
                  "total_chapters": 0, "completed_chapters": 0, "empty_chapters": 0,
                  "failed_chapters": 0, "skipped_chapters": 0,
                  "total_tasks": total, "completed_tasks": 0, "failed_tasks": 0, "skipped_tasks": 0},
    }
    if details is not None:
        _refresh_counts(status, details)
    return status


def _refresh_counts(status, details):
    results = details["tool"]["results"]
    status["progress"] = len(results)
    for name, value in (("completed", "completed"), ("failed", "error"), ("skipped", "skipped")):
        status["stats"][f"{name}_tasks"] = sum(result["status"] == value for result in results)


def initial_details(config, resources):
    kind, options = config["task_type"], config["tool_options"]
    unit = {
        "visits": "次", "catalog": "章节", "video_time": "秒",
        "read_time": "秒", "download": "字节",
        "homework_list": "门课程", "homework": "题",
    }[kind]
    if kind == "visits":
        total = options["count"] * len(config["course_list"])
    elif kind == "read_time" and "urls" in options:
        total = round(options["minutes"] * 60) * len(options["urls"])
    elif kind == "video_time" and options.get("mode") == "full_course":
        total = None
    elif kind == "video_time" and options.get("mode") == "full":
        durations = [item.get("duration") for item in resources]
        total = (
            round(sum(float(d) for d in durations))
            if resources and all(isinstance(d, (int, float)) and not isinstance(d, bool) and d > 0 for d in durations)
            else None
        )
    elif kind in TIMED_TOOLS:
        total = round(options["minutes"] * 60) * len(resources)
    elif kind == "homework_list":
        total = len(options["urls"]) if "urls" in options else len(config["course_list"])
    elif kind in {"download", "homework"}:
        total = None
    else:
        total = 0
    purpose = "homework" if kind in {"homework_list", "homework"} else options.get("purpose", kind)
    return {"courses": [], "active_jobs": {}, "tool": {
        "purpose": purpose, "course_ids": list(config["course_list"]),
        "resources": deepcopy(resources), "results": [],
        "completed_units": 0, "total_units": total, "unit": unit, "current": None,
    }}


def selected_resources(store, account, course_ids, task_type, options):
    """Resolve opaque IDs against a completed catalogue owned by this account."""
    expected_source_type = "homework_list" if task_type == "homework" else "catalog"
    item_label = "作业" if task_type == "homework" else "资源"
    with store.edit(options["source_task_id"]) as source:
        if source.account != account:
            raise TaskNotFound(options["source_task_id"])
        if source.status.get("task_type") != expected_source_type or source.status["status"] not in {"completed", "partial"}:
            raise ValueError(f"{item_label}列表尚未读取完成，请等待完成或重新读取")
        tool = source.details.get("tool", {})
        if tool.get("purpose") != task_type:
            raise ValueError(f"{item_label}列表与当前功能不符，请重新读取")
        if not set(course_ids).issubset(tool.get("course_ids", [])):
            raise ValueError(f"所选课程不属于当前{item_label}列表")
        available = {item["id"]: item for item in tool.get("resources", [])}
        selected = []
        for resource_id in options["resource_ids"]:
            resource = available.get(resource_id)
            if resource is None or resource.get("course_id") not in course_ids:
                raise ValueError(f"所选{item_label}不属于当前课程，请重新读取{item_label}列表")
            if resource.get(RESOURCE_FLAGS[task_type]) is not True:
                if task_type == "homework":
                    raise ValueError("所选作业已提交、已过期或暂不可作答")
                raise ValueError("所选资源不支持当前操作")
            selected.append(deepcopy(resource))
        probe = initial_details(
            {"task_type": task_type, "course_list": list(course_ids), "tool_options": options},
            [],
        )
        if not _selection_fits(probe, selected):
            raise ValueError(f"单次勾选的{item_label}过多，请减少勾选数量后分批执行")
        return selected


def download_directory(data_dir, task_id, *, create=False, custom=None):
    """Resolve where a download task stores files: a user-chosen absolute
    directory, the Android injected external download root, or the per-task folder under data_dir."""
    if not isinstance(task_id, str) or not SAFE_ID.fullmatch(task_id):
        raise ValueError("任务 ID 格式错误")
    base = Path(os.path.abspath(data_dir))
    android_root = None
    if not custom and os.environ.get("CHAOXING_ANDROID") == "1":
        env_dir = str(os.environ.get("CHAOXING_ANDROID_DOWNLOAD_DIR") or "").strip()
        if env_dir:
            android_root = Path(os.path.abspath(env_dir))
    if custom:
        directory = Path(custom)
    elif android_root is not None:
        directory = android_root / task_id
    else:
        directory = base / "downloads" / task_id
    if custom and not directory.is_absolute():
        raise ValueError("下载目录必须是绝对路径")
    reject_links(directory)
    if create:
        try:
            directory.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ValueError(f"无法创建下载目录：{exc}") from exc
        reject_links(directory)
    resolved = directory.resolve()
    allowed_root = android_root.resolve() if android_root is not None else base.resolve()
    if not custom and not resolved.is_relative_to(allowed_root):
        raise ValueError("下载目录超出允许范围")
    return resolved


def _valid_download(result, directory):
    try:
        path = Path(result["path"])
        if ".." in path.parts:
            return False
        if not path.is_absolute():
            path = directory / path
        if not path.is_relative_to(directory):
            return False
        reject_links(path)
        info = path.stat()
        return stat.S_ISREG(info.st_mode) and type(result.get("bytes")) is int and result["bytes"] == info.st_size
    except (KeyError, TypeError, ValueError, OSError):
        return False


def restored_details(config, previous, data_dir, task_id):
    resources = previous.get("tool", {}).get("resources", [])
    details = initial_details(config, resources if config["task_type"] == "download" else [])
    if config["task_type"] == "download":
        directory = download_directory(data_dir, task_id, custom=config["tool_options"].get("download_dir"))
        selected = set(config["tool_options"]["resource_ids"])
        details["tool"]["results"] = [deepcopy(result) for result in previous.get("tool", {}).get("results", [])
            if result.get("id") in selected and result.get("status") == "completed" and _valid_download(result, directory)]
        details["tool"]["completed_units"] = sum(result["bytes"] for result in details["tool"]["results"])
        if directory.is_dir():
            details["tool"]["output_dir"] = str(directory)
    return details


def open_download_directory(store, account, task_id, data_dir):
    with store.edit(task_id) as task:
        if task.account != account:
            raise TaskNotFound(task_id)
        if task.status.get("task_type") != "download":
            raise ValueError("此任务没有下载目录")
        stored = task.details.get("tool", {}).get("output_dir")
    if stored:
        directory = Path(stored)
        reject_links(directory)
    else:
        # Task created but never started: fall back to the default location,
        # which does not exist yet either and reports the same message below.
        directory = download_directory(data_dir, task_id)
    if not directory.is_dir():
        raise ValueError("下载目录尚未创建或已被移动")
    if os.environ.get("CHAOXING_ANDROID") == "1":
        raise ValueError(
            f"文件已保存至 {directory}，请在手机文件管理器的下载目录查看，或点击应用内打开目录"
        )
    if sys.platform == "win32":
        os.startfile(str(directory))
    else:
        subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(directory)],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return str(directory)


def list_download_files(store, task_id, data_dir):
    """Return validated downloadable file entries for a completed/in-progress download task."""
    try:
        status = store.get_status(task_id)
        details = store.get_details(task_id)
    except KeyError as exc:
        raise TaskNotFound(task_id) from exc
    if status.get("task_type") != "download":
        raise ValueError("此任务不是资源下载任务")
    tool = details.get("tool") if isinstance(details, dict) else {}
    stored_dir = tool.get("output_dir") if isinstance(tool, dict) else None
    directory = Path(stored_dir).resolve() if stored_dir else download_directory(data_dir, task_id)
    results = tool.get("results") if isinstance(tool, dict) and isinstance(tool.get("results"), list) else []
    files = []
    for item in results:
        if not isinstance(item, dict) or item.get("status") != "completed":
            continue
        file_id = str(item.get("id") or "").strip()
        if not file_id or not SAFE_ID.fullmatch(file_id):
            continue
        if not _valid_download(item, directory):
            continue
        raw_path = Path(item["path"])
        resolved_path = raw_path if raw_path.is_absolute() else (directory / raw_path)
        files.append({
            "id": file_id,
            "name": str(item.get("name") or resolved_path.name),
            "filename": resolved_path.name,
            "bytes": int(item.get("bytes") or resolved_path.stat().st_size),
            "course_title": str(item.get("course_title") or ""),
            "download_url": f"/api/task/{task_id}/downloads/{file_id}",
        })
    return {
        "task_id": task_id,
        "output_dir": str(directory),
        "files": files,
    }


def resolve_download_file(store, task_id, file_id, data_dir):
    """Resolve a single validated file path for streaming HTTP download."""
    if not isinstance(file_id, str) or not SAFE_ID.fullmatch(file_id):
        raise ValueError("文件 ID 格式错误")
    try:
        status = store.get_status(task_id)
        details = store.get_details(task_id)
    except KeyError as exc:
        raise TaskNotFound(task_id) from exc
    if status.get("task_type") != "download":
        raise ValueError("此任务不是资源下载任务")
    tool = details.get("tool") if isinstance(details, dict) else {}
    stored_dir = tool.get("output_dir") if isinstance(tool, dict) else None
    directory = Path(stored_dir).resolve() if stored_dir else download_directory(data_dir, task_id)
    results = tool.get("results") if isinstance(tool, dict) and isinstance(tool.get("results"), list) else []
    for item in results:
        if not isinstance(item, dict):
            continue
        if str(item.get("id") or "").strip() != file_id:
            continue
        if item.get("status") != "completed" or not _valid_download(item, directory):
            raise FileNotFoundError("文件尚未就绪或已被移动")
        raw_path = Path(item["path"])
        resolved_path = (raw_path if raw_path.is_absolute() else (directory / raw_path)).resolve()
        if not resolved_path.is_relative_to(directory) or not resolved_path.is_file():
            raise FileNotFoundError("文件不存在或路径无效")
        return resolved_path, resolved_path.name
    raise FileNotFoundError("未找到对应的下载文件")


def create_service(client, cancel_check, purpose=None):
    from api.course_tools import CourseTools
    return CourseTools(client, cancel_check=cancel_check)


def create_homework_service(client, cancel_check, tiku_config=None, review_handler=None):
    from api.homework import HomeworkService
    return HomeworkService(
        client,
        cancel_check=cancel_check,
        tiku_config=tiku_config,
        review_handler=review_handler,
    )


def _sanitize_current(task):
    """分块级热路径写入只有计数器与 current 小卡片，擦洗范围收窄到 current。"""
    sanitize_errors(task.details.get("tool", {}).get("current"))


class _Progress:
    def __init__(self, store, task_id, config):
        self.store, self.task_id, self.config = store, task_id, config
        self.kind = config["task_type"]
        self.metric = {
            "visits": "submitted", "catalog": "chapters", "video_time": "seconds",
            "read_time": "seconds", "download": "bytes",
            "homework_list": "scanned", "homework": "solved_count",
        }[self.kind]
        self.completed = 0
        self._last_save = 0
        # 已记录行（含断点恢复行）的累计量：update() 增量累加，
        # 不再随每个下载分块对 results 全表重算。
        with store.edit(task_id) as task:
            self._recorded = sum(result.get(self.metric, 0) for result in task.details["tool"]["results"])

    def begin(self, course, item, total, unit=None):
        self.completed = 0
        with self.store.edit(self.task_id) as task:
            task.status.update(current_course=course["title"], current_chapter=item.get("chapter_title", ""), current_task=item["name"])
            _set_course_status(task.details, course["courseId"], "running", clazz_id=course.get("clazzId"))
            tool = task.details["tool"]
            tool["current"] = {"name": item["name"], "completed": 0, "total": total, "unit": unit or tool["unit"]}

    def update(self, completed, total, *, count_units=True):
        self.completed = max(0, completed)
        with self.store.edit(self.task_id, sanitize=_sanitize_current) as task:
            tool = task.details["tool"]
            if tool["current"] is not None:
                tool["current"].update(completed=self.completed, total=total)
            if count_units:
                tool["completed_units"] = self._recorded + self.completed
                if self.kind == "catalog":
                    tool["total_units"] = self._recorded + (total or 0)
        now = time.monotonic()
        if count_units and (self.kind == "visits" or now - self._last_save >= 5):
            _checkpoint(self.store, self.task_id)
            self._last_save = now

    def chapters(self, title, completed, total):
        with self.store.edit(self.task_id) as task:
            task.status["current_chapter"] = str(title)
        self.update(completed, total, count_units=self.kind == "catalog")

    def record(self, course, item, state, data=None, message=""):
        row = {"id": item["id"], "name": str(item["name"])[:120], "course_title": str(course["title"])[:120],
               "course_id": str(course["courseId"]), "status": state, "message": str(message)[:240]}
        # Failed downloads remove their partial file. Received bytes are useful
        # only while transferring; they must never be presented as saved files.
        row[self.metric] = 0 if self.kind == "download" and state != "completed" else self.completed
        if data:
            for key in (
                "before", "after", "submitted", "seconds", "path", "bytes",
                "scanned", "total_questions", "solved_count", "saved",
                "unanswered_numbers", "unsupported_numbers", "undecodable_numbers", "sources",
            ):
                if key in data:
                    row[key] = data[key]
        _bound_result_row(row)
        with self.store.edit(self.task_id) as task:
            tool = task.details["tool"]
            tool["results"].append(row)
            self._recorded += row[self.metric]
            tool["completed_units"] = self._recorded
            tool["current"] = None
            if self.kind in {"catalog", "visits", "homework_list"}:
                _set_course_status(task.details, course["courseId"], state, clazz_id=course.get("clazzId"))
            _refresh_counts(task.status, task.details)
        _checkpoint(self.store, self.task_id)


def _course_key(course_or_id, clazz_id=""):
    if isinstance(course_or_id, dict):
        return (str(course_or_id["courseId"]), str(course_or_id.get("clazzId", "")))
    return (str(course_or_id), str(clazz_id or ""))


def _index_enrolled_courses(raw_courses):
    """Index enrolled courses by (courseId, clazzId) while preserving per-courseId lists."""
    by_key = {}
    by_course_id = {}
    for course in raw_courses:
        cid = str(course["courseId"])
        key = _course_key(course)
        if key not in by_key:
            by_key[key] = course
            by_course_id.setdefault(cid, []).append(course)
    return by_key, by_course_id


def _lookup_enrolled(enrolled, course_id, clazz_id=""):
    """Look up a course from either a (courseId, clazzId)-indexed dict or legacy courseId dict."""
    cid = str(course_id)
    zid = str(clazz_id or "")
    if not isinstance(enrolled, dict):
        return {}
    if (cid, zid) in enrolled:
        return enrolled[(cid, zid)]
    if cid in enrolled and isinstance(enrolled[cid], dict):
        return enrolled[cid]
    for key, value in enrolled.items():
        if isinstance(key, tuple) and len(key) == 2 and key[0] == cid and isinstance(value, dict):
            return value
    return {}


def _select_enrolled_courses(enrolled_by_key, enrolled_by_id, course_list):
    """Resolve course_list entries (legacy courseId strings or (courseId, clazzId) keys)."""
    selected = []
    seen = set()
    for entry in course_list:
        matched = []
        if isinstance(entry, (tuple, list)) and len(entry) == 2:
            key = _course_key(entry[0], entry[1])
            if key in enrolled_by_key:
                matched = [enrolled_by_key[key]]
        elif isinstance(entry, dict) and "courseId" in entry:
            cid = str(entry["courseId"])
            zid = str(entry.get("clazzId", ""))
            if zid:
                key = (cid, zid)
                if key in enrolled_by_key:
                    matched = [enrolled_by_key[key]]
            else:
                matched = list(enrolled_by_id.get(cid, ()))
        else:
            token = str(entry)
            if token in enrolled_by_id:
                matched = list(enrolled_by_id[token])
            elif ":" in token:
                cid, zid = token.split(":", 1)
                if (cid, zid) in enrolled_by_key:
                    matched = [enrolled_by_key[(cid, zid)]]
        if not matched:
            raise ValueError("部分课程已不属于当前账号，请重新获取课程列表")
        for course in matched:
            key = _course_key(course)
            if key not in seen:
                seen.add(key)
                selected.append({**course, "title": str(course.get("title", ""))[:120]})
    return selected


def _set_course_status(details, course_id, state, clazz_id=None):
    target = str(course_id)
    target_clazz = None if clazz_id is None else str(clazz_id)
    if target_clazz is not None:
        for course in details.get("courses", []):
            if str(course.get("id")) == target and str(course.get("clazz_id", "")) == target_clazz:
                course["status"] = state
                return
    for course in details.get("courses", []):
        if str(course.get("id")) == target:
            course["status"] = state
            return


def _course_status_from_results(details, course_id, *, partial_run=False):
    target = str(course_id)
    rows = [row for row in details.get("tool", {}).get("results", []) if str(row.get("course_id")) == target]
    if not rows:
        return "skipped" if partial_run else "completed"
    statuses = {row.get("status") for row in rows}
    if partial_run:
        return "partial" if statuses & {"completed", "partial"} else "skipped"
    if statuses == {"completed"}:
        return "completed"
    if statuses == {"error"}:
        return "error"
    if statuses == {"skipped"}:
        return "skipped"
    return "partial"


def _finalize_course_statuses(details, *, cancelled=False):
    results = details.get("tool", {}).get("results", [])
    for course in details.get("courses", []):
        current = course.get("status")
        if current in {"completed", "partial", "error", "skipped", "cancelled"}:
            continue
        target = str(course.get("id"))
        rows = [row for row in results if str(row.get("course_id")) == target]
        if any(row.get("status") in {"completed", "partial"} for row in rows):
            course["status"] = "partial"
        elif cancelled:
            course["status"] = "cancelled" if current == "running" else "skipped"
        else:
            course["status"] = "error" if current == "running" else "skipped"


def _public_resources(service, resources):
    public = []
    for resource in resources:
        item = {key: value for key, value in service.public_resource(resource).items() if key in PUBLIC_RESOURCE_FIELDS}
        if not isinstance(item.get("id"), str) or not SAFE_ID.fullmatch(item["id"]):
            raise ValueError("课程资源标识无效")
        for key in ("name", "course_title", "chapter_title"):
            item[key] = str(item.get(key, ""))[:120]
        public.append(item)
    return public


def _filter_catalog_resources(resources, purpose):
    flag = RESOURCE_FLAGS[purpose]
    if purpose == "video_time":
        return [item for item in resources if item.get(flag) is True or item.get("kind") in {"video", "audio"}]
    if purpose == "read_time":
        return [item for item in resources if item.get(flag) is True or item.get("kind") in {"read", "document"}]
    return [item for item in resources if item.get(flag) is True]


def _json_size(value):
    return len(json.dumps(value, ensure_ascii=True, allow_nan=False,
                          separators=(",", ":")).encode("utf-8"))


def _wire_size(details):
    # Flask's default JSON encoder escapes Chinese characters; use that exact
    # representation instead of measuring only an unescaped resources array.
    return _json_size({"status": True, "data": details}) + 1


def _bound_result_row(row):
    # Include the array separator. Trim display text by whole Unicode code
    # points; identifiers, numeric results and saved paths must remain exact.
    excess = _json_size(row) + 1 - RESULT_RESERVE_BYTES
    for key in ("message", "name", "course_title"):
        if excess <= 0:
            break
        value = row[key]
        end = len(value)
        while end and excess > 0:
            end -= 1
            excess -= _json_size(value[end]) - 2  # Exclude JSON string quotes.
        row[key] = value[:end]


def _catalog_fits(details, resources):
    if len(resources) > MAX_CATALOG_ITEMS:
        return False
    candidate = deepcopy(details)
    candidate["tool"]["resources"] = resources
    course_count = len(candidate["tool"].get("course_ids", []))
    remaining_results = max(0, course_count - len(candidate["tool"].get("results", [])))
    return (_wire_size(candidate)
            + remaining_results * RESULT_RESERVE_BYTES
            + SNAPSHOT_OVERHEAD_BYTES <= MAX_SNAPSHOT_BYTES)


def _selection_fits(details, resources):
    candidate = deepcopy(details)
    candidate["tool"]["resources"] = resources
    return (len(resources) <= MAX_ITEMS
            and _wire_size(candidate) + len(resources) * RESULT_RESERVE_BYTES
            + SNAPSHOT_OVERHEAD_BYTES <= MAX_SNAPSHOT_BYTES)


def _fit_catalog_prefix(details, existing, incoming):
    """Return the largest prefix of incoming that keeps the catalog within budget."""
    if _catalog_fits(details, [*existing, *incoming]):
        return incoming
    low, high = 0, len(incoming)
    while low < high:
        mid = (low + high + 1) // 2
        if _catalog_fits(details, [*existing, *incoming[:mid]]):
            low = mid
        else:
            high = mid - 1
    return incoming[:low]


def _outcome(store, task_id, *, fatal=False):
    status = store.get_status(task_id)
    tool = store.get_details(task_id)["tool"]
    results = tool["results"]
    failed = fatal or any(result["status"] == "error" for result in results)
    partial = any(result["status"] == "partial" for result in results)
    skipped = any(result["status"] == "skipped" for result in results)
    if status.get("task_type") in CATALOG_TYPES:
        useful = any(result["status"] in {"completed", "partial"} for result in results) or bool(tool.get("resources"))
    else:
        useful = any(result["status"] in {"completed", "partial"} for result in results) or tool["completed_units"] > 0
    if failed and not useful:
        return "error"
    return "partial" if failed or partial or skipped else "completed"


def run_tool_task(task_id, store, config, data_dir, client_factory):
    """Run only authenticated, bounded operations; publish terminal state last."""
    progress = _Progress(store, task_id, config)
    cancelled = lambda: store.is_cancelled(task_id)
    get_cancel_ev = getattr(store, "get_cancel_event", None)
    if callable(get_cancel_ev):
        cancelled.cancel_event = get_cancel_ev(task_id)
    outcome, error = "error", None

    try:
        with task_log_sink(store, task_id):
            try:
                if cancelled():
                    return
                with client_factory(config["username"], config["password"]) as client:
                    request_captcha_fn = getattr(store, "request_captcha", None)
                    if callable(request_captcha_fn) and hasattr(client, "captcha_handler"):
                        def _tool_captcha_handler(payload=None, **kwargs):
                            params = dict(payload) if isinstance(payload, dict) else {}
                            params.update(kwargs)
                            params.setdefault("cancel_check", cancelled)
                            return request_captcha_fn(task_id, **params)
                        client.captcha_handler = _tool_captcha_handler
                    result = client.login(login_with_cookies=config["use_cookies"])
                    if not result["status"]:
                        raise LoginError(result.get("msg", "登录失败"))
                    if cancelled():
                        return
                    enrolled, enrolled_by_id = _index_enrolled_courses(client.get_course_list())
                    service = create_service(client, cancelled, config["tool_options"].get("purpose", config["task_type"]))
                    if config["task_type"] == "read_time" and "urls" in config["tool_options"]:
                        url_courses = []
                        seen_courses = set()
                        for raw_url in config["tool_options"]["urls"]:
                            parsed_url = parse_studentstudy_url(raw_url)
                            course_id = parsed_url["courseId"]
                            clazz_id = parsed_url.get("clazzId", "")
                            key = (course_id, clazz_id)
                            if key in seen_courses:
                                continue
                            seen_courses.add(key)
                            matched = _lookup_enrolled(enrolled, course_id, clazz_id)
                            title = str(matched.get("title") or f"课程 {course_id}")[:120]
                            url_courses.append({
                                "id": course_id,
                                "clazz_id": clazz_id or str(matched.get("clazzId") or ""),
                                "title": title,
                                "status": "pending",
                                "chapters": [],
                            })
                        with store.edit(task_id) as task:
                            task.details["courses"] = url_courses
                        _run_read_urls(task_id, store, config, service, enrolled, progress, cancelled)
                    elif config["task_type"] in {"homework", "homework_list"} and "urls" in config["tool_options"]:
                        url_courses = []
                        seen_courses = set()
                        for raw_url in config["tool_options"]["urls"]:
                            parsed_url = parse_homework_url(raw_url)
                            course_id = parsed_url["courseId"]
                            clazz_id = parsed_url.get("clazzId", "")
                            key = (course_id, clazz_id)
                            if key in seen_courses:
                                continue
                            seen_courses.add(key)
                            matched = _lookup_enrolled(enrolled, course_id, clazz_id)
                            title = str(matched.get("title") or f"课程 {course_id}")[:120]
                            url_courses.append({
                                "id": course_id,
                                "clazz_id": clazz_id or str(matched.get("clazzId") or ""),
                                "title": title,
                                "status": "pending",
                                "chapters": [],
                            })
                        with store.edit(task_id) as task:
                            task.details["courses"] = url_courses
                        if config["task_type"] == "homework_list":
                            hw_service = create_homework_service(client, cancelled, config.get("tiku_config"))
                            _run_homework_list_urls(task_id, store, config, hw_service, enrolled, progress, cancelled)
                        else:
                            hw_service = create_homework_service(
                                client,
                                cancelled,
                                config.get("tiku_config"),
                                review_handler=lambda payload: store.wait_for_quiz_review(task_id, payload),
                            )
                            _run_homework_urls(task_id, store, config, hw_service, enrolled, progress, cancelled)
                    else:
                        courses = _select_enrolled_courses(enrolled, enrolled_by_id, config["course_list"])
                        with store.edit(task_id) as task:
                            task.details["courses"] = [
                                {
                                    "id": str(course["courseId"]),
                                    "clazz_id": str(course.get("clazzId", "")),
                                    "title": course["title"],
                                    "status": "pending",
                                    "chapters": [],
                                }
                                for course in courses
                            ]
                        if config["task_type"] == "homework_list":
                            hw_service = create_homework_service(client, cancelled, config.get("tiku_config"))
                            _run_homework_list(task_id, store, config, hw_service, courses, progress, cancelled)
                        elif config["task_type"] == "homework":
                            hw_service = create_homework_service(
                                client,
                                cancelled,
                                config.get("tiku_config"),
                                review_handler=lambda payload: store.wait_for_quiz_review(task_id, payload),
                            )
                            _run_homework(task_id, store, config, hw_service, courses, progress, cancelled)
                        elif config["task_type"] in {"catalog", "visits"}:
                            _run_courses(task_id, store, config, service, courses, progress, cancelled)
                        elif config["task_type"] == "video_time" and config["tool_options"].get("mode") == "full_course":
                            _run_full_video_time(task_id, store, config, service, courses, progress, cancelled)
                        else:
                            _run_resources(task_id, store, config, service, courses, progress, cancelled, data_dir)
                    outcome = _outcome(store, task_id)
                    if outcome == "error":
                        results = store.get_details(task_id)["tool"]["results"]
                        if len(results) == 1 and results[0].get("message"):
                            error = results[0]["message"]
                        else:
                            error = "操作未完成，请查看执行结果后重试"
                    elif outcome != "completed":
                        error = "部分操作未完成，请查看执行结果后重试"
                    if outcome == "completed" and (
                        config["task_type"] == "download"
                        or (
                            config["task_type"] == "video_time"
                            and config["tool_options"].get("mode") in {"full", "full_course"}
                        )
                    ):
                        with store.edit(task_id) as task:
                            if config["task_type"] == "download" or task.details["tool"].get("total_units") is None:
                                task.details["tool"]["total_units"] = task.details["tool"]["completed_units"]
                    logger.info("{}执行结束", TASK_LABELS[config["task_type"]])
            except Exception as exc:
                error = str(exc)
                outcome = _outcome(store, task_id, fatal=True)
                if not cancelled():
                    logger.error("课程工具执行失败：{}", exc)
            finally:
                if cancelled():
                    outcome, error = "cancelled", None
                    logger.info("课程工具已停止，已完成的记录和下载文件已保留")
    finally:
        # 已无 worker 会再回到 record()；终态不得残留"正在处理"的卡片或"等待中"的课程。
        try:
            with store.edit(task_id) as task:
                tool = task.details.get("tool")
                if tool is not None:
                    tool["current"] = None
                _finalize_course_statuses(task.details, cancelled=outcome == "cancelled")
        except TaskNotFound:
            pass
        if config.get("task_type") not in CATALOG_TYPES:
            shutdown_manager.finish_task(store, task_id, outcome, error=error)
        else:
            store.finish(task_id, outcome, error=error)


def _run_courses(task_id, store, config, service, courses, progress, cancelled):
    options = config["tool_options"]
    for course in courses:
        if cancelled():
            break
        item = {"id": str(course["courseId"]), "name": course["title"]}
        progress.begin(course, item, options.get("count"))
        try:
            state = "completed"
            if config["task_type"] == "visits":
                result = service.add_visits(course, options["count"], options["interval"], on_progress=progress.update)
                message = f"已成功提交 {result['submitted']} 次访问；平台统计以返回值为准"
            else:
                purpose = options["purpose"]
                scanned = _public_resources(service, service.scan_course(course, on_chapter=progress.chapters))
                found = _filter_catalog_resources(scanned, purpose)
                with store.edit(task_id) as task:
                    resources = task.details["tool"]["resources"]
                    existing_ids = {entry["id"] for entry in resources}
                    incoming = list({entry["id"]: entry for entry in found if entry["id"] not in existing_ids}.values())
                    merged = [*resources, *incoming]
                    if _catalog_fits(task.details, merged):
                        task.details["tool"]["resources"] = merged
                        if not found and scanned:
                            message = f"读取到 0 个符合当前功能的资源（课程共 {len(scanned)} 个其他类型资源）"
                        else:
                            message = f"读取到 {len(found)} 个资源"
                    elif len(courses) > 1 and resources:
                        raise ValueError("课程资源过多，请减少勾选课程后分批读取")
                    else:
                        flag = RESOURCE_FLAGS[purpose]
                        prioritized = [entry for entry in incoming if entry.get(flag) is True] + [
                            entry for entry in incoming if entry.get(flag) is not True
                        ]
                        kept = _fit_catalog_prefix(task.details, resources, prioritized)
                        if not kept:
                            raise ValueError(
                                "单门课程资源过多，无法在单次请求中完整返回"
                                if len(courses) == 1 else "课程资源过多，请减少勾选课程后分批读取"
                            )
                        task.details["tool"]["resources"] = [*resources, *kept]
                        state = "partial"
                        if purpose == "read_time":
                            message = f"课程资源过多，已保留前 {len(kept)} / {len(incoming)} 个资源；其余章节可使用“按章节链接”阅读"
                        else:
                            message = f"课程资源过多，已保留前 {len(kept)} / {len(incoming)} 个资源；其余资源超出单次响应上限未载入"
                result = {}
            progress.record(course, item, state, result, message)
            logger.info("{}：{}", course["title"], message)
        except CheckpointError:
            raise
        except Exception as exc:
            state = "skipped" if cancelled() else "error"
            progress.record(course, item, state, message="已停止" if cancelled() else str(exc))
            if not cancelled():
                logger.error("{}处理失败：{}", course["title"], exc)
            else:
                break


def _read_message(result):
    message = f"已提交 {result['seconds']} 秒阅读记录，平台统计可能延迟更新（次日更新）"
    before, target = result.get("before_minutes"), result.get("target_minutes")
    if before is not None or target is not None:
        message += f"；开始前平台显示 {_minutes_text(before)} / {_minutes_text(target)} 分钟"
    return message


def _run_read_urls(task_id, store, config, service, enrolled, progress, cancelled):
    options = config["tool_options"]
    seconds = round(options["minutes"] * 60)
    for index, raw_url in enumerate(options["urls"], 1):
        if cancelled():
            break
        parsed = parse_studentstudy_url(raw_url)
        course_id = parsed["courseId"]
        clazz_id = parsed.get("clazzId", "")
        chapter_id = parsed["chapterId"]
        matched = _lookup_enrolled(enrolled, course_id, clazz_id)
        course_title = str(matched.get("title") or f"课程 {course_id}")[:120]
        course = {"courseId": course_id, "clazzId": clazz_id or str(matched.get("clazzId") or ""), "title": course_title}
        item = {"id": f"url-{index}", "name": f"章节 {chapter_id}", "chapter_title": f"章节 {chapter_id}"}
        progress.begin(course, item, seconds)
        try:
            url_enrolled = {course_id: matched} if matched else {}
            result = service.read_study_url(raw_url, seconds, enrolled=url_enrolled, on_progress=progress.update)
            message = _read_message(result)
            progress.record(course, item, "completed", result, message)
            logger.info("{}（{}）：{}", course_title, item["name"], message)
        except CheckpointError:
            raise
        except Exception as exc:
            state = "skipped" if cancelled() else "error"
            progress.record(course, item, state, message="已停止" if cancelled() else str(exc))
            if not cancelled():
                logger.error("{}（{}）处理失败：{}", course_title, item["name"], exc)
            else:
                break
    if not cancelled():
        with store.edit(task_id) as task:
            for course in task.details.get("courses", []):
                course["status"] = _course_status_from_results(task.details, course["id"])


def _run_resources(task_id, store, config, service, courses, progress, cancelled, data_dir):
    kind, options = config["task_type"], config["tool_options"]
    details = store.get_details(task_id)
    selected = details["tool"]["resources"]
    if {item["id"] for item in selected} != set(options["resource_ids"]):
        raise ValueError("保存的资源选择不完整，请重新读取资源列表")
    directory = None
    if kind == "download":
        directory = download_directory(data_dir, task_id, create=True, custom=options.get("download_dir"))
        with store.edit(task_id) as task:
            task.details["tool"]["output_dir"] = str(directory)
        _checkpoint(store, task_id)
    completed = {row["id"] for row in details["tool"]["results"] if row["status"] == "completed"}
    for course in courses:
        if cancelled():
            break
        items = [item for item in selected if item["course_id"] == str(course["courseId"]) and item["id"] not in completed]
        if not items:
            with store.edit(task_id) as task:
                _set_course_status(
                    task.details,
                    course["courseId"],
                    _course_status_from_results(task.details, course["courseId"]),
                    clazz_id=course.get("clazzId"),
                )
            continue
        progress.begin(course, {"name": "刷新课程资源"}, None, "章节")
        try:
            fresh = {resource["id"]: resource for resource in service.scan_course(course, on_chapter=progress.chapters)}
        except CheckpointError:
            raise
        except Exception as exc:
            for item in items:
                progress.completed = 0
                progress.record(course, item, "skipped" if cancelled() else "error", message="已停止" if cancelled() else str(exc))
            with store.edit(task_id) as task:
                _set_course_status(
                    task.details,
                    course["courseId"],
                    _course_status_from_results(task.details, course["courseId"], partial_run=cancelled()),
                    clazz_id=course.get("clazzId"),
                )
            if not cancelled():
                logger.error("刷新课程资源失败：{}", exc)
            continue
        for item in items:
            if cancelled():
                break
            full_mode = kind == "video_time" and options.get("mode") == "full"
            if full_mode:
                duration_hint = item.get("duration")
                seconds = round(float(duration_hint)) if isinstance(duration_hint, (int, float)) and not isinstance(duration_hint, bool) and duration_hint > 0 else None
            else:
                seconds = round(options["minutes"] * 60) if kind in TIMED_TOOLS else None
            progress.begin(course, item, seconds)
            try:
                resource = fresh.get(item["id"])
                if resource is None:
                    raise ValueError("此资源已不可用或章节未开放，请重新读取资源列表")
                if kind == "video_time":
                    if full_mode:
                        speed = options.get("speed", 1.0)
                        result = service.watch_video(
                            course, resource, full_duration=True, speed=speed, on_progress=progress.update,
                        )
                        message = f"已完整播放 {result['seconds']} 秒（{speed:g}x），平台统计可能延迟更新"
                    else:
                        result = service.watch_video(course, resource, seconds, on_progress=progress.update)
                        message = f"已提交 {result['seconds']} 秒观看记录，平台统计可能延迟更新"
                elif kind == "read_time":
                    result = service.read_resource(course, resource, seconds, on_progress=progress.update)
                    message = _read_message(result)
                else:
                    result = service.download_resource(course, resource, directory, on_progress=progress.update)
                    # The task directory is displayed once; rows retain its
                    # relative filename, which also keeps large lists bounded.
                    result = {**result, "path": Path(result["path"]).relative_to(directory).as_posix()}
                    message = "文件已保存"
                progress.record(course, item, "completed", result, message)
                logger.info("{}：{}", item["name"], message)
            except CheckpointError:
                if kind == "download":
                    # The downloader has removed the unfinished part file.
                    # A row already added by record() represents a published
                    # file and must remain visible even if saving it failed.
                    with store.edit(task_id) as task:
                        tool = task.details["tool"]
                        tool["completed_units"] = sum(row.get("bytes", 0) for row in tool["results"] if row["status"] == "completed")
                        tool["current"] = None
                raise
            except Exception as exc:
                progress.record(course, item, "skipped" if cancelled() else "error", message="已停止" if cancelled() else str(exc))
                if not cancelled():
                    logger.error("{}处理失败：{}", item["name"], exc)
                else:
                    break
        with store.edit(task_id) as task:
            _set_course_status(
                task.details,
                course["courseId"],
                _course_status_from_results(task.details, course["courseId"], partial_run=cancelled()),
                clazz_id=course.get("clazzId"),
            )


def _run_full_video_time(task_id, store, config, service, courses, progress, cancelled):
    """Scan all watchable audio/video items across selected courses and replay each from 0s to full duration."""
    options = config["tool_options"]
    speed = options.get("speed", 1.0)
    scanned_courses = []
    scan_records = 0

    for course in courses:
        if cancelled():
            break
        progress.begin(course, {"name": f"扫描音视频：{course['title']}"}, None, "章节")
        try:
            raw = service.scan_course(course, on_chapter=progress.chapters)
            watchable = [
                resource for resource in raw
                if resource.get("kind") in {"video", "audio"} and resource.get("watchable") is True
            ]
            if not watchable:
                scan_records += 1
                progress.completed = 0
                progress.record(
                    course,
                    {"id": str(course["courseId"]), "name": course["title"]},
                    "completed",
                    {"seconds": 0},
                    "未找到可播放的音视频资源",
                )
                with store.edit(task_id) as task:
                    _set_course_status(task.details, course["courseId"], "completed", clazz_id=course.get("clazzId"))
                logger.info("{}：未找到可播放的音视频资源", course["title"])
                continue
            scanned_courses.append((course, watchable))
        except CheckpointError:
            raise
        except Exception as exc:
            scan_records += 1
            progress.completed = 0
            state = "skipped" if cancelled() else "error"
            progress.record(
                course,
                {"id": str(course["courseId"]), "name": course["title"]},
                state,
                {"seconds": 0},
                message="已停止" if cancelled() else str(exc),
            )
            with store.edit(task_id) as task:
                _set_course_status(
                    task.details,
                    course["courseId"],
                    "cancelled" if cancelled() else "error",
                    clazz_id=course.get("clazzId"),
                )
            if not cancelled():
                logger.error("{}扫描音视频失败：{}", course["title"], exc)
            else:
                break

    if cancelled():
        return

    all_media = [res for _, items in scanned_courses for res in items]
    total_tasks = scan_records + len(all_media)
    known_durations = [
        res.get("duration") for res in all_media
        if isinstance(res.get("duration"), (int, float)) and not isinstance(res.get("duration"), bool) and res.get("duration") > 0
    ]
    total_seconds = round(sum(float(d) for d in known_durations)) if all_media and len(known_durations) == len(all_media) else None
    with store.edit(task_id) as task:
        task.status["total"] = total_tasks
        task.status["stats"]["total_tasks"] = total_tasks
        if total_seconds is not None:
            task.details["tool"]["total_units"] = total_seconds

    for course, items in scanned_courses:
        if cancelled():
            break
        for resource in items:
            if cancelled():
                break
            duration_hint = resource.get("duration")
            expected = round(float(duration_hint)) if isinstance(duration_hint, (int, float)) and not isinstance(duration_hint, bool) and duration_hint > 0 else None
            progress.begin(course, resource, expected)
            try:
                result = service.watch_video(
                    course, resource, full_duration=True, speed=speed, on_progress=progress.update,
                )
                message = f"已完整播放 {result['seconds']} 秒（{speed:g}x），平台统计可能延迟更新"
                progress.record(course, resource, "completed", result, message)
                logger.info("{}：{}", resource["name"], message)
            except CheckpointError:
                raise
            except Exception as exc:
                progress.record(
                    course,
                    resource,
                    "skipped" if cancelled() else "error",
                    message="已停止" if cancelled() else str(exc),
                )
                if not cancelled():
                    logger.error("{}处理失败：{}", resource["name"], exc)
                else:
                    break
        with store.edit(task_id) as task:
            _set_course_status(
                task.details,
                course["courseId"],
                _course_status_from_results(task.details, course["courseId"], partial_run=cancelled()),
                clazz_id=course.get("clazzId"),
            )


def _public_homeworks(hw_service, homeworks):
    public = []
    for hw in homeworks:
        item = {key: value for key, value in hw_service.public_homework(hw).items() if key in PUBLIC_RESOURCE_FIELDS}
        if not isinstance(item.get("id"), str) or not SAFE_ID.fullmatch(item["id"]):
            raise ValueError("作业标识无效")
        for key in ("name", "title", "course_title"):
            if key in item:
                item[key] = str(item.get(key, ""))[:120]
        if "status" in item:
            item["status"] = str(item.get("status", ""))[:40]
        if "deadline" in item:
            item["deadline"] = str(item.get("deadline", ""))[:80]
        public.append(item)
    return public


def _merge_homework_catalog_entries(task_id, store, scanned, *, overflow_error: str):
    """Merge scanned public homework items into task catalog within snapshot budget."""
    doable_count = sum(1 for entry in scanned if entry.get("doable") is True)
    state = "completed"
    with store.edit(task_id) as task:
        resources = task.details["tool"]["resources"]
        existing_ids = {entry["id"] for entry in resources}
        incoming = [entry for entry in scanned if entry["id"] not in existing_ids]
        merged = [*resources, *incoming]
        if _catalog_fits(task.details, merged):
            task.details["tool"]["resources"] = merged
            if not scanned:
                message = "未检测到独立作业"
            else:
                message = f"读取到 {len(scanned)} 项作业（其中 {doable_count} 项可作答）"
        else:
            prioritized = [e for e in incoming if e.get("doable") is True] + [
                e for e in incoming if e.get("doable") is not True
            ]
            kept = _fit_catalog_prefix(task.details, resources, prioritized)
            if not kept:
                raise ValueError(overflow_error)
            task.details["tool"]["resources"] = [*resources, *kept]
            state = "partial"
            message = f"作业列表过多，已保留前 {len(kept)} / {len(incoming)} 项"
    return state, message


def _run_homework_list(task_id, store, config, hw_service, courses, progress, cancelled):
    for course in courses:
        if cancelled():
            break
        item = {"id": str(course["courseId"]), "name": course["title"]}
        progress.begin(course, item, 1, "页")
        try:
            scanned = _public_homeworks(
                hw_service,
                hw_service.list_course_homeworks(
                    course,
                    on_page=lambda done, total: progress.update(done, total, count_units=False),
                ),
            )
            state, message = _merge_homework_catalog_entries(
                task_id, store, scanned, overflow_error="作业列表过多，请减少勾选课程后分批读取",
            )
            progress.completed = 1
            progress.record(course, item, state, {"scanned": 1}, message)
            logger.info("{}：{}", course["title"], message)
        except CheckpointError:
            raise
        except Exception as exc:
            state = "skipped" if cancelled() else "error"
            progress.completed = 0
            progress.record(course, item, state, {"scanned": 0}, message="已停止" if cancelled() else str(exc))
            if not cancelled():
                logger.error("{}作业列表读取失败：{}", course["title"], exc)
            else:
                break


def _run_homework(task_id, store, config, hw_service, courses, progress, cancelled):
    options = config["tool_options"]
    details = store.get_details(task_id)
    selected = details["tool"]["resources"]
    if {item["id"] for item in selected} != set(options["resource_ids"]):
        raise ValueError("保存的作业选择不完整，请重新读取作业列表")

    tiku = hw_service.tiku_factory(hw_service.tiku_config)
    try:
        if getattr(tiku, "DISABLE", False):
            raise RuntimeError("未启用 AI 答题或外部 OCS 题库，请先在答题设置或 AI 工作台中启用后再处理独立作业")

        completed = {row["id"] for row in details["tool"]["results"] if row["status"] == "completed"}
        for course in courses:
            if cancelled():
                break
            items = [item for item in selected if item["course_id"] == str(course["courseId"]) and item["id"] not in completed]
            if not items:
                with store.edit(task_id) as task:
                    _set_course_status(
                        task.details,
                        course["courseId"],
                        _course_status_from_results(task.details, course["courseId"]),
                        clazz_id=course.get("clazzId"),
                    )
                continue

            progress.begin(course, {"name": "刷新课程作业列表"}, None, "页")
            try:
                fresh_list = hw_service.list_course_homeworks(
                    course,
                    on_page=lambda done, total: progress.update(done, total, count_units=False),
                )
                fresh_by_id = {hw["id"]: hw for hw in fresh_list}
                fresh_by_work = {
                    (hw.get("work_id", ""), hw.get("work_answer_id", "")): hw
                    for hw in fresh_list if hw.get("work_id")
                }
            except CheckpointError:
                raise
            except Exception as exc:
                for item in items:
                    progress.completed = 0
                    progress.record(course, item, "skipped" if cancelled() else "error", message="已停止" if cancelled() else str(exc))
                with store.edit(task_id) as task:
                    _set_course_status(
                        task.details,
                        course["courseId"],
                        _course_status_from_results(task.details, course["courseId"], partial_run=cancelled()),
                        clazz_id=course.get("clazzId"),
                    )
                if not cancelled():
                    logger.error("刷新课程作业列表失败：{}", exc)
                continue

            for item in items:
                if cancelled():
                    break

                def _solve_selected(cur_item=item, cur_course=course):
                    fresh = fresh_by_id.get(cur_item["id"])
                    if fresh is None and cur_item.get("work_id"):
                        fresh = fresh_by_work.get((cur_item.get("work_id", ""), cur_item.get("work_answer_id", "")))
                    if fresh is None:
                        raise ValueError("该作业已不可用或列表已变更，请重新读取作业列表")
                    return hw_service.solve_and_save_homework(
                        cur_course,
                        fresh,
                        on_progress=lambda done, total: progress.update(done, total, count_units=False),
                        tiku=tiku,
                    )

                if not execute_homework_solve_item(
                    course,
                    item,
                    solve_fn=_solve_selected,
                    progress=progress,
                    cancelled=cancelled,
                    checkpoint_error_cls=CheckpointError,
                    use_result_title=False,
                ):
                    break

            with store.edit(task_id) as task:
                _set_course_status(
                    task.details,
                    course["courseId"],
                    _course_status_from_results(task.details, course["courseId"], partial_run=cancelled()),
                    clazz_id=course.get("clazzId"),
                )
    finally:
        if hasattr(tiku, "close"):
            try:
                tiku.close()
            except Exception as exc:
                logger.debug("关闭独立作业题库资源失败: {}", exc)


def _course_from_homework_url(parsed, enrolled):
    course_id = parsed["courseId"]
    base = _lookup_enrolled(enrolled, course_id, parsed.get("clazzId", ""))
    return {
        **base,
        "courseId": course_id,
        "clazzId": parsed["clazzId"] or str(base.get("clazzId") or ""),
        "cpi": parsed["cpi"] or str(base.get("cpi") or ""),
        "title": str(base.get("title") or f"课程 {course_id}")[:120],
    }


def _run_homework_list_urls(task_id, store, config, hw_service, enrolled, progress, cancelled):
    options = config["tool_options"]
    for index, raw_url in enumerate(options["urls"], 1):
        if cancelled():
            break
        parsed = parse_homework_url(raw_url)
        course = _course_from_homework_url(parsed, enrolled)
        item = {"id": f"url-{index}", "name": course["title"]}
        progress.begin(course, item, 1, "页")
        try:
            scanned = _public_homeworks(
                hw_service,
                hw_service.list_course_homeworks(
                    course,
                    on_page=lambda done, total: progress.update(done, total, count_units=False),
                    list_url_override=raw_url,
                ),
            )
            state, message = _merge_homework_catalog_entries(
                task_id, store, scanned, overflow_error="作业列表过多，请减少链接数量后分批读取",
            )
            progress.completed = 1
            progress.record(course, item, state, {"scanned": 1}, message)
            logger.info("{}：{}", course["title"], message)
        except CheckpointError:
            raise
        except Exception as exc:
            state = "skipped" if cancelled() else "error"
            progress.completed = 0
            progress.record(course, item, state, {"scanned": 0}, message="已停止" if cancelled() else str(exc))
            if not cancelled():
                logger.error("{}作业列表读取失败：{}", course["title"], exc)
            else:
                break


def _record_homework_solve_result(course, item, result, progress):
    row_state, solved_count, row_data, message = classify_homework_result_row(result)
    progress.completed = solved_count
    display_item = item
    if result.get("homework_title") and str(result["homework_title"]).strip():
        display_item = {**item, "name": str(result["homework_title"]).strip()}
    progress.record(course, display_item, row_state, row_data, message)
    logger.info("{}：{}", display_item["name"], message)


def _run_homework_urls(task_id, store, config, hw_service, enrolled, progress, cancelled):
    options = config["tool_options"]
    tiku = hw_service.tiku_factory(hw_service.tiku_config)
    try:
        if getattr(tiku, "DISABLE", False):
            raise RuntimeError("未启用 AI 答题或外部 OCS 题库，请先在答题设置或 AI 工作台中启用后再处理独立作业")

        planned_total = len(options["urls"])
        for index, raw_url in enumerate(options["urls"], 1):
            if cancelled():
                break
            parsed = parse_homework_url(raw_url)
            course = _course_from_homework_url(parsed, enrolled)

            if parsed["kind"] in {"dowork", "mobilelearn_quiz"}:
                is_ml = parsed["kind"] == "mobilelearn_quiz"
                item_id_val = parsed["activeId"] if is_ml else parsed["workId"]
                hw_item = {
                    "id": f"url-{index}",
                    "course_id": course["courseId"],
                    "course_title": course["title"],
                    "clazz_id": course["clazzId"],
                    "cpi": course["cpi"],
                    "fid": parsed.get("fid", ""),
                    "work_id": item_id_val,
                    "active_id": parsed["activeId"] if is_ml else "",
                    "work_answer_id": parsed["workAnswerId"],
                    "name": f"随堂测验 {item_id_val}" if is_ml else f"作业 {item_id_val}",
                    "title": f"随堂测验 {item_id_val}" if is_ml else f"作业 {item_id_val}",
                    "doable": True,
                    "expired": False,
                    "submitted": False,
                    "not_started": False,
                    "source_kind": "mobilelearn_quiz" if is_ml else "dowork",
                    "do_url": raw_url,
                }
                if not execute_homework_solve_item(
                    course,
                    hw_item,
                    solve_fn=lambda c=course, h=hw_item: hw_service.solve_and_save_homework(
                        c,
                        h,
                        on_progress=lambda done, total: progress.update(done, total, count_units=False),
                        tiku=tiku,
                    ),
                    progress=progress,
                    cancelled=cancelled,
                    checkpoint_error_cls=CheckpointError,
                    use_result_title=True,
                ):
                    break
            else:
                scan_item = {"id": f"url-list-{index}", "name": f"读取作业列表：{course['title']}"}
                progress.begin(course, scan_item, 1, "页")
                try:
                    scanned = hw_service.list_course_homeworks(
                        course,
                        on_page=lambda done, total: progress.update(done, total, count_units=False),
                        list_url_override=raw_url,
                    )
                except CheckpointError:
                    raise
                except Exception as exc:
                    progress.completed = 0
                    progress.record(
                        course,
                        scan_item,
                        "skipped" if cancelled() else "error",
                        {"solved_count": 0, "saved": False},
                        message="已停止" if cancelled() else str(exc),
                    )
                    if not cancelled():
                        logger.error("读取作业列表失败（{}）：{}", course["title"], exc)
                    else:
                        break
                    continue

                doable = [hw for hw in scanned if hw.get("doable") is True]
                if not doable:
                    progress.completed = 0
                    progress.record(
                        course,
                        {"id": f"url-list-{index}", "name": course["title"]},
                        "completed",
                        {"solved_count": 0, "saved": False},
                        f"共检测到 {len(scanned)} 项作业，暂无待做项",
                    )
                    continue

                if len(doable) > 1:
                    planned_total += len(doable) - 1
                    with store.edit(task_id) as task:
                        task.status["total"] = planned_total
                        task.status["stats"]["total_tasks"] = planned_total

                for hw in doable:
                    if cancelled():
                        break
                    if not execute_homework_solve_item(
                        course,
                        hw,
                        solve_fn=lambda c=course, h=hw: hw_service.solve_and_save_homework(
                            c,
                            h,
                            on_progress=lambda done, total: progress.update(done, total, count_units=False),
                            tiku=tiku,
                        ),
                        progress=progress,
                        cancelled=cancelled,
                        checkpoint_error_cls=CheckpointError,
                        use_result_title=True,
                    ):
                        break

        if not cancelled():
            with store.edit(task_id) as task:
                for course_entry in task.details.get("courses", []):
                    course_entry["status"] = _course_status_from_results(task.details, course_entry["id"])
    finally:
        if hasattr(tiku, "close"):
            try:
                tiku.close()
            except Exception as exc:
                logger.debug("关闭独立作业题库资源失败: {}", exc)
