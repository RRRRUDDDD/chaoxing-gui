"""Chaoxing course, task, and settings tools for the AI Agent."""
from __future__ import annotations

import math
import os
import re
import threading
from typing import Any, Dict, List, Optional, Tuple

from api.ai.config import VALID_PRIORITIES
from api.ai.tools.registry import (
    ToolContext,
    ToolRegistry,
    ToolSpec,
    coerce_bool,
    coerce_float,
    coerce_int,
)
from api.fs_policy import parse_download_dir, reject_links
from api.logger import logger
from api.paths import data_dir as resolve_data_dir
from api.privacy import redact
from api.url_policy import UrlMessages, canonical_https_url

_CHAOXING_READ_URL_MESSAGES = UrlMessages(
    invalid="阅读链接格式无效",
    untrusted="仅允许超星受信任域名（*.chaoxing.com）的章节链接",
)
_HOST_RE = re.compile(r"[a-z0-9.-]+")
_MAX_READ_TIME_URLS = 50


def _bounded_int(
    args: Dict[str, Any],
    key: str,
    default: int,
    low: int,
    high: int,
    label: str,
) -> Tuple[Optional[int], Optional[str]]:
    if key not in args or args.get(key) is None:
        return default, None
    val = coerce_int(args.get(key))
    if val is None or not (low <= val <= high):
        return None, f"{label}必须在 {low} 到 {high} 之间"
    return val, None


def _bounded_float(
    args: Dict[str, Any],
    key: str,
    default: float,
    low: float,
    high: float,
    label: str,
) -> Tuple[Optional[float], Optional[str]]:
    if key not in args or args.get(key) is None:
        return default, None
    val = coerce_float(args.get(key))
    if val is None or not math.isfinite(val) or not (low <= val <= high):
        return None, f"{label}必须在 {low} 到 {high} 之间"
    return val, None


def _controlled_download_root(ctx: ToolContext) -> str:
    base_dir: Optional[str] = None
    bridge = ctx.chaoxing_bridge
    if bridge is not None:
        getter = getattr(bridge, "_get_data_dir", None) or getattr(bridge, "get_data_dir", None)
        if callable(getter):
            try:
                candidate = getter()
                if isinstance(candidate, str) and candidate.strip():
                    base_dir = candidate.strip()
            except Exception as exc:
                logger.debug("读取受控下载根目录失败，回退默认数据目录: {}", redact(exc))
    if not base_dir:
        base_dir = resolve_data_dir()
    return os.path.realpath(os.path.abspath(os.path.join(base_dir, "downloads")))


def _validate_controlled_download_dir(raw_dir: Any, ctx: ToolContext) -> Optional[str]:
    parsed = parse_download_dir(raw_dir)
    if parsed is None:
        return None
    reject_links(parsed)
    root_real = _controlled_download_root(ctx)
    target_real = os.path.realpath(os.path.abspath(parsed))
    try:
        common = os.path.commonpath([root_real, target_real])
    except ValueError:
        raise ValueError("下载目录必须位于受控下载根目录内") from None
    if os.path.normcase(common) != os.path.normcase(root_real):
        raise ValueError("下载目录超出受控下载根目录范围，已拒绝")
    return target_real


def _validate_read_time_urls(raw_urls: Any) -> Tuple[List[str], Optional[str]]:
    if isinstance(raw_urls, str):
        raw_urls = [raw_urls]
    if not isinstance(raw_urls, list):
        return [], "urls 参数必须为链接列表"
    cleaned = [str(u).strip() for u in raw_urls if str(u).strip()]
    if not cleaned:
        return [], "请提供至少一条有效的超星章节链接"
    if len(cleaned) > _MAX_READ_TIME_URLS:
        return [], f"单次最多支持 {_MAX_READ_TIME_URLS} 条阅读链接"
    validated: List[str] = []
    for url in cleaned:
        try:
            canonical = canonical_https_url(
                url,
                messages=_CHAOXING_READ_URL_MESSAGES,
                allowed=lambda host, _parts: bool(
                    _HOST_RE.fullmatch(host)
                    and (host == "chaoxing.com" or host.endswith(".chaoxing.com"))
                ),
            )
        except ValueError as exc:
            return [], str(exc)
        if canonical not in validated:
            validated.append(canonical)
    return validated, None


def _read_effective_web_settings(ctx: ToolContext) -> Dict[str, Any]:
    bridge = ctx.chaoxing_bridge
    if bridge is None or not hasattr(bridge, "get_web_settings"):
        return {}
    username = str((ctx.chaoxing_ctx or {}).get("username") or "").strip() or None
    try:
        cfg = bridge.get_web_settings(username)
        return cfg if isinstance(cfg, dict) else {}
    except Exception as exc:
        logger.debug("读取已持久化学习通设置用于风险判定失败: {}", redact(exc))
        return {}


def _require_bridge(ctx: ToolContext) -> Optional[str]:
    if ctx.chaoxing_bridge is None:
        return "当前环境未挂载学习通控制桥接服务。"
    return None


def _require_chaoxing_creds(
    chaoxing_ctx: Optional[Dict[str, Any]],
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    if not isinstance(chaoxing_ctx, dict) or not str(chaoxing_ctx.get("username") or "").strip():
        return None, "当前尚未登录超星学习通账号，请先在主界面登录学习通后再执行该操作。"
    return {
        "username": str(chaoxing_ctx["username"]).strip(),
        "password": str(chaoxing_ctx.get("password") or ""),
        "use_cookies": bool(chaoxing_ctx.get("use_cookies", True)),
        "activeTaskId": str(chaoxing_ctx.get("activeTaskId") or "").strip() or None,
    }, None


def _require_bridge_and_creds(ctx: ToolContext) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    bridge_err = _require_bridge(ctx)
    if bridge_err:
        return None, bridge_err
    return _require_chaoxing_creds(ctx.chaoxing_ctx)


def _get_cached_courses(
    creds: Dict[str, Any],
    bridge: Any,
    course_cache: Dict[str, List[Dict[str, Any]]],
    cache_lock: Optional[threading.Lock] = None,
) -> List[Dict[str, Any]]:
    if cache_lock is not None:
        with cache_lock:
            cached = course_cache.get("courses")
            if cached is not None:
                return cached
        courses = bridge.list_courses(creds)
        with cache_lock:
            course_cache["courses"] = courses
        return courses
    cached = course_cache.get("courses")
    if cached is None:
        cached = bridge.list_courses(creds)
        course_cache["courses"] = cached
    return cached


def _resolve_course_refs(
    refs: List[str],
    creds: Dict[str, Any],
    bridge: Any,
    course_cache: Dict[str, List[Dict[str, Any]]],
    cache_lock: Optional[threading.Lock] = None,
) -> Tuple[List[str], List[Dict[str, Any]], Optional[str]]:
    """Resolve a list of courseId or course title keywords against the account's course list."""
    raw_items = [str(x).strip() for x in (refs or []) if str(x).strip()]
    if not raw_items:
        return [], [], "请提供至少一门课程 ID 或课程名称。"

    courses = _get_cached_courses(creds, bridge, course_cache, cache_lock=cache_lock)

    by_id = {str(c.get("courseId")): c for c in courses if c.get("courseId") is not None}
    resolved_ids: List[str] = []
    resolved_meta: List[Dict[str, Any]] = []
    unmatched: List[str] = []

    for ref in raw_items:
        if ref in by_id:
            if ref not in resolved_ids:
                resolved_ids.append(ref)
                resolved_meta.append({"courseId": ref, "title": by_id[ref].get("title", ref)})
            continue
        low = ref.lower()
        exact = [c for c in courses if str(c.get("title") or "").strip().lower() == low]
        matches = exact or [c for c in courses if low in str(c.get("title") or "").lower()]
        if len(matches) == 1:
            cid = str(matches[0]["courseId"])
            if cid not in resolved_ids:
                resolved_ids.append(cid)
                resolved_meta.append({"courseId": cid, "title": matches[0].get("title", cid)})
        elif len(matches) > 1:
            names = "、".join(f"{m.get('title')}({m.get('courseId')})" for m in matches[:5])
            return [], [], f"关键词「{ref}」匹配到多门课程：{names}，请明确指定课程 ID 或完整名称。"
        else:
            unmatched.append(ref)

    if unmatched:
        return [], [], f"未在你的学习通账号中找到课程：{'、'.join(unmatched)}。"
    return resolved_ids, resolved_meta, None


def _handle_list_courses(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    del args
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    courses = ctx.chaoxing_bridge.list_courses(creds)
    if ctx.cache_lock is not None:
        with ctx.cache_lock:
            ctx.course_cache["courses"] = courses
    else:
        ctx.course_cache["courses"] = courses

    selected_set = set()
    try:
        web_cfg = ctx.chaoxing_bridge.get_web_settings(creds["username"])
        selected_set = {str(x) for x in (web_cfg.get("selectedCourseIds") or [])}
    except Exception as exc:
        logger.debug("读取学习通已选课程配置失败: {}", redact(exc))

    slim = [
        {
            "courseId": str(c.get("courseId", "")),
            "title": str(c.get("title") or ""),
            "teacher": str(c.get("teacherfactor") or c.get("teacher") or ""),
            "selected": str(c.get("courseId", "")) in selected_set,
        }
        for c in courses
    ]
    return {"ok": True, "count": len(slim), "courses": slim}, effects


def _handle_get_course_chapters(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    ref = str(args.get("course_id") or "").strip()
    resolved_ids, resolved_meta, r_err = _resolve_course_refs(
        [ref], creds, ctx.chaoxing_bridge, ctx.course_cache, cache_lock=ctx.cache_lock
    )
    if r_err:
        return {"ok": False, "error": r_err}, effects
    target_id = resolved_ids[0]
    if ctx.cache_lock is not None:
        with ctx.cache_lock:
            cached_list = list(ctx.course_cache.get("courses") or [])
    else:
        cached_list = list(ctx.course_cache.get("courses") or [])
    course_obj = next(
        (c for c in cached_list if str(c.get("courseId")) == target_id),
        None,
    )
    chapters_data = ctx.chaoxing_bridge.get_course_chapters(creds, target_id, course_obj=course_obj)
    return {
        "ok": True,
        "courseId": target_id,
        "courseTitle": resolved_meta[0]["title"],
        **chapters_data,
    }, effects


def _handle_start_study(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    raw_ids = args.get("course_ids")
    if isinstance(raw_ids, str):
        raw_ids = [raw_ids]
    if not isinstance(raw_ids, list) or not raw_ids:
        return {"ok": False, "error": "请指定至少一门要学习的课程"}, effects

    resolved_ids, resolved_meta, r_err = _resolve_course_refs(
        raw_ids, creds, ctx.chaoxing_bridge, ctx.course_cache, cache_lock=ctx.cache_lock
    )
    if r_err:
        return {"ok": False, "error": r_err}, effects

    spd: Optional[float] = None
    if "speed" in args and args.get("speed") is not None:
        spd = coerce_float(args.get("speed"))
        if spd is None or not math.isfinite(spd) or not (1.0 <= spd <= 2.0):
            return {"ok": False, "error": "倍速必须在 1.0 到 2.0 之间"}, effects
    jobs_val: Optional[int] = None
    if "jobs" in args and args.get("jobs") is not None:
        jobs_val = coerce_int(args.get("jobs"))
        if jobs_val is None or not (1 <= jobs_val <= 8):
            return {"ok": False, "error": "并发数必须在 1 到 8 之间"}, effects
    shutdown_val = coerce_bool(args.get("shutdown_on_complete"))
    if shutdown_val and os.environ.get("CHAOXING_ANDROID") == "1":
        return {"ok": False, "error": "Android 端不支持完成后自动关机"}, effects
    include_hw_val = coerce_bool(args.get("include_homework"))
    start_kwargs: Dict[str, Any] = {
        "course_ids": resolved_ids,
        "speed": spd,
        "jobs": jobs_val,
        "notopen_action": args.get("notopen_action"),
        "shutdown_on_complete": bool(shutdown_val) if shutdown_val is not None else False,
    }
    if include_hw_val is not None:
        start_kwargs["include_homework"] = include_hw_val
    started = ctx.chaoxing_bridge.start_study(creds, **start_kwargs)
    effects.append({
        "type": "task_started",
        "taskId": started["task_id"],
        "taskType": "study",
    })
    return {
        "ok": True,
        "taskId": started["task_id"],
        "status": "running",
        "courseIds": resolved_ids,
        "courses": resolved_meta,
        "speed": started.get("speed"),
        "jobs": started.get("jobs"),
        "includeHomework": started.get("include_homework", include_hw_val),
    }, effects


def _handle_start_course_tool(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    task_type = str(args.get("task_type") or "").strip()
    valid_types = ("visits", "catalog", "read_time", "homework_list", "homework", "video_time", "download")
    if task_type not in valid_types:
        return {
            "ok": False,
            "error": f"不支持的课程工具类型，仅支持 {' / '.join(valid_types)}",
        }, effects

    def _resolve_ids_arg() -> Tuple[List[str], Optional[str]]:
        raw_ids = args.get("course_ids") or []
        if isinstance(raw_ids, str):
            raw_ids = [raw_ids]
        ids, _, r_err = _resolve_course_refs(
            raw_ids, creds, ctx.chaoxing_bridge, ctx.course_cache, cache_lock=ctx.cache_lock
        )
        return ids, r_err

    def _extract_source_and_resources() -> Tuple[str, List[str], Optional[str]]:
        src = str(args.get("source_task_id") or "").strip()
        if not src:
            return "", [], "请先调用 chaoxing_get_task_resources 获取 source_task_id 与资源/作业 ID"
        raw_res = args.get("resource_ids") if args.get("resource_ids") is not None else args.get("homework_ids")
        if isinstance(raw_res, str):
            raw_res = [raw_res]
        res_ids = [str(x).strip() for x in (raw_res or []) if str(x).strip()] if isinstance(raw_res, list) else []
        if not res_ids:
            return "", [], "请提供至少一个 resource_ids（资源或作业 ID）"
        return src, res_ids, None

    tool_options: Dict[str, Any] = {}
    resolved_ids: List[str] = []
    tiku_override: Optional[Dict[str, Any]] = None

    if task_type == "visits":
        resolved_ids, r_err = _resolve_ids_arg()
        if r_err:
            return {"ok": False, "error": r_err}, effects
        count, c_err = _bounded_int(args, "count", 10, 1, 1000, "学习次数 count")
        if c_err or count is None:
            return {"ok": False, "error": c_err or "学习次数无效"}, effects
        interval, i_err = _bounded_float(args, "interval", 30.0, 1.0, 3600.0, "请求间隔 interval")
        if i_err or interval is None:
            return {"ok": False, "error": i_err or "请求间隔无效"}, effects
        tool_options = {
            "count": count,
            "interval": interval,
        }
    elif task_type == "catalog":
        resolved_ids, r_err = _resolve_ids_arg()
        if r_err:
            return {"ok": False, "error": r_err}, effects
        tool_options = {"purpose": str(args.get("purpose") or "download")}
    elif task_type == "homework_list":
        resolved_ids, r_err = _resolve_ids_arg()
        if r_err:
            return {"ok": False, "error": r_err}, effects
        tool_options = {}
    elif task_type == "homework":
        resolved_ids, r_err = _resolve_ids_arg()
        if r_err:
            return {"ok": False, "error": r_err}, effects
        src, res_ids, s_err = _extract_source_and_resources()
        if s_err:
            return {"ok": False, "error": s_err}, effects
        tool_options = {"source_task_id": src, "homework_ids": res_ids}
        submit_mode = str(args.get("submit_mode") or "").strip().lower()
        if submit_mode in ("save", "submit"):
            tiku_override = {"submit": submit_mode}
    elif task_type == "video_time":
        resolved_ids, r_err = _resolve_ids_arg()
        if r_err:
            return {"ok": False, "error": r_err}, effects
        mode = str(args.get("mode") or "custom").strip().lower()
        if mode not in ("custom", "full", "full_course"):
            return {"ok": False, "error": "video_time 的 mode 仅支持 custom、full 或 full_course"}, effects
        if mode == "full_course":
            speed, sp_err = _bounded_float(args, "speed", 1.0, 1.0, 2.0, "播放倍速 speed")
            if sp_err or speed is None:
                return {"ok": False, "error": sp_err or "播放倍速无效"}, effects
            tool_options = {
                "mode": "full_course",
                "speed": speed,
            }
        elif mode == "full":
            src, res_ids, s_err = _extract_source_and_resources()
            if s_err:
                return {"ok": False, "error": s_err}, effects
            speed, sp_err = _bounded_float(args, "speed", 1.0, 1.0, 2.0, "播放倍速 speed")
            if sp_err or speed is None:
                return {"ok": False, "error": sp_err or "播放倍速无效"}, effects
            tool_options = {
                "mode": "full",
                "source_task_id": src,
                "resource_ids": res_ids,
                "speed": speed,
            }
        else:
            src, res_ids, s_err = _extract_source_and_resources()
            if s_err:
                return {"ok": False, "error": s_err}, effects
            minutes, m_err = _bounded_float(args, "minutes", 30.0, 0.1, 1440.0, "目标时长 minutes")
            if m_err or minutes is None:
                return {"ok": False, "error": m_err or "目标时长无效"}, effects
            tool_options = {
                "source_task_id": src,
                "resource_ids": res_ids,
                "minutes": minutes,
            }
    elif task_type == "download":
        resolved_ids, r_err = _resolve_ids_arg()
        if r_err:
            return {"ok": False, "error": r_err}, effects
        src, res_ids, s_err = _extract_source_and_resources()
        if s_err:
            return {"ok": False, "error": s_err}, effects
        tool_options = {"source_task_id": src, "resource_ids": res_ids}
        if args.get("download_dir") is not None and str(args.get("download_dir")).strip():
            try:
                validated_dir = _validate_controlled_download_dir(args.get("download_dir"), ctx)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}, effects
            if validated_dir:
                tool_options["download_dir"] = validated_dir
    elif task_type == "read_time":
        minutes, m_err = _bounded_float(args, "minutes", 30.0, 0.1, 1440.0, "目标时长 minutes")
        if m_err or minutes is None:
            return {"ok": False, "error": m_err or "目标时长无效"}, effects
        raw_urls = args.get("urls")
        has_urls_arg = (
            (isinstance(raw_urls, str) and bool(raw_urls.strip()))
            or (isinstance(raw_urls, list) and len(raw_urls) > 0)
        )
        if has_urls_arg:
            validated_urls, u_err = _validate_read_time_urls(raw_urls)
            if u_err:
                return {"ok": False, "error": u_err}, effects
            tool_options = {
                "urls": validated_urls,
                "minutes": minutes,
            }
        else:
            resolved_ids, r_err = _resolve_ids_arg()
            if r_err:
                return {"ok": False, "error": "read_time 模式请提供章节链接 urls，或提供 course_ids + source_task_id + resource_ids"}, effects
            src, res_ids, s_err = _extract_source_and_resources()
            if s_err:
                return {"ok": False, "error": s_err}, effects
            tool_options = {
                "source_task_id": src,
                "resource_ids": res_ids,
                "minutes": minutes,
            }

    shutdown_val = coerce_bool(args.get("shutdown_on_complete"))
    if shutdown_val and os.environ.get("CHAOXING_ANDROID") == "1":
        return {"ok": False, "error": "Android 端不支持完成后自动关机"}, effects
    call_kwargs: Dict[str, Any] = {
        "task_type": task_type,
        "course_ids": resolved_ids,
        "tool_options": tool_options,
        "shutdown_on_complete": bool(shutdown_val) if shutdown_val is not None else False,
    }
    if tiku_override is not None:
        call_kwargs["tiku_config"] = tiku_override
    started = ctx.chaoxing_bridge.start_course_tool(creds, **call_kwargs)
    effects.append({
        "type": "task_started",
        "taskId": started["task_id"],
        "taskType": task_type,
    })
    return {
        "ok": True,
        "taskId": started["task_id"],
        "taskType": task_type,
        "status": "running",
    }, effects


def _handle_get_task_resources(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects
    if not hasattr(ctx.chaoxing_bridge, "get_task_resources"):
        return {"ok": False, "error": "当前桥接服务不支持读取任务资源清单"}, effects

    tid = str(args.get("task_id") or creds.get("activeTaskId") or "").strip() or None
    limit = max(1, min(100, coerce_int(args.get("limit"), 30) or 30))
    only_actionable = bool(coerce_bool(args.get("only_actionable")))
    data = ctx.chaoxing_bridge.get_task_resources(creds["username"], task_id=tid, limit=limit)
    resources = list(data.get("resources") or [])
    if only_actionable:
        resources = [
            item for item in resources
            if item.get("doable") or item.get("watchable") or item.get("downloadable") or item.get("readable")
        ]
    return {
        "ok": True,
        **data,
        "resources": resources,
        "returnedCount": len(resources),
    }, effects


def _handle_get_task_status(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    tid = str(args.get("task_id") or creds.get("activeTaskId") or "").strip() or None
    log_limit = max(1, min(40, coerce_int(args.get("log_limit"), 15) or 15))
    info = ctx.chaoxing_bridge.get_task_status(creds["username"], task_id=tid, log_limit=log_limit)
    return {"ok": True, **info}, effects


def _handle_stop_task(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    tid = str(args.get("task_id") or creds.get("activeTaskId") or "").strip() or None
    stopped = ctx.chaoxing_bridge.stop_task(creds["username"], task_id=tid)
    effects.append({
        "type": "task_stopped",
        "taskId": stopped["task_id"],
        "state": stopped["state"],
    })
    return {"ok": True, **stopped}, effects


def _handle_resume_task(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    if not hasattr(ctx.chaoxing_bridge, "resume_task"):
        return {"ok": False, "error": "当前桥接服务不支持任务恢复"}, effects
    tid = str(args.get("task_id") or creds.get("activeTaskId") or "").strip() or None
    resumed = ctx.chaoxing_bridge.resume_task(creds, task_id=tid)
    if resumed.get("status") == "running":
        effects.append({
            "type": "task_started",
            "taskId": resumed["task_id"],
            "taskType": "resume",
        })
    return {"ok": True, "taskId": resumed["task_id"], "status": resumed.get("status")}, effects


def _handle_cancel_shutdown(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    tid = str(args.get("task_id") or creds.get("activeTaskId") or "").strip() or None
    res = ctx.chaoxing_bridge.cancel_shutdown(creds["username"], task_id=tid)
    return {"ok": True, **res}, effects


def _handle_get_settings(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    del args
    effects: List[Dict[str, Any]] = []
    bridge_err = _require_bridge(ctx)
    if bridge_err:
        return {"ok": False, "error": bridge_err}, effects

    username = str((ctx.chaoxing_ctx or {}).get("username") or "").strip() or None
    web_cfg = ctx.chaoxing_bridge.get_web_settings(username)
    ai_cfg = ctx.config_store.load()
    return {
        "ok": True,
        "loggedIn": bool(username),
        "username": username,
        "chaoxingDefaults": web_cfg,
        "aiEngine": {
            "enabled": ai_cfg["engine"]["enabled"],
            "priority": ai_cfg["engine"]["priority"],
            "autoSaveToBank": ai_cfg["engine"]["autoSaveToBank"],
            "enableSameQuestionCheck": ai_cfg["engine"]["enableSameQuestionCheck"],
            "enableVisionForImages": ai_cfg["engine"]["enableVisionForImages"],
            "batchSize": ai_cfg["engine"]["batchSize"],
            "searchEnabled": ai_cfg["search"]["enabled"],
            "searchProvider": ai_cfg["search"]["provider"],
            "selectedTextModels": ai_cfg["selectedTextModels"],
            "selectedAgentModel": ai_cfg.get("selectedAgentModel"),
        },
    }, effects


def _handle_update_settings(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    bridge_err = _require_bridge(ctx)
    if bridge_err:
        return {"ok": False, "error": bridge_err}, effects

    web_patch: Dict[str, Any] = {}
    if "speed" in args and args["speed"] is not None:
        spd = coerce_float(args["speed"])
        if spd is None or not (1.0 <= spd <= 2.0):
            return {"ok": False, "error": "倍速必须在 1.0 到 2.0 之间"}, effects
        web_patch["speed"] = spd
    if "jobs" in args and args["jobs"] is not None:
        jobs = coerce_int(args["jobs"])
        if jobs is None or not (1 <= jobs <= 8):
            return {"ok": False, "error": "并发数必须在 1 到 8 之间"}, effects
        web_patch["jobs"] = jobs
    if "notopen_action" in args and args["notopen_action"] in ("retry", "continue"):
        web_patch["notopen_action"] = args["notopen_action"]
    include_hw = coerce_bool(args.get("include_homework"))
    if include_hw is not None:
        web_patch["include_homework"] = include_hw

    ai_patch: Dict[str, Any] = {}
    engine_patch: Dict[str, Any] = {}
    ai_enabled = coerce_bool(args.get("ai_enabled"))
    if ai_enabled is not None:
        engine_patch["enabled"] = ai_enabled
    if "ai_priority" in args and args["ai_priority"] in VALID_PRIORITIES:
        engine_patch["priority"] = args["ai_priority"]
    auto_save = coerce_bool(args.get("auto_save_to_bank"))
    if auto_save is not None:
        engine_patch["autoSaveToBank"] = auto_save
    same_q_check = coerce_bool(args.get("enable_same_question_check"))
    if same_q_check is not None:
        engine_patch["enableSameQuestionCheck"] = same_q_check
    vision_for_images = coerce_bool(args.get("enable_vision_for_images"))
    if vision_for_images is not None:
        engine_patch["enableVisionForImages"] = vision_for_images
    if "batch_size" in args and args["batch_size"] is not None:
        bs = coerce_int(args["batch_size"])
        if bs is None or not (1 <= bs <= 20):
            return {"ok": False, "error": "批量查题大小必须在 1 到 20 之间"}, effects
        engine_patch["batchSize"] = bs
    if engine_patch:
        ai_patch["engine"] = engine_patch
    search_enabled = coerce_bool(args.get("search_enabled"))
    if search_enabled is not None:
        ai_patch["search"] = {"enabled": search_enabled}

    if not web_patch and not ai_patch:
        return {"ok": False, "error": "未提供任何可修改的设置参数"}, effects

    updated_web = ctx.chaoxing_bridge.update_web_settings(web_patch) if web_patch else None
    updated_ai = ctx.config_store.update(ai_patch) if ai_patch else None
    effects.append({"type": "config_changed"})
    return {
        "ok": True,
        "updatedChaoxing": web_patch,
        "updatedAI": ai_patch,
        "chaoxingDefaults": updated_web,
        "aiEngine": updated_ai["engine"] if updated_ai else None,
    }, effects


def _approval_start_study(args: Dict[str, Any], ctx: ToolContext) -> Optional[Dict[str, Any]]:
    raw_ids = args.get("course_ids")
    if isinstance(raw_ids, str):
        raw_ids = [raw_ids]
    course_list = [str(c).strip() for c in (raw_ids or []) if str(c).strip()] if isinstance(raw_ids, list) else []
    shutdown_arg = coerce_bool(args.get("shutdown_on_complete"))
    include_hw_arg = coerce_bool(args.get("include_homework"))
    persisted: Dict[str, Any] = {}
    if shutdown_arg is None or include_hw_arg is None:
        persisted = _read_effective_web_settings(ctx)
    shutdown = bool(shutdown_arg) if shutdown_arg is not None else bool(coerce_bool(persisted.get("shutdown_on_complete")))
    include_hw = bool(include_hw_arg) if include_hw_arg is not None else bool(coerce_bool(persisted.get("include_homework")))
    speed = coerce_float(args.get("speed"))
    jobs = coerce_int(args.get("jobs"))
    details = [
        f"目标课程：{'、'.join(course_list[:5]) or '未指定'}" + (f" 等 {len(course_list)} 门" if len(course_list) > 5 else ""),
    ]
    if speed is not None:
        details.append(f"播放倍速：{speed}x")
    if jobs is not None:
        details.append(f"并发数：{jobs}")
    if include_hw:
        suffix = "（沿用已保存设置）" if include_hw_arg is None else ""
        details.append(f"同时自动完成独立作业：是{suffix}")
    if shutdown:
        suffix = "（沿用已保存设置）" if shutdown_arg is None else ""
        details.append(f"高危提示：任务完成后将自动关闭电脑{suffix}")
    return {
        "title": "启动学习通自动刷课（含自动关机）" if shutdown else "启动学习通自动刷课",
        "risk": "high" if (shutdown or include_hw) else "medium",
        "details": details,
    }


def _approval_start_course_tool(args: Dict[str, Any], ctx: ToolContext) -> Optional[Dict[str, Any]]:
    del ctx
    task_type = str(args.get("task_type") or "").strip()
    mode = str(args.get("mode") or "custom").strip().lower()
    shutdown = bool(coerce_bool(args.get("shutdown_on_complete")))
    requires_confirm = (
        task_type in ("homework", "download")
        or (task_type == "video_time" and mode == "full_course")
        or shutdown
    )
    if not requires_confirm:
        return None
    raw_ids = args.get("course_ids")
    if isinstance(raw_ids, str):
        raw_ids = [raw_ids]
    course_list = [str(c).strip() for c in (raw_ids or []) if str(c).strip()] if isinstance(raw_ids, list) else []
    details = [f"工具类型：{task_type}"]
    if course_list:
        details.append(f"目标课程：{'、'.join(course_list[:5])}")
    if task_type == "homework":
        submit_mode = str(args.get("submit_mode") or "save").strip().lower()
        mode_text = "自动交卷（submit）" if submit_mode == "submit" else "仅暂存草稿（save）"
        details.append(f"提交模式：{mode_text}")
    elif task_type == "download":
        raw_dir = str(args.get("download_dir") or "").strip()
        details.append(f"保存目录：{raw_dir or '默认受控下载目录'}")
    elif task_type == "video_time" and mode == "full_course":
        speed = coerce_float(args.get("speed"), 1.0)
        details.append(f"模式：全课强制刷满（full_course，{speed}x）")
    if shutdown:
        details.append("高危提示：任务完成后将自动关闭电脑")

    if task_type == "homework":
        title = "执行独立作业自动答题"
    elif task_type == "download":
        title = "批量下载课程课件"
    elif task_type == "video_time" and mode == "full_course":
        title = "强制刷满整门课程音视频时长"
    else:
        title = f"启动课程工具（{task_type} · 含自动关机）"
    if shutdown and "自动关机" not in title:
        title = f"{title}（含自动关机）"
    return {
        "title": title,
        "risk": "high",
        "details": details,
    }


def _approval_stop_task(args: Dict[str, Any], ctx: ToolContext) -> Optional[Dict[str, Any]]:
    tid = str(args.get("task_id") or (ctx.chaoxing_ctx or {}).get("activeTaskId") or "当前活动任务").strip()
    return {
        "title": "停止正在运行的学习通任务",
        "risk": "high",
        "details": [f"目标任务：{tid}", "停止后当前进行中的章节与计时将中断。"],
    }


def _approval_resume_task(args: Dict[str, Any], ctx: ToolContext) -> Optional[Dict[str, Any]]:
    tid = str(args.get("task_id") or (ctx.chaoxing_ctx or {}).get("activeTaskId") or "").strip()
    details = [f"目标任务：{tid or '最近中断的任务'}"]
    risk = "high"  # Fail-closed when target task metadata cannot be inspected
    bridge = ctx.chaoxing_bridge
    username = str((ctx.chaoxing_ctx or {}).get("username") or "").strip()
    if bridge is not None and username and hasattr(bridge, "get_task_status"):
        try:
            info = bridge.get_task_status(username, task_id=tid or None, log_limit=1)
        except Exception as exc:
            logger.debug("检查待恢复任务状态失败，按高危确认处理: {}", redact(exc))
            info = None
        if isinstance(info, dict) and info.get("hasTask") and isinstance(info.get("status"), dict):
            st = info["status"]
            resolved_id = str(info.get("taskId") or tid or "").strip()
            if resolved_id:
                details[0] = f"目标任务：{resolved_id}"
            task_type = str(st.get("task_type") or "study").strip()
            shutdown = bool(st.get("shutdown_on_complete"))
            include_hw = bool(st.get("include_homework"))
            submit_mode = str(
                st.get("homework_submit_mode") or st.get("submit_mode") or st.get("submit") or ""
            ).strip().lower()
            mode = str(st.get("mode") or "").strip().lower()
            details.append(f"任务类型：{task_type}")
            if include_hw:
                details.append("高危标记：包含独立作业自动完成")
            if submit_mode == "submit":
                details.append("高危标记：包含自动交卷（submit）")
            if shutdown:
                details.append("高危标记：任务完成后将自动关闭电脑")
            is_high = (
                shutdown
                or include_hw
                or submit_mode == "submit"
                or task_type in ("homework", "download")
                or (task_type == "video_time" and mode == "full_course")
            )
            risk = "high" if is_high else "medium"
        else:
            details.append("未能读取目标任务风险标记，已按高危操作要求确认。")
    else:
        details.append("未能读取目标任务风险标记，已按高危操作要求确认。")
    return {
        "title": "恢复中断的学习通任务（含高危标记）" if risk == "high" else "恢复中断的学习通任务",
        "risk": risk,
        "details": details,
    }


def _approval_update_settings(args: Dict[str, Any], ctx: ToolContext) -> Optional[Dict[str, Any]]:
    del ctx
    details: List[str] = []
    if coerce_bool(args.get("include_homework")) is True:
        details.append("开启默认刷课时自动完成独立作业（include_homework=true）")
    submit_mode = str(args.get("submit_mode") or args.get("submit") or "").strip().lower()
    if submit_mode == "submit":
        details.append("将默认提交策略设为自动交卷（submit_mode=submit）")
    if coerce_bool(args.get("shutdown_on_complete")) is True:
        details.append("开启默认完成后自动关机（shutdown_on_complete=true）")
    if not details:
        return None
    return {
        "title": "修改高危学习通默认设置",
        "risk": "high",
        "details": details,
    }


def _summarize_course_chapters(result: Dict[str, Any]) -> str:
    rate = result.get("completionRate")
    rate_str = f"（{rate}%）" if rate is not None else ""
    return (
        f"《{result.get('courseTitle', '')}》共 {result.get('totalChapters', 0)} 章，"
        f"已完成 {result.get('completedChapters', 0)}，未完成 {result.get('pendingChapters', 0)}{rate_str}"
    )


def _summarize_task_status(result: Dict[str, Any]) -> str:
    if not result.get("hasTask"):
        return "当前没有运行中或近期任务"
    st = result.get("status") or {}
    return f"任务状态：{st.get('status')}（进度 {st.get('progress', 0)}/{st.get('total', 0)}）"


def register_chaoxing_tools(registry: ToolRegistry) -> None:
    """Register all Chaoxing course/task/settings tools into the given registry."""
    specs = [
        ToolSpec(
            name="chaoxing_list_courses",
            label="获取学习通课程列表",
            description="获取当前已登录超星学习通账号的全部课程列表（含 courseId、课程名称、教师、是否已保存在默认选课中）。在查看课程、查章节或启动刷课前可调用此工具。",
            parameters={
                "type": "object",
                "properties": {},
                "required": [],
            },
            handler=_handle_list_courses,
            read_only=True,
            summarizer=lambda r: f"获取到 {r.get('count', 0)} 门课程",
        ),
        ToolSpec(
            name="chaoxing_get_course_chapters",
            label="查询课程章节进度",
            description="查询指定学习通课程的章节目录和学习完成进度（总章节数、已完成数、未完成章节列表、完成率与待完成任务点数）。",
            parameters={
                "type": "object",
                "properties": {
                    "course_id": {
                        "type": "string",
                        "description": "课程 ID（courseId），也可传入课程名称关键词自动匹配。",
                    },
                },
                "required": ["course_id"],
            },
            handler=_handle_get_course_chapters,
            read_only=True,
            summarizer=_summarize_course_chapters,
        ),
        ToolSpec(
            name="chaoxing_start_study",
            label="启动学习通自动刷课",
            description="启动超星学习通自动刷课任务（自动播放视频、完成文档阅读与章节测验）。同一账号同时只能运行一个任务。",
            parameters={
                "type": "object",
                "properties": {
                    "course_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "要学习的课程 ID 列表（也支持传课程名称关键词，会自动匹配为课程 ID）。",
                    },
                    "speed": {
                        "type": "number",
                        "description": "视频播放倍速，范围 1.0 到 2.0，默认沿用已保存配置。",
                    },
                    "jobs": {
                        "type": "integer",
                        "description": "并发任务数，范围 1 到 8，默认沿用已保存配置。",
                    },
                    "notopen_action": {
                        "type": "string",
                        "enum": ["retry", "continue"],
                        "description": "遇到未开放章节时的策略：retry（重试等待）或 continue（跳过继续）。",
                    },
                    "shutdown_on_complete": {
                        "type": "boolean",
                        "description": "任务全部完成后是否自动关机，默认 false（仅当用户明确要求自动关机时设为 true）。",
                    },
                    "include_homework": {
                        "type": "boolean",
                        "description": "是否同时自动完成课程中的独立作业，默认沿用已保存配置。",
                    },
                },
                "required": ["course_ids"],
            },
            handler=_handle_start_study,
            risk_level="confirm",
            approval_formatter=_approval_start_study,
            summarizer=lambda r: f"已启动刷课任务（{len(r.get('courseIds') or [])} 门课，{r.get('speed')}x）",
        ),
        ToolSpec(
            name="chaoxing_start_course_tool",
            label="启动学习通课程工具",
            description=(
                "启动学习通课程辅助工具任务：visits（刷学习次数）、catalog（扫描课程视频/阅读/下载资源清单）、"
                "homework_list（扫描独立作业列表）、homework（基于 homework_list 结果自动完成独立作业，高危需确认）、"
                "video_time（补音视频观看时长：支持 custom 自定义分钟数、full 按所选资源原片完整播放、full_course 一键强制刷满整门课全部音视频）、read_time（累计阅读时长）、download（基于 catalog 结果批量下载课件）。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "task_type": {
                        "type": "string",
                        "enum": ["visits", "catalog", "read_time", "homework_list", "homework", "video_time", "download"],
                        "description": "工具类型：visits / catalog / read_time / homework_list / homework / video_time / download。",
                    },
                    "course_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "课程 ID 或名称列表（除纯 urls 的 read_time 外均必填）。",
                    },
                    "count": {
                        "type": "integer",
                        "description": "visits 模式：提交学习次数（1-1000，默认 10）。",
                    },
                    "interval": {
                        "type": "number",
                        "description": "visits 模式：每次请求间隔秒数（1-3600，默认 30）。",
                    },
                    "purpose": {
                        "type": "string",
                        "enum": ["video_time", "read_time", "download"],
                        "description": "catalog 模式：要读取的资源类型。",
                    },
                    "source_task_id": {
                        "type": "string",
                        "description": "homework / video_time / download / 按资源 read_time 必填：已完成 catalog 或 homework_list 任务的 taskId。",
                    },
                    "resource_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "从 chaoxing_get_task_resources 获取的目标资源或作业 ID 列表。",
                    },
                    "submit_mode": {
                        "type": "string",
                        "enum": ["save", "submit"],
                        "description": "homework 模式提交策略：save（暂存草稿，默认）或 submit（直接交卷，仅用户明确要求时使用）。",
                    },
                    "download_dir": {
                        "type": "string",
                        "description": "download 模式可选自定义绝对保存目录路径。",
                    },
                    "urls": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "read_time 模式：学习通章节链接列表。",
                    },
                    "minutes": {
                        "type": "number",
                        "description": "read_time / video_time(custom) 模式：每项的目标分钟数（0.1-1440，默认 30）。",
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["custom", "full", "full_course"],
                        "description": "video_time 模式：custom（自定义分钟数，默认）、full（按所选音视频原片时长完整播放 1 遍）、full_course（一键强制刷满所选课程全部音视频，无需 catalog）。",
                    },
                    "speed": {
                        "type": "number",
                        "description": "video_time(full / full_course) 模式：播放倍速（1.0-2.0，默认 1.0）。",
                    },
                    "shutdown_on_complete": {
                        "type": "boolean",
                        "description": "完成后是否自动关机（catalog / homework_list 不生效）。",
                    },
                },
                "required": ["task_type"],
            },
            handler=_handle_start_course_tool,
            risk_level="confirm",
            approval_formatter=_approval_start_course_tool,
            summarizer=lambda r: f"已启动课程工具任务（{r.get('taskType')}）",
        ),
        ToolSpec(
            name="chaoxing_get_task_resources",
            label="读取扫描出的资源与作业清单",
            description="读取已完成的 catalog 或 homework_list 任务扫描出的课件/视频/独立作业清单（含 id、title、status、deadline、doable/watchable/downloadable），供后续 homework/video_time/download 使用。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "catalog 或 homework_list 任务 ID；不填则自动查询最近任务。",
                    },
                    "limit": {
                        "type": "integer",
                        "description": "返回条数上限（默认 30，最多 100）。",
                    },
                    "only_actionable": {
                        "type": "boolean",
                        "description": "是否仅返回当前可操作项（doable/watchable/downloadable/readable），默认 false。",
                    },
                },
                "required": [],
            },
            handler=_handle_get_task_resources,
            read_only=True,
            risk_level="read",
            summarizer=lambda r: f"读取到 {r.get('returnedCount', 0)}/{r.get('totalCount', 0)} 项资源/作业",
        ),
        ToolSpec(
            name="chaoxing_get_task_status",
            label="查询学习通任务状态",
            description="查询当前学习通后台任务的执行状态、课程/章节进度统计、正在播放的视频任务、最近任务历史以及最近执行日志。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "可选任务 ID；不填则自动查询当前运行中或最近一次任务。",
                    },
                    "log_limit": {
                        "type": "integer",
                        "description": "返回最近多少条日志（默认 15，最多 40）。",
                    },
                },
                "required": [],
            },
            handler=_handle_get_task_status,
            read_only=True,
            summarizer=_summarize_task_status,
        ),
        ToolSpec(
            name="chaoxing_stop_task",
            label="停止学习通任务",
            description="停止当前正在运行的学习通刷课或课程工具任务。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "可选任务 ID；不填则自动停止当前运行中的任务。",
                    },
                },
                "required": [],
            },
            handler=_handle_stop_task,
            risk_level="confirm",
            approval_formatter=_approval_stop_task,
            summarizer=lambda r: f"停止请求已提交（{r.get('state')}）",
        ),
        ToolSpec(
            name="chaoxing_resume_task",
            label="恢复中断的学习通任务",
            description="恢复上次因程序退出而中断（interrupted）的学习通刷课或课程工具任务。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "可选任务 ID；不填则自动尝试恢复最近一次可恢复任务。",
                    },
                },
                "required": [],
            },
            handler=_handle_resume_task,
            risk_level="confirm",
            approval_formatter=_approval_resume_task,
            summarizer=lambda r: f"任务恢复状态：{r.get('status')}（{r.get('taskId')}）",
        ),
        ToolSpec(
            name="chaoxing_cancel_shutdown",
            label="取消自动关机计划",
            description="取消当前任务已计划的完成后自动关机。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {
                        "type": "string",
                        "description": "可选任务 ID；不填则针对当前任务。",
                    },
                },
                "required": [],
            },
            handler=_handle_cancel_shutdown,
            summarizer=lambda _r: "已取消自动关机计划",
        ),
        ToolSpec(
            name="chaoxing_get_settings",
            label="读取学习通与题库设置",
            description="读取当前学习通刷课默认参数（倍速、并发数、未开放章节策略、已保存选课）以及 AI 题库协同引擎配置。",
            parameters={
                "type": "object",
                "properties": {},
                "required": [],
            },
            handler=_handle_get_settings,
            read_only=True,
            summarizer=lambda _r: "已读取学习通与 AI 配置",
        ),
        ToolSpec(
            name="chaoxing_update_settings",
            label="修改学习通与题库设置",
            description="修改并保存学习通默认刷课参数或 AI 题库协同策略（如开启/关闭刷课 AI 协同、调整查题优先级、倍速、并发数、联网搜题等）。",
            parameters={
                "type": "object",
                "properties": {
                    "speed": {"type": "number", "description": "默认视频倍速（1.0-2.0）"},
                    "jobs": {"type": "integer", "description": "默认并发数（1-8）"},
                    "notopen_action": {"type": "string", "enum": ["retry", "continue"]},
                    "include_homework": {"type": "boolean", "description": "默认刷课时是否同时自动完成独立作业"},
                    "ai_enabled": {"type": "boolean", "description": "刷课时是否启用 AI 题库协同"},
                    "ai_priority": {
                        "type": "string",
                        "enum": list(VALID_PRIORITIES),
                        "description": "查题优先级：local_ocs_ai / local_ai_ocs / local_ai_only / ocs_only",
                    },
                    "auto_save_to_bank": {"type": "boolean", "description": "新查到的答案是否自动入库"},
                    "enable_same_question_check": {"type": "boolean", "description": "是否开启 AI 同题语义判重"},
                    "enable_vision_for_images": {"type": "boolean", "description": "含图片题目时是否自动调用视觉模型"},
                    "batch_size": {"type": "integer", "description": "批量并发查题大小（1-20）"},
                    "search_enabled": {"type": "boolean", "description": "是否启用联网搜题增强"},
                },
                "required": [],
            },
            handler=_handle_update_settings,
            approval_formatter=_approval_update_settings,
            summarizer=lambda _r: "设置已更新并保存",
        ),
    ]
    is_android = os.environ.get("CHAOXING_ANDROID") == "1"
    for spec in specs:
        if is_android and spec.name == "chaoxing_cancel_shutdown":
            continue
        if is_android and isinstance(spec.parameters, dict):
            props = spec.parameters.get("properties")
            if isinstance(props, dict) and "shutdown_on_complete" in props:
                cleaned_props = {k: v for k, v in props.items() if k != "shutdown_on_complete"}
                spec = ToolSpec(
                    name=spec.name,
                    label=spec.label,
                    description=spec.description,
                    parameters={**spec.parameters, "properties": cleaned_props},
                    handler=spec.handler,
                    read_only=spec.read_only,
                    risk_level=spec.risk_level,
                    approval_formatter=spec.approval_formatter,
                    summarizer=spec.summarizer,
                )
        registry.register(spec)
