# -*- coding: utf-8 -*-
"""
核心课程学习调度与执行模块

承载 CLI (`main.py`) 与 Web/Desktop 后端 (`app.py`) 共享的课程初始化、
课程过滤、单任务点执行、单章节执行、多线程章节调度器与课程复核逻辑。
"""
import enum
import math
import sys
import threading
import time
from concurrent.futures.thread import ThreadPoolExecutor
from contextlib import nullcontext
from contextvars import copy_context
from dataclasses import dataclass, field, replace
from queue import PriorityQueue
from typing import Any, Sequence

import requests

from api.answer import Tiku
from api.base import Account, Chaoxing, StudyResult, _is_cancelled
from api.config import GlobalConst as gc
from api.exceptions import InputFormatError
from api.live import Live
from api.live_process import LiveProcessor
from api.logger import logger
from api.privacy import redact
from api.verification import verify_course

NETWORK_EXCEPTIONS = (
    requests.exceptions.ConnectionError,
    requests.exceptions.Timeout,
    requests.exceptions.SSLError,
    requests.exceptions.ChunkedEncodingError,
)
DEFAULT_NETWORK_BACKOFF_THRESHOLD = 5
DEFAULT_NETWORK_BACKOFF_SCHEDULE = (10.0, 20.0, 40.0)
DEFAULT_NETWORK_FAILURE_LIMIT = 15
NETWORK_CIRCUIT_OPEN_MESSAGE = "网络连接持续中断，已提前中止剩余章节避免无效重试"
MEDIA_JOB_TYPES = frozenset({"video", "audio", "live"})
MEDIA_LOCK = threading.Lock()
CAPTCHA_PAGE_REASON = "超星要求输入图片验证码"


def is_media_job(job: dict[str, Any] | None) -> bool:
    """Return True for media playback jobs that Chaoxing tracks sequentially."""
    if not isinstance(job, dict):
        return False
    return str(job.get("type", "")).lower() in MEDIA_JOB_TYPES


def _acquire_media_lock(cancel_check=None) -> bool:
    """Acquire MEDIA_LOCK while remaining responsive to cancellation."""
    while True:
        if _is_cancelled(cancel_check):
            return False
        if MEDIA_LOCK.acquire(timeout=0.1):
            if _is_cancelled(cancel_check):
                MEDIA_LOCK.release()
                return False
            return True


def _is_network_exception(exc: BaseException | None) -> bool:
    return isinstance(exc, NETWORK_EXCEPTIONS)


class ChapterResult(enum.Enum):
    SUCCESS = 0
    ERROR = 1
    NOT_OPEN = 2
    PENDING = 3
    EMPTY = 4
    SKIPPED = 5


def validate_jobs(value):
    """Validate the same worker limit for CLI and API callers."""
    if isinstance(value, bool):
        raise InputFormatError("并发章节数不能为布尔值，请输入 1 到 16 的整数")
    if not isinstance(value, (int, str)):
        raise InputFormatError("并发章节数必须为 1 到 16 的整数")
    try:
        jobs = int(value)
    except ValueError as exc:
        raise InputFormatError("并发章节数必须为 1 到 16 的整数") from exc
    if not 1 <= jobs <= 16:
        raise InputFormatError("并发章节数必须为 1 到 16 的整数")
    return jobs


def init_chaoxing(common_config, tiku_config):
    """初始化超星实例"""
    username = common_config.get("username", "")
    password = common_config.get("password", "")
    use_cookies = common_config.get("use_cookies", False)
    validate_jobs(common_config.get("jobs", 4))

    # 如果没有提供用户名密码，从命令行获取
    if (not username or not password) and not use_cookies:
        if not common_config.get("interactive", True):
            raise InputFormatError("用户名或密码不能为空")
        username = input("请输入你的手机号, 按回车确认\n手机号:")
        password = input("请输入你的密码, 按回车确认\n密码:")

    account = Account(username, password)

    # 设置题库
    tiku = Tiku()
    tiku.config_set(tiku_config)  # 载入配置
    tiku = tiku.get_tiku_from_config()  # 载入题库
    try:
        tiku.init_tiku()
    except BaseException:
        close_tiku = getattr(tiku, "close", None)
        if callable(close_tiku):
            close_tiku()
        raise

    # 获取查询延迟设置
    query_delay = tiku_config.get("delay", 0)

    # 实例化超星API
    extra_kwargs = {}
    if callable(common_config.get("quiz_review_handler")):
        extra_kwargs["quiz_review_handler"] = common_config["quiz_review_handler"]
    chaoxing = Chaoxing(account=account, tiku=tiku, query_delay=query_delay, **extra_kwargs)

    return chaoxing


def process_job(
    chaoxing: Chaoxing,
    course: dict,
    job: dict,
    job_info: dict,
    speed: float,
    progress_callback=None,
    cancel_check=None,
    *,
    point: dict | None = None,
    face_verify_handler=None,
    parallel_media: bool | None = None,
) -> StudyResult:
    """处理单个任务点；默认通过 MEDIA_LOCK 串行执行视频/音频/直播，避免进度回退。"""
    if _is_cancelled(cancel_check):
        return StudyResult.SKIPPED
    effective_parallel_media = gc.PARALLEL_MEDIA if parallel_media is None else bool(parallel_media)
    if is_media_job(job) and not effective_parallel_media:
        if not _acquire_media_lock(cancel_check):
            return StudyResult.SKIPPED
        try:
            return _process_job_inner(
                chaoxing,
                course,
                job,
                job_info,
                speed,
                progress_callback=progress_callback,
                cancel_check=cancel_check,
                point=point,
                face_verify_handler=face_verify_handler,
            )
        finally:
            MEDIA_LOCK.release()
    return _process_job_inner(
        chaoxing,
        course,
        job,
        job_info,
        speed,
        progress_callback=progress_callback,
        cancel_check=cancel_check,
        point=point,
        face_verify_handler=face_verify_handler,
    )


def _process_job_inner(
    chaoxing: Chaoxing,
    course: dict,
    job: dict,
    job_info: dict,
    speed: float,
    progress_callback=None,
    cancel_check=None,
    *,
    point: dict | None = None,
    face_verify_handler=None,
) -> StudyResult:
    """执行单个任务点内部逻辑。"""
    if _is_cancelled(cancel_check):
        return StudyResult.SKIPPED
    # 视频任务
    if job["type"] == "video":
        logger.trace(f"识别到视频任务, 任务章节: {course['title']} 任务ID: {job['jobid']}")
        # 超星的接口没有返回当前任务是否为Audio音频任务
        video_result = chaoxing.study_video(
            course, job, job_info, _speed=speed, _type="Video", progress_callback=progress_callback,
            cancel_check=cancel_check,
        )
        # An in-flight failed request can return after the stop was accepted.
        if _is_cancelled(cancel_check):
            return StudyResult.SKIPPED
        if video_result == StudyResult.FORBIDDEN:
            if callable(face_verify_handler):
                target_point = point or {
                    "id": job_info.get("knowledgeid", ""),
                    "title": job_info.get("chapter_title", ""),
                }
                challenge = None
                try:
                    challenge = chaoxing.get_face_qr(
                        course, target_point, job, cancel_check=cancel_check
                    )
                except Exception as exc:
                    logger.warning("获取人脸验证二维码失败: {}", redact(exc))
                if _is_cancelled(cancel_check):
                    return StudyResult.SKIPPED
                if challenge is not None:
                    chapter_title, qr_payload, session = challenge
                    qr_raw = qr_payload.get("qr_base64", "")
                    qr_data_uri = (
                        qr_raw
                        if isinstance(qr_raw, str) and qr_raw.startswith("data:")
                        else f"data:image/png;base64,{qr_raw}"
                    )
                    verify_payload = {
                        "course_id": str(course.get("courseId", "")),
                        "course_name": course.get("title", ""),
                        "chapter_id": str(target_point.get("id", "")),
                        "chapter_name": chapter_title or target_point.get("title", ""),
                        "job_id": str(job.get("jobid", "")),
                        "job_name": job.get("name", ""),
                        "qr_base64": qr_raw,
                        "qr_data_uri": qr_data_uri,
                        "status_tokens": qr_payload.get("status_tokens") or {},
                        "session": session,
                    }
                    try:
                        outcome = face_verify_handler(verify_payload)
                    except Exception as exc:
                        logger.warning("人脸验证流程异常: {}", redact(exc))
                        outcome = {"status": "failed"}
                    if _is_cancelled(cancel_check):
                        return StudyResult.SKIPPED
                    status = (
                        "verified"
                        if outcome is True
                        else (outcome.get("status") if isinstance(outcome, dict) else "failed")
                    )
                    if status == "verified":
                        logger.info("人脸验证已通过，正在重试视频任务: {}", job.get("name") or job.get("jobid"))
                        video_result = chaoxing.study_video(
                            course, job, job_info, _speed=speed, _type="Video",
                            progress_callback=progress_callback,
                            cancel_check=cancel_check,
                        )
                        if _is_cancelled(cancel_check):
                            return StudyResult.SKIPPED
                        return video_result
                    if status in {"skipped", "cancelled"}:
                        logger.warning("人脸验证已跳过/取消，跳过视频任务: {}", job.get("name") or job.get("jobid"))
                        return StudyResult.SKIPPED
            return video_result
        if video_result.is_failure():
            logger.warning("当前任务非视频任务, 正在尝试音频任务解码")
            video_result = chaoxing.study_video(
                course, job, job_info, _speed=speed, _type="Audio", progress_callback=progress_callback,
                cancel_check=cancel_check,
            )
        if video_result.is_failure():
            logger.warning(
                f"出现异常任务 -> 任务章节: {course['title']} 任务ID: {job['jobid']}, 已跳过"
            )
        return video_result
    # 文档任务
    elif job["type"] == "document":
        logger.trace(f"识别到文档任务, 任务章节: {course['title']} 任务ID: {job['jobid']}")
        return chaoxing.study_document(course, job, cancel_check=cancel_check)
    # 测验任务
    elif job["type"] == "workid":
        logger.trace(f"识别到章节检测任务, 任务章节: {course['title']}")
        return chaoxing.study_work(course, job, job_info, cancel_check=cancel_check)
    # 阅读任务
    elif job["type"] == "read":
        logger.trace(f"识别到阅读任务, 任务章节: {course['title']}")
        return chaoxing.study_read(course, job, job_info, cancel_check=cancel_check)
    # 直播任务
    elif job["type"] == "live":
        logger.trace(f"识别到直播任务, 任务章节: {course['title']} 任务ID: {job['jobid']}")
        try:
            limiter = getattr(chaoxing, "rate_limiter", None)
            if limiter is not None and callable(getattr(limiter, "limit_rate", None)):
                limiter.limit_rate(random_time=True, random_min=0, random_max=0.2)
            if _is_cancelled(cancel_check):
                return StudyResult.SKIPPED

            # 准备直播所需参数（knowledgeid 在 job_info 缺失时回退到当前章节 point.id）
            defaults = {
                "userid": chaoxing.get_uid(),
                "clazzId": course.get("clazzId"),
                "knowledgeid": job_info.get("knowledgeid") or (point.get("id") if isinstance(point, dict) else ""),
                "cpi": job_info.get("cpi") or course.get("cpi", ""),
                "ktoken": job_info.get("ktoken", ""),
            }

            live = Live(
                attachment=job,
                defaults=defaults,
                course_id=course.get("courseId"),
                session=chaoxing.session_manager.get_session(),
            )

            live_progress_cb = (
                (lambda current_time, total_duration: progress_callback(course, job, float(current_time), float(total_duration)))
                if callable(progress_callback)
                else None
            )

            # 直播刷取是同步循环, 直接在当前线程等待完成
            completed = LiveProcessor.run_live(
                live,
                speed,
                cancel_check=cancel_check,
                progress_callback=live_progress_cb,
            )
            if _is_cancelled(cancel_check):
                return StudyResult.SKIPPED
            return StudyResult.SUCCESS if completed else StudyResult.ERROR
        except Exception as e:
            logger.error(f"处理直播任务时出错: {redact(e)}")
            return StudyResult.ERROR

    logger.error(f"未知任务类型: {job['type']}")
    return StudyResult.ERROR


@dataclass(order=True)
class ChapterTask:
    index: int
    point: dict[str, Any] = field(compare=False)
    result: ChapterResult = field(default=ChapterResult.PENDING, compare=False)
    tries: int = field(default=0, compare=False)


@dataclass(frozen=True)
class CourseResult:
    tasks: tuple[ChapterTask, ...]
    verification: dict | None = None

    @property
    def completed(self):
        return [task for task in self.tasks if task.result == ChapterResult.SUCCESS]

    @property
    def skipped(self):
        return [task for task in self.tasks if task.result == ChapterResult.SKIPPED]

    @property
    def failed(self):
        return [
            task for task in self.tasks
            if task.result not in {ChapterResult.SUCCESS, ChapterResult.EMPTY, ChapterResult.SKIPPED}
        ]

    @property
    def success(self):
        return not self.failed and not self.skipped


def _known_job_count(point):
    try:
        return max(0, int(point.get("jobCount", 1)))
    except (TypeError, ValueError):
        return 1


def _chapter_counts(point, result):
    if "_task_stats" not in point:
        count = _known_job_count(point)
        point["_task_stats"] = {
            "total": count,
            "completed": count if result == ChapterResult.SUCCESS else 0,
            "failed": count if result == ChapterResult.ERROR else 0,
            "skipped": count if result == ChapterResult.SKIPPED else 0,
        }


def _job_key(job):
    identifier = job.get("jobid") or job.get("objectid") or job.get("id")
    if identifier is None or str(identifier) == "":
        return None
    return str(job.get("type", "")), str(identifier)


def _record_job_counts(point):
    outcomes = list(point["_job_results"].values())
    point["_task_stats"] = {
        "total": len(outcomes),
        "completed": sum(result == StudyResult.SUCCESS for result in outcomes),
        "failed": sum(result.is_failure() for result in outcomes),
        "skipped": sum(result == StudyResult.SKIPPED for result in outcomes),
    }


def _skip_unfinished_jobs(point):
    if point.get("_job_results"):
        point["_job_results"] = {
            key: StudyResult.SKIPPED if result.is_failure() else result
            for key, result in point["_job_results"].items()
        }
        _record_job_counts(point)


def _cancel_chapter(point):
    """Keep proven completions and mark the remaining work as skipped."""
    point.pop("_error", None)
    point.pop("_network_error", None)
    if point.get("_job_results"):
        _skip_unfinished_jobs(point)
        return ChapterResult.SKIPPED if point["_task_stats"]["skipped"] else ChapterResult.SUCCESS
    if point.get("has_finished", False):
        _chapter_counts(point, ChapterResult.SUCCESS)
        return ChapterResult.SUCCESS
    point.pop("_task_stats", None)
    _chapter_counts(point, ChapterResult.SKIPPED)
    return ChapterResult.SKIPPED


def _session_context(chaoxing):
    manager = getattr(chaoxing, "session_manager", None)
    return manager.context() if manager is not None else nullcontext()


def _close_thread_session(chaoxing):
    manager = getattr(chaoxing, "session_manager", None)
    if manager is not None:
        manager.close_current_session()


def _close_thread_sessions(chaoxing, thread_ids):
    if not thread_ids:
        return
    manager = getattr(chaoxing, "session_manager", None)
    close_many = getattr(manager, "close_sessions_for_threads", None)
    if callable(close_many):
        close_many(thread_ids)


class JobProcessor:
    DEFAULT_NETWORK_BACKOFF_THRESHOLD = DEFAULT_NETWORK_BACKOFF_THRESHOLD
    DEFAULT_NETWORK_BACKOFF_SCHEDULE = DEFAULT_NETWORK_BACKOFF_SCHEDULE
    DEFAULT_NETWORK_FAILURE_LIMIT = DEFAULT_NETWORK_FAILURE_LIMIT

    def __init__(
        self,
        chaoxing: Chaoxing,
        course: dict[str, Any],
        tasks: list[ChapterTask],
        config: dict[str, Any],
    ):
        self.chaoxing = chaoxing
        self.course = course
        self.speed = config["speed"]
        self.max_tries = 5
        self.tasks = tasks
        for task in tasks:
            task.point.pop("_job_results", None)
            task.point.pop("_task_stats", None)
            task.point.pop("_network_error", None)
            task.point.pop("_attempts", None)
            task.point.pop("_failed_work", None)
            task.point.pop("_manual_review", None)
            task.point.pop("_manual_review_reason", None)
        self.failed_tasks: list[ChapterTask] = []
        self.blocked_tasks: list[ChapterTask] = []
        self.manual_review_tasks: list[ChapterTask] = []
        self.serial_mode = any(bool(task.point.get("need_unlock")) for task in tasks)
        self._pending_serial: list[ChapterTask] = sorted(tasks) if self.serial_mode else []
        self._serial_lock = threading.Lock()
        self._locked_state_lock = threading.Lock()
        self._held_locked: list[ChapterTask] = []
        self._finished_indices: set[int] = set()
        self.task_queue: PriorityQueue[ChapterTask] = PriorityQueue()
        self.retry_queue: PriorityQueue[ChapterTask] = PriorityQueue()
        self.threads: list[threading.Thread] = []
        self.worker_num = validate_jobs(config.get("jobs", 4))
        self.config = config
        self.retry_interval = float(config.get("retry_interval", 1.0))
        if not math.isfinite(self.retry_interval) or not 0 <= self.retry_interval <= 300:
            raise InputFormatError("重试间隔必须为 0 到 300 秒")
        self.network_backoff_threshold = self._validate_positive_int(
            config.get("network_backoff_threshold", self.DEFAULT_NETWORK_BACKOFF_THRESHOLD),
            "网络退避阈值",
        )
        self.network_backoff_schedule = self._validate_backoff_schedule(
            config.get("network_backoff_schedule", self.DEFAULT_NETWORK_BACKOFF_SCHEDULE)
        )
        self.network_failure_limit = self._validate_positive_int(
            config.get("network_failure_limit", self.DEFAULT_NETWORK_FAILURE_LIMIT),
            "网络熔断上限",
        )
        self._network_lock = threading.Lock()
        self._consecutive_network_failures = 0
        self._network_backoff_stage = 0
        self._network_backoff_until = 0.0
        self._network_next_backoff_at: int | None = None
        self._network_circuit_open = False
        self._network_circuit_error: str | None = None
        self._stop = threading.Event()
        # Distinct from _stop, which also fires during a normal shutdown:
        # only a user-requested stop turns pending chapters into skips.
        self._cancelled = threading.Event()
        self._cancel_check = config.get("cancel_check")
        self._watcher_done = threading.Event()
        self._sentinel = ChapterTask(sys.maxsize, {})
        self._workers = []
        self._retry_worker = None
        # Created in run(): one course-wide pool whose threads keep their
        # thread-local HTTP sessions alive across every chapter and job.
        self._job_executor = None
        self._started = False

    @staticmethod
    def _validate_positive_int(value, label: str) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise InputFormatError(f"{label}必须为正整数")
        return value

    @staticmethod
    def _validate_backoff_schedule(value) -> tuple[float, ...]:
        if isinstance(value, (str, bytes)) or not isinstance(value, (tuple, list)):
            raise InputFormatError("网络退避周期必须为非负数字序列")
        schedule = []
        for item in value:
            if isinstance(item, bool) or not isinstance(item, (int, float)):
                raise InputFormatError("网络退避周期必须为非负数字序列")
            seconds = float(item)
            if not math.isfinite(seconds) or seconds < 0:
                raise InputFormatError("网络退避周期必须为非负数字序列")
            schedule.append(seconds)
        return tuple(schedule)

    @property
    def network_circuit_open(self) -> bool:
        with self._network_lock:
            return self._network_circuit_open

    @property
    def network_circuit_error(self) -> str | None:
        with self._network_lock:
            return self._network_circuit_error

    @property
    def consecutive_network_failures(self) -> int:
        with self._network_lock:
            return self._consecutive_network_failures

    def _apply_circuit_open_error(self, point: dict[str, Any]) -> None:
        error = self.network_circuit_error
        if not error:
            return
        existing = point.get("_error")
        if not existing:
            point["_error"] = error
        elif NETWORK_CIRCUIT_OPEN_MESSAGE not in str(existing):
            point["_error"] = f"{error}: {existing}"

    def _record_network_success(self) -> None:
        previous_failures = 0
        with self._network_lock:
            if self._network_circuit_open:
                return
            previous_failures = self._consecutive_network_failures
            self._consecutive_network_failures = 0
            self._network_backoff_stage = 0
            self._network_backoff_until = 0.0
            self._network_next_backoff_at = None
        if previous_failures:
            logger.info(
                "课程 {} 网络通信已恢复，重置连续网络失败计数（此前连续失败 {} 次）",
                self.course.get("title", ""),
                previous_failures,
            )
            manager = getattr(self.chaoxing, "session_manager", None)
            reset_fn = getattr(manager, "reset_connections", None)
            if callable(reset_fn):
                try:
                    reset_fn()
                except Exception as exc:
                    logger.debug("网络恢复后重置连接池失败: {}", redact(exc))

    def _record_network_failure(self, exc: BaseException | None = None) -> bool:
        now = time.monotonic()
        trip_circuit = False
        enter_backoff: tuple[int, float, int, int] | None = None
        count = 0
        with self._network_lock:
            if self._network_circuit_open:
                return True
            self._consecutive_network_failures += 1
            count = self._consecutive_network_failures
            limit = max(1, int(self.network_failure_limit))
            threshold = max(1, int(self.network_backoff_threshold))
            if count >= limit:
                self._network_circuit_open = True
                self._network_backoff_until = 0.0
                self._network_circuit_error = (
                    f"{NETWORK_CIRCUIT_OPEN_MESSAGE}（连续网络异常 {count} 次）"
                )
                trip_circuit = True
            else:
                next_trigger = (
                    self._network_next_backoff_at
                    if self._network_next_backoff_at is not None
                    else threshold
                )
                if count >= next_trigger and now >= self._network_backoff_until:
                    schedule = self.network_backoff_schedule
                    if schedule:
                        stage_idx = min(self._network_backoff_stage, len(schedule) - 1)
                        delay = schedule[stage_idx]
                        self._network_backoff_stage += 1
                        self._network_backoff_until = now + delay
                        self._network_next_backoff_at = count + threshold
                        enter_backoff = (count, delay, self._network_backoff_stage, limit)
                    else:
                        self._network_next_backoff_at = count + threshold

        if trip_circuit:
            logger.error(
                "课程 {} {}（连续网络异常 {} 次，最后异常: {}）",
                self.course.get("title", ""),
                NETWORK_CIRCUIT_OPEN_MESSAGE,
                count,
                redact(exc) if exc is not None else "网络异常",
            )
            self._stop.set()
            return True

        if enter_backoff is not None:
            fail_count, delay, stage, fail_limit = enter_backoff
            logger.warning(
                "课程 {} 连续发生 {} 次网络异常，进入第 {} 轮全局退避等待 {:.2f}s（熔断上限 {} 次）",
                self.course.get("title", ""),
                fail_count,
                stage,
                delay,
                fail_limit,
            )
        return False

    def _wait_for_network_backoff(self) -> bool:
        """Wait for any active global network backoff without blocking cancellation."""
        while True:
            if self.cancelled() or self._stop.is_set():
                return False
            with self._network_lock:
                if self._network_circuit_open:
                    return False
                remaining = self._network_backoff_until - time.monotonic()
            if remaining <= 0:
                return True
            wait_slice = min(remaining, 0.2)
            if self._stop.wait(wait_slice):
                return False

    def run(self):
        if self._started:
            raise RuntimeError("A course processor can only run once")
        self._started = True
        if not self.tasks:
            return CourseResult(())
        if self.serial_mode:
            logger.info(
                "课程 {} 包含待解锁章节，自动切换为顺序章节调度模式",
                self.course.get("title", ""),
            )
            self._schedule_next_serial(refresh=False)
        else:
            for task in self.tasks:
                self.task_queue.put(task)
        watcher = None
        worker_count = 1 if self.serial_mode else min(self.worker_num, len(self.tasks))
        job_pool_workers = min(max(5, worker_count), 16)
        pool_thread_ids: set[int] = set()
        pool_ids_lock = threading.Lock()

        def _register_pool_thread():
            with pool_ids_lock:
                pool_thread_ids.add(threading.get_ident())

        self._job_executor = ThreadPoolExecutor(
            max_workers=job_pool_workers,
            thread_name_prefix="chaoxing-job",
            initializer=_register_pool_thread,
        )
        try:
            watcher = self._start_cancel_watcher()
            self._retry_worker = self._start_thread(self.retry_thread, "chaoxing-retry")
            for i in range(worker_count):
                self._workers.append(self._start_thread(self.worker_thread, f"chaoxing-worker-{i + 1}"))
            self.task_queue.join()
            self.retry_queue.join()
            return CourseResult(tuple(self.tasks))
        finally:
            self._stop.set()
            self._watcher_done.set()
            if watcher is not None:
                watcher.join()
            for _ in self._workers:
                self.task_queue.put(self._sentinel)
            if self._retry_worker is not None:
                self.retry_queue.put(self._sentinel)
            for thread in self.threads:
                thread.join()
            if self._job_executor is not None:
                self._job_executor.shutdown(wait=True)
                with pool_ids_lock:
                    exited_ids = tuple(pool_thread_ids)
                _close_thread_sessions(self.chaoxing, exited_ids)

    def _start_cancel_watcher(self):
        """Poll an external stop request so workers react within a second.

        The watcher is joined by run(), so no thread survives a normal course.
        """
        if not callable(self._cancel_check):
            return None

        def watch():
            while not self._watcher_done.wait(0.5):
                try:
                    requested = self._cancel_check()
                except Exception as exc:
                    logger.debug("读取停止信号失败: {}", exc)
                    continue
                if requested:
                    logger.warning("收到停止请求，正在结束当前课程的剩余章节")
                    self._cancelled.set()
                    # Wakes the retry thread's timed wait immediately.
                    self._stop.set()
                    return

        thread = threading.Thread(target=copy_context().run, args=(watch,), name="chaoxing-cancel", daemon=True)
        thread.start()
        return thread

    def cancelled(self):
        """Report a user-requested stop, including one seen before the watcher."""
        if self._cancelled.is_set():
            return True
        if _is_cancelled(self._cancel_check):
            self._cancelled.set()
            self._stop.set()
            return True
        return False

    def _start_thread(self, target, name):
        context = copy_context()
        thread = threading.Thread(target=context.run, args=(target,), name=name)
        thread.start()
        self.threads.append(thread)
        return thread

    def _refresh_serial_points(self, pending: list[ChapterTask]) -> None:
        if not pending or not any(bool(task.point.get("need_unlock")) for task in pending):
            return
        max_attempts = 3
        point_list = None
        for attempt in range(1, max_attempts + 1):
            if self.cancelled() or self._stop.is_set():
                return
            if not self._wait_for_network_backoff():
                return
            try:
                with _session_context(self.chaoxing):
                    point_list = self.chaoxing.get_course_point(
                        self.course["courseId"],
                        self.course["clazzId"],
                        self.course["cpi"],
                    )
            except Exception as exc:
                if _is_network_exception(exc):
                    self._record_network_failure(exc)
                logger.warning(
                    "刷新章节锁定状态失败 (第 {}/{} 次): {} - {}",
                    attempt,
                    max_attempts,
                    self.course.get("title", ""),
                    redact(exc),
                )
                if self.cancelled() or self._stop.is_set() or self.network_circuit_open:
                    return
                if attempt >= max_attempts:
                    return
                delay = 0.0 if self.retry_interval == 0 else min(float(attempt), 3.0)
                if delay > 0 and self._stop.wait(delay):
                    return
                continue
            self._record_network_success()
            break

        points = point_list.get("points") if isinstance(point_list, dict) else None
        if not isinstance(points, list):
            logger.warning("刷新章节锁定状态返回格式异常: {}", self.course.get("title", ""))
            return

        points_by_id = {
            str(item.get("id")): item
            for item in points
            if isinstance(item, dict) and item.get("id") is not None
        }
        for task in pending:
            point_id = task.point.get("id")
            if point_id is None:
                continue
            latest = points_by_id.get(str(point_id))
            if latest is None:
                continue
            for key, value in latest.items():
                if not str(key).startswith("_"):
                    task.point[key] = value
            task.point["need_unlock"] = bool(latest.get("need_unlock", False))

    def _schedule_next_serial(self, *, refresh: bool = False) -> None:
        with self._serial_lock:
            if not self._pending_serial:
                return
            if self.cancelled() or self._stop.is_set():
                remaining = list(self._pending_serial)
                self._pending_serial.clear()
                is_cancelled = self.cancelled()
            else:
                remaining = None
                is_cancelled = False

        if remaining is not None:
            for task in remaining:
                if is_cancelled:
                    task.result = _cancel_chapter(task.point)
                else:
                    if self.network_circuit_open:
                        self._apply_circuit_open_error(task.point)
                    task.result = ChapterResult.ERROR
                self._finish_task(task, schedule_next=False)
            return

        if refresh:
            with self._serial_lock:
                snapshot = list(self._pending_serial)
            self._refresh_serial_points(snapshot)

        blocked_to_finish: list[ChapterTask] = []
        cancelled_to_finish: list[ChapterTask] = []
        stopped_to_finish: list[ChapterTask] = []
        with self._serial_lock:
            if not self._pending_serial:
                return
            if self.cancelled():
                cancelled_to_finish = list(self._pending_serial)
                self._pending_serial.clear()
            elif self._stop.is_set():
                stopped_to_finish = list(self._pending_serial)
                self._pending_serial.clear()
            else:
                for index, task in enumerate(self._pending_serial):
                    if not task.point.get("need_unlock"):
                        self.task_queue.put(self._pending_serial.pop(index))
                        return
                blocked_to_finish = list(self._pending_serial)
                self._pending_serial.clear()

        if cancelled_to_finish:
            for task in cancelled_to_finish:
                task.result = _cancel_chapter(task.point)
                self._finish_task(task, schedule_next=False)
            return

        if stopped_to_finish:
            for task in stopped_to_finish:
                if self.network_circuit_open:
                    self._apply_circuit_open_error(task.point)
                task.result = ChapterResult.ERROR
                self._finish_task(task, schedule_next=False)
            return

        if blocked_to_finish:
            notopen_action = self.config.get("notopen_action")
            course_title = self.course.get("title", "")
            if notopen_action == "continue":
                logger.warning(
                    "课程 {} 仍有 {} 个章节处于锁定状态，按 notopen_action=continue 跳过",
                    course_title,
                    len(blocked_to_finish),
                )
                for task in blocked_to_finish:
                    task.result = ChapterResult.SKIPPED
                    _skip_unfinished_jobs(task.point)
                    self.blocked_tasks.append(task)
                    self._finish_task(task, schedule_next=False)
            else:
                logger.error(
                    "课程 {} 仍有 {} 个章节处于锁定状态（前置章节未完成或解锁条件未满足），停止继续等待",
                    course_title,
                    len(blocked_to_finish),
                )
                for task in blocked_to_finish:
                    task.point["_error"] = "前置章节未完成或解锁条件未满足，章节仍处于锁定状态"
                    task.result = ChapterResult.ERROR
                    self.blocked_tasks.append(task)
                    self._finish_task(task, schedule_next=False)

    @staticmethod
    def failure_key(failure: str) -> str:
        """Normalize equivalent Chaoxing chapter-test refusal signatures into one trouble key."""
        parts = str(failure).split("|", 2)
        if len(parts) == 3 and parts[0] == "workid":
            _, job_id, why = parts
            if ":" in why:
                stage, detail = why.split(":", 1)
                if stage == "fetch" and (
                    detail.startswith("HTTP ")
                    or detail == CAPTCHA_PAGE_REASON
                    or "验证码" in detail
                ):
                    return f"workid|{job_id}|fetch:RuntimeError"
                if stage == "submit" and (
                    detail == CAPTCHA_PAGE_REASON
                    or "验证码" in detail
                    or detail == "not-json"
                ):
                    return f"workid|{job_id}|submit:not-json"
        return str(failure)

    @classmethod
    def test_failures(cls, point: dict[str, Any], *, threshold: int = 5) -> list[list[str]] | None:
        """Return the last `threshold` attempts when ONLY chapter tests failed with known reasons."""
        attempts = point.get("_attempts")
        if not isinstance(attempts, list) or threshold < 1 or len(attempts) < threshold:
            return None
        recent = attempts[-threshold:]
        parsed: list[list[str]] = []
        for attempt in recent:
            if not isinstance(attempt, list) or not attempt:
                return None
            items = [str(part) for part in attempt]
            for item in items:
                parts = item.split("|", 2)
                if len(parts) != 3 or parts[0] != "workid" or not parts[2]:
                    return None
            parsed.append(items)
        return parsed

    @classmethod
    def same_work_failure(cls, point: dict[str, Any], *, threshold: int = 5) -> bool:
        """Return True when the last `threshold` attempts failed identically on chapter tests."""
        recent = cls.test_failures(point, threshold=threshold)
        if not recent:
            return False
        first_keys = [cls.failure_key(item) for item in recent[0]]
        return all([cls.failure_key(item) for item in attempt] == first_keys for attempt in recent[1:])

    def _isolate_work_failure(self, task: ChapterTask) -> None:
        """Isolate an unrecoverable chapter test for manual review so other chapters proceed."""
        failed_work = task.point.get("_failed_work")
        job = failed_work if isinstance(failed_work, dict) else {}
        err = str(job.get("_work_err") or "")
        if ":" in err:
            reason, detail = err.split(":", 1)
            detail = detail or reason
        else:
            detail = err or str(task.point.get("_error") or "章节检测连续拒绝")
        name = (
            str(job.get("name") or "").strip()
            or str(job.get("jobid") or "").strip()
            or str(task.point.get("title") or "").strip()
        )
        logger.warning(
            "章节检测「{}」连续 {} 次因同样原因失败（{}），已标记为需手动处理；其他章节继续",
            name,
            self.max_tries,
            redact(detail),
        )
        task.point["_manual_review"] = True
        task.point["_manual_review_reason"] = redact(detail)
        task.point["_error"] = f"章节检测需手动处理（{redact(detail)}）"
        _skip_unfinished_jobs(task.point)
        task.result = ChapterResult.SKIPPED
        self.manual_review_tasks.append(task)
        self._finish_task(task)

    def _try_hold_not_open(self, task: ChapterTask) -> bool:
        """Hold a NOT_OPEN chapter in concurrent mode while earlier chapters are still running."""
        if self.serial_mode or self.cancelled() or self._stop.is_set():
            return False
        with self._locked_state_lock:
            held_indices = {item.index for item in self._held_locked}
            has_earlier_active = any(
                other.index < task.index
                and other.index not in self._finished_indices
                and other.index not in held_indices
                for other in self.tasks
            )
            if not has_earlier_active:
                return False
            self._held_locked.append(task)
            self._held_locked.sort(key=lambda item: item.index)
        logger.debug(
            "章节未开放，暂缓等待前置章节完成后重试: {} - {}",
            self.course.get("title", ""),
            task.point.get("title", ""),
        )
        return True

    def _cascade_drop_serial_locked(self, blocking_task: ChapterTask) -> None:
        """Cascade-skip/fail dependent locked chapters in serial mode when a prerequisite is unopenable."""
        with self._serial_lock:
            if not self._pending_serial:
                return
            dropped = [
                item for item in self._pending_serial
                if item.index > blocking_task.index and item.point.get("need_unlock")
            ]
            if not dropped:
                return
            dropped_ids = {id(item) for item in dropped}
            self._pending_serial = [item for item in self._pending_serial if id(item) not in dropped_ids]
        self._finalize_cascade_dropped(blocking_task, dropped)

    def _finalize_cascade_dropped(self, blocking_task: ChapterTask, dropped: list[ChapterTask]) -> None:
        if not dropped:
            return
        notopen_action = self.config.get("notopen_action")
        course_title = self.course.get("title", "")
        blocker_title = blocking_task.point.get("title", "")
        if notopen_action == "continue":
            logger.warning(
                "课程 {}：前置章节「{}」未开放，级联跳过后续 {} 个依赖锁定章节",
                course_title,
                blocker_title,
                len(dropped),
            )
            for item in dropped:
                item.result = ChapterResult.SKIPPED
                _skip_unfinished_jobs(item.point)
                self.blocked_tasks.append(item)
                self._finish_task(item, schedule_next=False)
        else:
            logger.error(
                "课程 {}：前置章节「{}」未开放，后续 {} 个依赖锁定章节无法解锁",
                course_title,
                blocker_title,
                len(dropped),
            )
            for item in dropped:
                item.point["_error"] = f"前置章节「{blocker_title}」未开放，后续锁定章节无法解锁"
                item.result = ChapterResult.ERROR
                self.blocked_tasks.append(item)
                self._finish_task(item, schedule_next=False)

    def _release_or_drop_held_locked(self, finished_task: ChapterTask, *, blocked: bool = False) -> None:
        """Release held NOT_OPEN chapters once earlier chapters finish, or cascade-drop on block."""
        drain_cancel: list[ChapterTask] = []
        drain_stop: list[ChapterTask] = []
        cascade_drop: list[ChapterTask] = []
        to_release: list[ChapterTask] = []

        with self._locked_state_lock:
            self._finished_indices.add(finished_task.index)
            if not self._held_locked:
                return
            if self.cancelled():
                drain_cancel = list(self._held_locked)
                self._held_locked.clear()
            elif self._stop.is_set():
                drain_stop = list(self._held_locked)
                self._held_locked.clear()
            else:
                if blocked:
                    remaining_held = []
                    for item in self._held_locked:
                        if item.index > finished_task.index:
                            cascade_drop.append(item)
                            self._finished_indices.add(item.index)
                        else:
                            remaining_held.append(item)
                    self._held_locked = remaining_held

                if self._held_locked:
                    held_indices = {item.index for item in self._held_locked}
                    still_held = []
                    for item in self._held_locked:
                        has_earlier_active = any(
                            other.index < item.index
                            and other.index not in self._finished_indices
                            and other.index not in held_indices
                            for other in self.tasks
                        )
                        if not has_earlier_active:
                            to_release.append(item)
                        else:
                            still_held.append(item)
                    self._held_locked = still_held
                    # Guarantee forward progress if every remaining unfinished task is held.
                    if not to_release and self._held_locked:
                        remaining_active = any(
                            other.index not in self._finished_indices
                            and other.index not in {item.index for item in self._held_locked}
                            for other in self.tasks
                        )
                        if not remaining_active:
                            to_release.append(self._held_locked.pop(0))

        for item in drain_cancel:
            item.result = _cancel_chapter(item.point)
            self._finish_task(item, schedule_next=False)
            self.task_queue.task_done()

        for item in drain_stop:
            if self.network_circuit_open:
                self._apply_circuit_open_error(item.point)
            item.result = ChapterResult.ERROR
            self._finish_task(item, schedule_next=False)
            self.task_queue.task_done()

        if cascade_drop:
            self._finalize_cascade_dropped(finished_task, cascade_drop)
            for _ in cascade_drop:
                self.task_queue.task_done()

        for item in to_release:
            # Queue before acknowledging the deferred hold so task_queue.join() never returns early.
            self.task_queue.put(item)
            self.task_queue.task_done()

    def _finish_task(self, task, *, schedule_next: bool = True, blocked: bool = False):
        task.point.pop("_network_error", None)
        _chapter_counts(task.point, task.result)
        if task.result == ChapterResult.ERROR:
            self.failed_tasks.append(task)
        callback = self.config.get("chapter_result_callback")
        if callable(callback):
            try:
                callback(self.course, task.point, task.result)
            except Exception as exc:
                logger.error("更新章节结果失败: {}", exc)
        if schedule_next:
            if self.serial_mode:
                if blocked:
                    self._cascade_drop_serial_locked(task)
                self._schedule_next_serial(refresh=True)
            else:
                self._release_or_drop_held_locked(task, blocked=blocked)

    def worker_thread(self):
        try:
            while True:
                task = self.task_queue.get()
                deferred_ack = False
                try:
                    if task is self._sentinel:
                        return
                    chapter_network_exc: BaseException | None = None
                    executed_chapter = False
                    try:
                        if self.cancelled():
                            # A user-requested stop is not a failure.
                            task.result = _cancel_chapter(task.point)
                        elif self._stop.is_set():
                            if self.network_circuit_open:
                                self._apply_circuit_open_error(task.point)
                            task.result = ChapterResult.ERROR
                        elif not self._wait_for_network_backoff():
                            if self.cancelled():
                                task.result = _cancel_chapter(task.point)
                            else:
                                if self.network_circuit_open:
                                    self._apply_circuit_open_error(task.point)
                                task.result = ChapterResult.ERROR
                        else:
                            executed_chapter = True
                            with _session_context(self.chaoxing):
                                task.result = process_chapter(
                                    self.chaoxing, self.course, task.point,
                                    self.speed, self.config,
                                    job_executor=self._job_executor,
                                )
                            chapter_network_exc = task.point.pop("_network_error", None)
                    except BaseException as exc:
                        task.point.pop("_network_error", None)
                        if _is_network_exception(exc):
                            chapter_network_exc = exc
                        logger.error("章节处理异常: {} -> {}", task.point.get("title"), redact(exc))
                        task.point["_error"] = redact(exc)
                        task.point.setdefault("_attempts", []).append([f"exception|{type(exc).__name__}"])
                        task.result = ChapterResult.ERROR

                    if self.cancelled():
                        task.result = _cancel_chapter(task.point)
                    else:
                        if chapter_network_exc is not None:
                            self._record_network_failure(chapter_network_exc)
                        elif executed_chapter and task.result in {
                            ChapterResult.SUCCESS,
                            ChapterResult.EMPTY,
                            ChapterResult.SKIPPED,
                            ChapterResult.NOT_OPEN,
                        }:
                            self._record_network_success()

                    blocked_not_open = False
                    if (
                        task.result == ChapterResult.NOT_OPEN
                        and not self.cancelled()
                        and not self._stop.is_set()
                        and self._try_hold_not_open(task)
                    ):
                        deferred_ack = True
                        continue

                    if task.result == ChapterResult.NOT_OPEN and self.config.get("notopen_action") == "continue":
                        task.result = ChapterResult.SKIPPED
                        _skip_unfinished_jobs(task.point)
                        blocked_not_open = True
                    if task.result in {ChapterResult.ERROR, ChapterResult.NOT_OPEN}:
                        if executed_chapter:
                            task.tries += 1
                            if task.tries < self.max_tries and not self.cancelled() and not self._stop.is_set():
                                self.retry_queue.put(task)
                                deferred_ack = True
                                continue
                        if self.cancelled():
                            # Interrupted midway by the user, not exhausted retries.
                            task.result = _cancel_chapter(task.point)
                            self._finish_task(task)
                            continue
                        if (
                            task.result == ChapterResult.ERROR
                            and not self._stop.is_set()
                            and not self.network_circuit_open
                            and self.same_work_failure(task.point, threshold=self.max_tries)
                        ):
                            self._isolate_work_failure(task)
                            continue
                        if task.result == ChapterResult.NOT_OPEN:
                            task.point["_error"] = "章节未开放，已达到最大重试次数"
                            blocked_not_open = True
                        elif self.network_circuit_open:
                            self._apply_circuit_open_error(task.point)
                        task.result = ChapterResult.ERROR
                        if executed_chapter and not self.network_circuit_open:
                            logger.error("章节重试耗尽: {}", task.point.get("title"))
                    elif task.result not in {ChapterResult.SUCCESS, ChapterResult.EMPTY, ChapterResult.SKIPPED}:
                        task.result = ChapterResult.ERROR
                    self._finish_task(task, blocked=blocked_not_open)
                finally:
                    if not deferred_ack:
                        self.task_queue.task_done()
        finally:
            _close_thread_session(self.chaoxing)

    def retry_thread(self):
        while True:
            task = self.retry_queue.get()
            try:
                if task is self._sentinel:
                    return
                try:
                    try:
                        interrupted = self._stop.wait(self.retry_interval)
                        if self.cancelled():
                            task.result = _cancel_chapter(task.point)
                            self._finish_task(task)
                        elif interrupted:
                            if self.network_circuit_open:
                                self._apply_circuit_open_error(task.point)
                            task.result = ChapterResult.ERROR
                            self._finish_task(task)
                        else:
                            # Transfer before acknowledging the previous attempt:
                            # join() must not return while a retry is outstanding.
                            self.task_queue.put(task)
                    except Exception:
                        # A dead retry thread would strand queued retries and
                        # hang task_queue/retry_queue joins forever; keep the
                        # thread serving and record the chapter as failed.
                        logger.exception("重试调度异常: {}", task.point.get("title"))
                        task.result = ChapterResult.ERROR
                        try:
                            self._finish_task(task)
                        except Exception:
                            logger.exception("重试任务收尾失败: {}", task.point.get("title"))
                finally:
                    self.task_queue.task_done()
            finally:
                self.retry_queue.task_done()


def process_chapter(
    chaoxing: Chaoxing,
    course: dict[str, Any],
    point: dict[str, Any],
    speed: float,
    config: dict[str, Any] | None = None,
    job_executor: ThreadPoolExecutor | None = None,
) -> ChapterResult:
    """Process every job and retain counts without treating skipped work as done."""
    config = config or {}
    cancel_check = config.get("cancel_check")

    def stopped():
        return _is_cancelled(cancel_check)

    logger.info("当前章节: {}", point["title"])
    if point.get("_job_results"):
        _record_job_counts(point)
    else:
        point.pop("_task_stats", None)
    point.pop("_error", None)
    point.pop("_network_error", None)

    start_callback = config.get("chapter_start_callback")
    if callable(start_callback):
        try:
            start_callback(course, point)
        except Exception as exc:
            logger.debug("调用章节开始回调失败: {}", exc)

    # Stop before spending a request on a chapter that will not be studied.
    if stopped():
        return _cancel_chapter(point)

    # 注意: 不依赖章节列表的 has_finished 标记直接跳过（它只表示"访问过"，不代表作业已提交）。
    # decode_course_card 会过滤掉 isPassed 的任务，因此 jobs 为空才是"真正完成"的可靠信号。
    chaoxing.rate_limiter.limit_rate(random_time=True, random_min=0, random_max=0.2)
    if stopped():
        return _cancel_chapter(point)
    jobs, job_info = chaoxing.get_job_list(course, point, cancel_check=cancel_check)
    if stopped():
        return _cancel_chapter(point)
    if job_info.get("notOpen", False):
        return ChapterResult.NOT_OPEN

    if point.get("has_finished", False):
        # 章节列表上的 has_finished=True 不代表章节测验已提交（#657），但缺少 `job` 标记
        # 的 `_no_job` 测验卡片往往已批改，逐一打开会触发 403 风暴并产生误提醒，应跳过；
        # 同时忽略已完成章节里残余的非测验可选卡片。
        jobs = [
            item for item in jobs
            if item.get("type") == "workid" and not item.get("_no_job")
        ]
        if not jobs and not job_info.get("passed_jobs") and not point.get("_job_results"):
            logger.info("章节：{} 已完成所有任务点", point["title"])
            _chapter_counts(point, ChapterResult.SUCCESS)
            return ChapterResult.SUCCESS
        if jobs:
            logger.info("章节：{} 显示已完成，但仍有 {} 个测验任务点未完成", point["title"], len(jobs))

    outcomes = point.setdefault("_job_results", {})
    # The upstream parser filters passed attachments. Keep their identities so
    # a shrinking pending list cannot discard earlier successful work.
    for job in job_info.get("passed_jobs", []):
        key = _job_key(job)
        if key is not None:
            outcomes[key] = StudyResult.SUCCESS
    pending = {}
    for job in jobs:
        key = _job_key(job)
        if key is None:
            raise ValueError("任务点缺少稳定标识")
        if outcomes.get(key) not in {StudyResult.SUCCESS, StudyResult.SKIPPED}:
            pending[key] = job
            outcomes.setdefault(key, StudyResult.ERROR)
    _record_job_counts(point)

    video_progress_callback = config.get("video_progress_callback")
    face_verify_handler = config.get("face_verify_handler")
    parallel_media = bool(config.get("parallel_media", gc.PARALLEL_MEDIA))

    def run_job(job):
        # Queued jobs must not start after the user asked to stop.
        if stopped():
            return StudyResult.SKIPPED
        # copy_context() carries the session manager binding; for course-wide
        # pools sessions stay open across jobs and are recycled when the pool
        # finishes; standalone per-chapter pools close on exit.
        try:
            with _session_context(chaoxing):
                effective_job_info = (
                    {**job_info, "chapter_title": point.get("title", "")}
                    if job.get("type") == "workid" and isinstance(job_info, dict) and "chapter_title" not in job_info
                    else job_info
                )
                result = process_job(
                    chaoxing, course, job, effective_job_info, speed,
                    progress_callback=video_progress_callback,
                    cancel_check=cancel_check,
                    point=point,
                    face_verify_handler=face_verify_handler,
                    parallel_media=parallel_media,
                )
                return result if isinstance(result, StudyResult) else StudyResult.ERROR
        finally:
            if job_executor is None:
                _close_thread_session(chaoxing)

    attempt_failures: list[str] = []

    def _collect_future(key, job, future):
        try:
            res = future.result()
        except BaseException as exc:
            logger.exception("任务点执行失败: {}", exc)
            point["_error"] = redact(exc)
            if _is_network_exception(exc):
                point["_network_error"] = exc
            outcomes[key] = StudyResult.ERROR
            kind = str(job.get("type", ""))
            job_id = str(job.get("jobid") or job.get("objectid") or job.get("id") or "")
            if kind == "workid":
                work_err = str(job.get("_work_err") or f"exception:{type(exc).__name__}")
                attempt_failures.append(f"workid|{job_id}|{work_err}")
                point["_failed_work"] = dict(job)
            else:
                attempt_failures.append(f"exception|{type(exc).__name__}")
            return
        outcomes[key] = res
        if res.is_failure():
            kind = str(job.get("type", ""))
            job_id = str(job.get("jobid") or job.get("objectid") or job.get("id") or "")
            work_err = str(job.get("_work_err") or "")
            attempt_failures.append(f"{kind}|{job_id}|{work_err}")
            if kind == "workid":
                point["_failed_work"] = dict(job)

    if pending:
        if job_executor is not None:
            executor_context = nullcontext(job_executor)
        else:
            # Standalone callers (tests) keep the old per-chapter pool.
            executor_context = ThreadPoolExecutor(max_workers=min(5, len(pending)))
        with executor_context as executor:
            if parallel_media:
                futures = [
                    (key, job, executor.submit(copy_context().run, run_job, job))
                    for key, job in pending.items()
                ]
                for key, job, future in futures:
                    _collect_future(key, job, future)
            else:
                # 优先并行执行非媒体任务（测验/文档/阅读），再串行执行媒体任务（视频/音频/直播）
                non_media_items = [(k, j) for k, j in pending.items() if not is_media_job(j)]
                media_items = [(k, j) for k, j in pending.items() if is_media_job(j)]
                non_media_futures = [
                    (key, job, executor.submit(copy_context().run, run_job, job))
                    for key, job in non_media_items
                ]
                for key, job, future in non_media_futures:
                    _collect_future(key, job, future)
                for key, job in media_items:
                    if stopped():
                        outcomes[key] = StudyResult.SKIPPED
                        continue
                    future = executor.submit(copy_context().run, run_job, job)
                    _collect_future(key, job, future)
    if attempt_failures:
        attempt_failures.sort()
        point.setdefault("_attempts", []).append(attempt_failures)
    _record_job_counts(point)
    if stopped():
        return _cancel_chapter(point)
    if point["_task_stats"]["failed"]:
        return ChapterResult.ERROR
    if point["_task_stats"]["skipped"]:
        return ChapterResult.SKIPPED

    callback = config.get("chapter_done_callback")
    if callable(callback):
        try:
            callback(course, point)
        except Exception as exc:
            logger.debug("调用章节完成回调失败: {}", exc)
    return ChapterResult.SUCCESS if outcomes else ChapterResult.EMPTY


def course_completion_stats(course: dict[str, Any], result: CourseResult) -> tuple[str, int, int, int]:
    """Return `(title, done_chapters, total_chapters, percent)` for a completed course run."""
    title = str(course.get("title") or course.get("courseId") or "未命名课程")
    total = len(result.tasks)
    done = sum(1 for task in result.tasks if task.result in {ChapterResult.SUCCESS, ChapterResult.EMPTY})
    pct = (done * 100 // total) if total > 0 else 100
    return title, done, total, pct


def format_completion_summary(course_results: Sequence[tuple[dict[str, Any], CourseResult]]) -> str:
    """Format a human-readable per-course & overall completion percentage summary."""
    if not course_results:
        return ""
    titles = [str(course.get("title") or course.get("courseId") or "未命名课程") for course, _ in course_results]
    parts: list[str] = []
    total_done = 0
    total_chapters = 0
    for course, result in course_results:
        title, done, total, pct = course_completion_stats(course, result)
        if titles.count(title) > 1 and course.get("clazzId"):
            title = f"{title}（班级 {course['clazzId']}）"
        parts.append(f"{title} {done}/{total} 章（{pct}%）")
        total_done += done
        total_chapters += total
    overall_pct = (total_done * 100 // total_chapters) if total_chapters > 0 else 100
    return f"完成情况：{'、'.join(parts)}（共 {overall_pct}%）"


def process_course(
    chaoxing: Chaoxing,
    course: dict[str, Any],
    config: dict,
    point_list=None,
) -> CourseResult:
    """Return final chapter outcomes, reusing a supplied chapter snapshot."""
    logger.info("开始学习课程: {}", course["title"])
    validate_jobs(config.get("jobs", 4))
    if point_list is None:
        point_list = chaoxing.get_course_point(course["courseId"], course["clazzId"], course["cpi"])
    if not isinstance(point_list, dict) or not isinstance(point_list.get("points"), list):
        raise ValueError("课程章节响应格式错误")
    tasks = [ChapterTask(index=i, point=point) for i, point in enumerate(point_list["points"])]
    processor = JobProcessor(chaoxing, course, tasks, config)
    result = processor.run()
    title, done, total, pct = course_completion_stats(course, result)
    logger.info("课程完成情况：{} {}/{} 章（{}%）", title, done, total, pct)
    if processor.network_circuit_open:
        verification = {
            "status": "unknown",
            "progress": None,
            "chapters_checked": 0,
            "tasks_checked": 0,
            "pending": 0,
            "reason": processor.network_circuit_error or NETWORK_CIRCUIT_OPEN_MESSAGE,
        }
        return replace(result, verification=verification)
    verification = verify_course(chaoxing, course, config.get("cancel_check"))
    return replace(result, verification=verification)


def _dedupe_courses(courses):
    """按 (courseId, clazzId) 去重课程列表，保留同一课程下的不同班级。"""
    deduped = []
    seen_keys = set()
    for course in courses:
        key = (str(course["courseId"]), str(course.get("clazzId", "")))
        if key not in seen_keys:
            deduped.append(course)
            seen_keys.add(key)
    return deduped


def filter_courses(all_course, course_list, *, interactive=False):
    """Validate API selections; interactive selection is explicitly CLI-only.

    Strict #642 safeguard: if a non-empty `course_list` is supplied and matches 0 courses
    (or contains unknown IDs), fail fast instead of silently widening to all courses.
    """
    if not course_list:
        if not interactive:
            raise InputFormatError("请选择至少一门有效课程")
        if not all_course:
            raise InputFormatError("当前账号没有可学习的课程")
        print("*" * 10 + "课程列表" + "*" * 10)
        for course in all_course:
            print(f"ID: {course['courseId']} 班级ID: {course.get('clazzId', '')} 课程名: {course['title']}")
        print("*" * 28)
        print("提示: 同一 courseId 下若存在多个班级, 将分别完成。")
        try:
            course_list = input(
                "请输入想要学习的课程列表,以逗号分隔,例: 2151141,189191,198198（直接回车或输入 all 选择全部）\n"
            ).split(",")
            if not any(item.strip() for item in course_list):
                course_list = ["all"]
        except Exception as exc:
            raise InputFormatError("输入格式错误") from exc

    if not isinstance(course_list, (list, tuple)) or not course_list:
        raise InputFormatError("请选择至少一门有效课程")
    if any(isinstance(item, bool) or not isinstance(item, (str, int)) for item in course_list):
        raise InputFormatError("课程 ID 格式错误")

    normalized = [str(item).strip() for item in course_list if str(item).strip()]
    if not normalized:
        raise InputFormatError("请选择至少一门有效课程")

    all_tokens = {"all", "*"}
    if any(item.lower() in all_tokens for item in normalized):
        if len(normalized) > 1:
            raise InputFormatError("course_list 中的 all / * 必须单独填写，不能与课程 ID 混写")
        course_task = _dedupe_courses(all_course)
        if not course_task:
            raise InputFormatError("没有可学习的课程")
        return course_task

    selected_ids = set(normalized)
    available_ids = {str(course["courseId"]) for course in all_course}
    unknown_ids = selected_ids - available_ids
    if unknown_ids:
        avail_hint = ", ".join(sorted(available_ids)) if available_ids else "无"
        raise InputFormatError(
            f"课程选择已失效，请重新选择: {', '.join(sorted(unknown_ids))}（可用 courseId: {avail_hint}）"
        )

    course_task = _dedupe_courses(
        course for course in all_course if str(course["courseId"]) in selected_ids
    )
    if not course_task:
        raise InputFormatError("没有可学习的课程")
    return course_task


__all__ = [
    "CAPTCHA_PAGE_REASON",
    "ChapterResult",
    "ChapterTask",
    "CourseResult",
    "DEFAULT_NETWORK_BACKOFF_SCHEDULE",
    "DEFAULT_NETWORK_BACKOFF_THRESHOLD",
    "DEFAULT_NETWORK_FAILURE_LIMIT",
    "JobProcessor",
    "MEDIA_JOB_TYPES",
    "MEDIA_LOCK",
    "NETWORK_CIRCUIT_OPEN_MESSAGE",
    "NETWORK_EXCEPTIONS",
    "course_completion_stats",
    "filter_courses",
    "format_completion_summary",
    "init_chaoxing",
    "is_media_job",
    "process_chapter",
    "process_course",
    "process_job",
    "validate_jobs",
]
