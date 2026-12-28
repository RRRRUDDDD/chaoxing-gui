# -*- coding: utf-8 -*-
import json
import math
import time
from typing import Any
from urllib.parse import urlencode

from api.config import GlobalConst as gc
from api.logger import logger, truncated
from api.privacy import redact

_DEFAULT_LIVE_REFERER = "https://mooc1.chaoxing.com/ananas/modules/live/index.html?v=2022-1214-1139"


def _clean_scalar(value: Any) -> str:
    """将非空标量转为去首尾空白的字符串；保留 0，排除 None/bool/空串。"""
    if value is None or isinstance(value, bool):
        return ""
    if isinstance(value, (int, float, str)):
        return str(value).strip()
    return ""


def _parse_optional_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "1", "yes"}:
            return True
        if lowered in {"false", "0", "no"}:
            return False
    return None


def _parse_non_negative_seconds(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(parsed) or parsed < 0:
        return None
    return parsed


def _parse_live_status_code(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int) and value in (0, 1, 2):
        return value
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned in {"0", "1", "2"}:
            return int(cleaned)
    return None


def _iter_live_info_dicts(status_payload: Any) -> list[dict[str, Any]]:
    """按优先级收集 liveinfo 响应中可能承载直播元数据的字典层。"""
    if not isinstance(status_payload, dict):
        return []
    candidates: list[dict[str, Any]] = []
    temp = status_payload.get("temp")
    if isinstance(temp, dict):
        temp_data = temp.get("data")
        if isinstance(temp_data, dict):
            candidates.append(temp_data)
            temp_live = temp_data.get("live")
            if isinstance(temp_live, dict):
                candidates.append(temp_live)
        candidates.append(temp)
    data = status_payload.get("data")
    if isinstance(data, dict):
        candidates.append(data)
        data_live = data.get("live")
        if isinstance(data_live, dict):
            candidates.append(data_live)
    candidates.append(status_payload)
    return candidates


def _first_present(dicts: list[dict[str, Any]], keys: tuple[str, ...]) -> Any:
    for mapping in dicts:
        for key in keys:
            if key in mapping and mapping[key] is not None:
                return mapping[key]
    return None


def extract_live_metrics(status_payload: Any) -> dict[str, Any]:
    """从 liveinfo 响应中提取直播时长、已看进度、通过状态与补全参数。"""
    layers = _iter_live_info_dicts(status_payload)
    if not layers:
        return {
            "duration": None,
            "watched": None,
            "required_duration": None,
            "is_passed": None,
            "live_status": None,
            "stream_name": "",
            "vdoid": "",
            "live_id": "",
            "title": "",
        }

    duration = None
    for key in ("duration", "videoDuration", "liveDuration", "totalDuration", "length"):
        raw = _first_present(layers, (key,))
        parsed = _parse_non_negative_seconds(raw)
        if parsed is not None and parsed > 0:
            duration = parsed
            break

    # 若显式 duration 缺失或为 0，尝试用计划起止时间戳估算时长
    if duration is None:
        raw_start = _parse_non_negative_seconds(_first_present(layers, ("startTime", "liveStartTime")))
        raw_end = _parse_non_negative_seconds(_first_present(layers, ("endTime", "liveEndTime")))
        if raw_start is not None and raw_end is not None and raw_end > raw_start:
            diff = raw_end - raw_start
            if raw_start > 1e11 or raw_end > 1e11:
                diff /= 1000.0
            if 0 < diff <= 12 * 3600:
                duration = diff

    watched = None
    for key in (
        "watchTime",
        "viewDuration",
        "viewTime",
        "studiedTime",
        "studyTime",
        "userDuration",
        "completeDuration",
        "alreadyTime",
        "playTime",
    ):
        raw = _first_present(layers, (key,))
        parsed = _parse_non_negative_seconds(raw)
        if parsed is not None:
            if key == "playTime" and duration and parsed > duration * 10:
                parsed /= 1000.0
            watched = parsed
            break

    required_duration = None
    for key in ("needDuration", "requireDuration", "passDuration", "targetDuration", "minDuration"):
        raw = _first_present(layers, (key,))
        parsed = _parse_non_negative_seconds(raw)
        if parsed is not None and parsed > 0:
            required_duration = parsed
            break

    is_passed = None
    for key in ("isPassed", "passed", "jobFinish", "isFinish", "finished", "complete", "isComplete"):
        raw = _first_present(layers, (key,))
        parsed = _parse_optional_bool(raw)
        if parsed is not None:
            is_passed = parsed
            break

    live_status = None
    for key in ("liveStatus", "status"):
        raw = _first_present(layers, (key,))
        code = _parse_live_status_code(raw)
        if code is not None:
            live_status = code
            break

    stream_name = _clean_scalar(_first_present(layers, ("streamName", "streamname", "stream")))
    vdoid = _clean_scalar(_first_present(layers, ("vdoid", "vdoId", "videoId", "videoid")))
    live_id = _clean_scalar(_first_present(layers, ("liveId", "liveid")))
    title = _clean_scalar(_first_present(layers, ("title", "liveName", "name")))

    return {
        "duration": duration,
        "watched": watched,
        "required_duration": required_duration,
        "is_passed": is_passed,
        "live_status": live_status,
        "stream_name": stream_name,
        "vdoid": vdoid,
        "live_id": live_id,
        "title": title,
    }


def _is_live_finish_success(text: str) -> bool:
    """判断直播时长提交接口响应是否成功（兼容旧纯文本与新 JSON 格式）。"""
    cleaned = str(text or "").strip()
    if cleaned == "@success":
        return True
    try:
        payload = json.loads(cleaned)
    except (ValueError, TypeError):
        return False
    if not isinstance(payload, dict):
        return False
    data = payload.get("data")
    if isinstance(data, dict) and data.get("accepted") is False:
        return False
    if str(payload.get("legacy") or "").strip() == "@success":
        return True
    result = payload.get("result")
    if result in (1, "1", True):
        return True
    return False


def _close_response(response: Any) -> None:
    close = getattr(response, "close", None)
    if callable(close):
        try:
            close()
        except Exception as exc:
            logger.debug("关闭直播响应连接失败: {}", redact(exc))


class Live:
    def __init__(self, attachment: dict, defaults: dict, course_id: str, session):
        self.attachment = attachment if isinstance(attachment, dict) else {}
        self.defaults = defaults if isinstance(defaults, dict) else {}  # 包含用户ID、课程ID等信息
        self.course_id = course_id  # 课程ID
        self.session = session
        self._hydrated: dict[str, str] = {}
        self.last_status: dict[str, Any] | None = None
        self.last_metrics: dict[str, Any] | None = None
        self.last_finish_http_status: int | None = None
        self.last_finish_error: str = ""

        prop = self._property()
        self.name = (
            _clean_scalar(prop.get("title"))
            or _clean_scalar(prop.get("name"))
            or _clean_scalar(self.attachment.get("name"))
            or "未知直播"
        )
        self.headers = gc.HEADERS.copy()
        self.headers.update({"Referer": _DEFAULT_LIVE_REFERER})

    def _property(self) -> dict[str, Any]:
        prop = self.attachment.get("property")
        return prop if isinstance(prop, dict) else {}

    def _resolve_param(self, prop_keys: tuple[str, ...], top_keys: tuple[str, ...], hydrated_key: str) -> str:
        prop = self._property()
        for key in prop_keys:
            val = _clean_scalar(prop.get(key))
            if val:
                return val
        for key in top_keys:
            val = _clean_scalar(self.attachment.get(key))
            if val:
                return val
        return _clean_scalar(self._hydrated.get(hydrated_key))

    def _get_stream_name(self) -> str:
        return self._resolve_param(("streamName", "streamname"), ("streamName", "streamname"), "stream_name")

    def _get_vdoid(self) -> str:
        return self._resolve_param(("vdoid", "vdoId", "videoId"), ("vdoid", "vdoId", "videoId"), "vdoid")

    def _get_live_id(self) -> str:
        return self._resolve_param(("liveId", "liveid"), ("liveId", "liveid"), "live_id")

    def _get_job_id(self) -> str:
        return self._resolve_param(("_jobid", "jobid"), ("jobid",), "job_id")

    def _get_user_id(self) -> str:
        return (
            _clean_scalar(self.defaults.get("userid"))
            or _clean_scalar(self.defaults.get("userId"))
            or _clean_scalar(self._property().get("userId"))
            or _clean_scalar(self._property().get("userid"))
        )

    def _get_course_id(self) -> str:
        return (
            _clean_scalar(self.course_id)
            or _clean_scalar(self.defaults.get("courseid"))
            or _clean_scalar(self.defaults.get("courseId"))
            or _clean_scalar(self._property().get("courseid"))
            or _clean_scalar(self._property().get("courseId"))
        )

    def _hydrate_from_status(self, status_payload: dict[str, Any]) -> None:
        metrics = extract_live_metrics(status_payload)
        self.last_status = status_payload
        self.last_metrics = metrics
        for key in ("stream_name", "vdoid", "live_id"):
            val = metrics.get(key)
            if val:
                self._hydrated[key] = val
        if metrics.get("title") and self.name == "未知直播":
            self.name = metrics["title"]

    def has_finish_params(self) -> bool:
        return bool(self._get_stream_name() and self._get_vdoid() and self._get_user_id())

    def do_finish(self, *, is_start: int = 0) -> bool:
        """提交直播观看时长（核心方法）"""
        self.last_finish_http_status = None
        self.last_finish_error = ""

        # 从直播信息（或 liveinfo 自动补全）中提取关键参数
        stream_name = self._get_stream_name()
        vdoid = self._get_vdoid()
        user_id = self._get_user_id()
        course_id = self._get_course_id()

        if not all([stream_name, vdoid, user_id]):
            self.last_finish_error = "missing_params"
            logger.error(
                "缺少直播必要参数，无法提交时长 (streamName={}, vdoid={}, userId={})",
                bool(stream_name),
                bool(vdoid),
                bool(user_id),
            )
            return False

        # 构造时长记录请求URL（超星直播时长记录接口）；附件参数需转义后拼接
        query = urlencode({
            "streamName": stream_name,
            "vdoid": vdoid,
            "userId": user_id,
            "isStart": 1 if is_start else 0,
            "t": int(time.time() * 1000),
            "courseId": course_id,
        })
        url = f"https://zhibo.chaoxing.com/saveTimePc?{query}"

        # 心跳间隔较长，使用 Connection: close 避免复用服务端已断开的 keep-alive 连接
        req_headers = dict(self.headers)
        req_headers["Connection"] = "close"

        session = self.session
        response = None
        try:
            response = session.get(url, headers=req_headers, timeout=10)
            status_code = getattr(response, "status_code", None)
            if isinstance(status_code, int):
                self.last_finish_http_status = status_code
            response.raise_for_status()
            if _is_live_finish_success(response.text):
                logger.debug("直播时长提交响应: {}", truncated(response.text, limit=500))
                return True
            self.last_finish_error = "rejected"
            logger.warning("直播时长提交未成功，响应摘要: {}", truncated(redact(response.text), limit=300))
            return False
        except Exception as e:
            resp_obj = getattr(e, "response", None)
            err_code = getattr(resp_obj, "status_code", None)
            if isinstance(err_code, int):
                self.last_finish_http_status = err_code
            self.last_finish_error = type(e).__name__
            logger.error("提交直播时长失败: {}", redact(e))
            return False
        finally:
            if response is not None:
                _close_response(response)

    def get_status(self) -> dict | None:
        """获取直播状态（总时长、已看时长、流参数等信息）"""
        live_id = self._get_live_id()
        user_id = self._get_user_id()
        clazz_id = _clean_scalar(self.defaults.get("clazzId") or self.defaults.get("clazzid"))
        knowledge_id = _clean_scalar(self.defaults.get("knowledgeid") or self.defaults.get("knowledgeId"))
        course_id = self._get_course_id()
        job_id = self._get_job_id()

        if not all([live_id, user_id, clazz_id, knowledge_id]):
            logger.error(
                "缺少直播状态查询必要参数 (liveId={}, userId={}, clazzId={}, knowledgeId={})",
                bool(live_id),
                bool(user_id),
                bool(clazz_id),
                bool(knowledge_id),
            )
            return None

        # 构造直播状态请求URL
        query = urlencode({
            "liveid": live_id,
            "userid": user_id,
            "clazzid": clazz_id,
            "knowledgeid": knowledge_id,
            "courseid": course_id,
            "jobid": job_id,
            "ut": "s",
        })
        status_url = f"https://mooc1.chaoxing.com/ananas/live/liveinfo?{query}"

        req_headers = dict(self.headers)
        req_headers["Connection"] = "close"

        session = self.session
        response = None
        try:
            response = session.get(status_url, headers=req_headers, timeout=10)
            response.raise_for_status()
            payload = json.loads(response.text)
            if not isinstance(payload, dict):
                logger.error("获取直播状态失败: 返回内容非 JSON 对象")
                return None
            self._hydrate_from_status(payload)
            return payload
        except Exception as e:
            logger.error("获取直播状态失败: {}", redact(e))
            return None
        finally:
            if response is not None:
                _close_response(response)
