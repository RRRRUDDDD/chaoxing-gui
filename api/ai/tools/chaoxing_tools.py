"""Chaoxing course, task, and settings tools for the AI Agent."""
from __future__ import annotations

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
from api.logger import logger
from api.privacy import redact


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

    spd = coerce_float(args.get("speed"))
    jobs_val = coerce_int(args.get("jobs"))
    shutdown_val = coerce_bool(args.get("shutdown_on_complete"))
    started = ctx.chaoxing_bridge.start_study(
        creds,
        course_ids=resolved_ids,
        speed=spd,
        jobs=jobs_val,
        notopen_action=args.get("notopen_action"),
        shutdown_on_complete=bool(shutdown_val) if shutdown_val is not None else False,
    )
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
    }, effects


def _handle_start_course_tool(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    creds, err = _require_bridge_and_creds(ctx)
    if err or creds is None:
        return {"ok": False, "error": err}, effects

    task_type = str(args.get("task_type") or "").strip()
    if task_type not in ("visits", "catalog", "read_time"):
        return {"ok": False, "error": "不支持的课程工具类型，仅支持 visits / catalog / read_time"}, effects

    tool_options: Dict[str, Any] = {}
    resolved_ids: List[str] = []
    if task_type == "visits":
        raw_ids = args.get("course_ids") or []
        if isinstance(raw_ids, str):
            raw_ids = [raw_ids]
        resolved_ids, _, r_err = _resolve_course_refs(
            raw_ids, creds, ctx.chaoxing_bridge, ctx.course_cache, cache_lock=ctx.cache_lock
        )
        if r_err:
            return {"ok": False, "error": r_err}, effects
        tool_options = {
            "count": coerce_int(args.get("count"), 10) or 10,
            "interval": coerce_float(args.get("interval"), 30.0) or 30.0,
        }
    elif task_type == "catalog":
        raw_ids = args.get("course_ids") or []
        if isinstance(raw_ids, str):
            raw_ids = [raw_ids]
        resolved_ids, _, r_err = _resolve_course_refs(
            raw_ids, creds, ctx.chaoxing_bridge, ctx.course_cache, cache_lock=ctx.cache_lock
        )
        if r_err:
            return {"ok": False, "error": r_err}, effects
        tool_options = {"purpose": str(args.get("purpose") or "download")}
    elif task_type == "read_time":
        urls = args.get("urls") or []
        if isinstance(urls, str):
            urls = [urls]
        if not isinstance(urls, list) or not urls:
            return {"ok": False, "error": "read_time 模式请提供至少一条章节链接 urls"}, effects
        tool_options = {
            "urls": [str(u).strip() for u in urls if str(u).strip()],
            "minutes": coerce_float(args.get("minutes"), 30.0) or 30.0,
        }

    shutdown_val = coerce_bool(args.get("shutdown_on_complete"))
    started = ctx.chaoxing_bridge.start_course_tool(
        creds,
        task_type=task_type,
        course_ids=resolved_ids,
        tool_options=tool_options,
        shutdown_on_complete=bool(shutdown_val) if shutdown_val is not None else False,
    )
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
    if engine_patch:
        ai_patch["engine"] = engine_patch
    search_enabled = coerce_bool(args.get("search_enabled"))
    if search_enabled is not None:
        ai_patch["search"] = {"enabled": search_enabled}

    if not web_patch and not ai_patch:
        return {"ok": False, "error": "未提供任何可修改的设置参数"}, effects

    updated_web = ctx.chaoxing_bridge.update_web_settings(web_patch) if web_patch else None
    updated_ai = ctx.config_store.update(ai_patch) if ai_patch else None
    if (
        updated_ai
        and hasattr(ctx.chaoxing_bridge, "sync_tiku_ai_settings")
        and ("enabled" in engine_patch or "priority" in engine_patch)
    ):
        ctx.chaoxing_bridge.sync_tiku_ai_settings(
            ai_enabled=updated_ai["engine"]["enabled"] if "enabled" in engine_patch else None,
            ai_priority=updated_ai["engine"]["priority"] if "priority" in engine_patch else None,
        )
    effects.append({"type": "config_changed"})
    return {
        "ok": True,
        "updatedChaoxing": web_patch,
        "updatedAI": ai_patch,
        "chaoxingDefaults": updated_web,
        "aiEngine": updated_ai["engine"] if updated_ai else None,
    }, effects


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
                },
                "required": ["course_ids"],
            },
            handler=_handle_start_study,
            summarizer=lambda r: f"已启动刷课任务（{len(r.get('courseIds') or [])} 门课，{r.get('speed')}x）",
        ),
        ToolSpec(
            name="chaoxing_start_course_tool",
            label="启动学习通课程工具",
            description="启动学习通课程辅助工具任务：visits（刷课程学习次数）、catalog（读取课程视频/阅读/下载资源清单）、read_time（按章节链接累计阅读时长）。",
            parameters={
                "type": "object",
                "properties": {
                    "task_type": {
                        "type": "string",
                        "enum": ["visits", "catalog", "read_time"],
                        "description": "工具类型：visits / catalog / read_time。",
                    },
                    "course_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "课程 ID 或名称列表（visits / catalog 必填）。",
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
                    "urls": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "read_time 模式：学习通章节链接列表。",
                    },
                    "minutes": {
                        "type": "number",
                        "description": "read_time 模式：每个链接目标阅读分钟数（0.1-1440，默认 30）。",
                    },
                    "shutdown_on_complete": {
                        "type": "boolean",
                        "description": "完成后是否自动关机（catalog 不生效）。",
                    },
                },
                "required": ["task_type"],
            },
            handler=_handle_start_course_tool,
            summarizer=lambda r: f"已启动课程工具任务（{r.get('taskType')}）",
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
                    "ai_enabled": {"type": "boolean", "description": "刷课时是否启用 AI 题库协同"},
                    "ai_priority": {
                        "type": "string",
                        "enum": list(VALID_PRIORITIES),
                        "description": "查题优先级：local_ocs_ai / local_ai_ocs / local_ai_only / ocs_only",
                    },
                    "auto_save_to_bank": {"type": "boolean", "description": "新查到的答案是否自动入库"},
                    "search_enabled": {"type": "boolean", "description": "是否启用联网搜题增强"},
                },
                "required": [],
            },
            handler=_handle_update_settings,
            summarizer=lambda _r: "设置已更新并保存",
        ),
    ]
    for spec in specs:
        registry.register(spec)
