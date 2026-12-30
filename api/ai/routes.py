"""Unified Flask Blueprint for all AI features (/api/ai/rpc)."""
from __future__ import annotations

import csv
from dataclasses import dataclass
import io
import json
import os
import re
from typing import Any, Callable, Dict, List, Optional

from urllib.parse import quote

from flask import Blueprint, Response, jsonify, request, stream_with_context

from api.ai.agent_runs import agent_run_manager
from api.ai.config import SEARCH_PROVIDERS_META, default_platforms
from api.ai.llm import (
    ModelCallError,
    is_local_platform,
    list_ollama_models,
    ollama_tags_url,
    test_model_connection,
    validate_llm_base_url,
)
from api.ai.local_models import scan_local_llm_services
from api.ai.rate_limit import default_rate_limiters
from api.ai.search import perform_web_search, reset_search_circuit_breaker
from api.ai.tools.loop import clear_native_tool_capability_cache
from api.ai.study_ai import (
    chat_with_tutor,
    check_practice_answer,
    explain_question_with_ai,
    generate_study_graph_with_ai,
)
from api.logger import logger
from api.privacy import redact


@dataclass(frozen=True)
class _RpcContext:
    db: Any
    cfg_store: Any
    engine: Any
    server: Any
    chaoxing_bridge: Any = None


RpcHandler = Callable[[_RpcContext, Dict[str, Any]], Any]


def _optional_int(value: Any) -> Optional[int]:
    if value is None or str(value) == "":
        return None
    return int(value)


_AGENT_IMAGE_DATA_URL_RE = re.compile(
    r"^data:image/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$",
    flags=re.I,
)
_MAX_AGENT_IMAGES = 3
_MAX_SINGLE_IMAGE_CHARS = 1_200_000
_MAX_TOTAL_IMAGES_CHARS = 2_800_000
_MAX_AGENT_MESSAGE_CHARS = 65_536
_MAX_IMPORT_CONTENT_CHARS = 4 * 1024 * 1024
_MAX_IMPORT_ITEMS = 5_000


def _validate_agent_images(raw_images: Any) -> List[str]:
    if raw_images is None:
        return []
    if not isinstance(raw_images, list):
        raise ValueError("images 参数必须为数组")
    if len(raw_images) > _MAX_AGENT_IMAGES:
        raise ValueError(f"单次最多支持上传 {_MAX_AGENT_IMAGES} 张图片")
    validated: List[str] = []
    total_chars = 0
    for item in raw_images:
        if not isinstance(item, str):
            raise ValueError("仅支持粘贴或上传 PNG/JPEG/WebP/GIF 格式的图片")
        cleaned = item.strip()
        match = _AGENT_IMAGE_DATA_URL_RE.match(cleaned)
        if not match:
            raise ValueError("仅支持粘贴或上传 PNG/JPEG/WebP/GIF 格式的 Base64 图片")
        subtype = match.group(1).lower()
        if subtype == "jpg":
            subtype = "jpeg"
        b64_body = re.sub(r"\s+", "", match.group(2))
        if not b64_body:
            raise ValueError("图片数据为空")
        normalized = f"data:image/{subtype};base64,{b64_body}"
        if len(normalized) > _MAX_SINGLE_IMAGE_CHARS:
            raise ValueError("单张图片过大，请压缩后再发送")
        total_chars += len(normalized)
        if total_chars > _MAX_TOTAL_IMAGES_CHARS:
            raise ValueError("图片总大小超过限制（约 2.5 MiB），请减少张数或压缩后再发送")
        validated.append(normalized)
    return validated


def _extract_agent_chat_kwargs(ctx: _RpcContext, params: Dict[str, Any]) -> Dict[str, Any]:
    """Shared parameter extraction for both synchronous `agent.chat` and async `agent.chat.start`."""
    raw_message = params.get("message")
    if raw_message is not None and not isinstance(raw_message, str):
        raise ValueError("message 参数必须为字符串")
    message = str(raw_message or "")
    if len(message) > _MAX_AGENT_MESSAGE_CHARS:
        raise ValueError(f"消息内容过长，最多支持 {_MAX_AGENT_MESSAGE_CHARS} 个字符")
    return {
        "session_id": str(params.get("sessionId") or ""),
        "message": message,
        "images": _validate_agent_images(params.get("images")),
        "include_bank": params.get("includeBank", True) is not False,
        "include_mistakes": bool(params.get("includeMistakes", False)),
        "subject_id": _optional_int(params.get("subjectId")),
        "enable_tools": params.get("enableTools", True) is not False,
        "model_id": str(params.get("modelId") or "").strip() or None,
        "regenerate": bool(params.get("regenerate", False)),
        "truncate_from_index": _optional_int(params.get("truncateFromIndex")),
        "auto_approve_low_risk": bool(params.get("autoApproveLowRisk", False)),
        "engine": ctx.engine,
        "chaoxing_bridge": ctx.chaoxing_bridge,
        "chaoxing_ctx": params.get("chaoxing") if isinstance(params.get("chaoxing"), dict) else None,
    }


def _validate_platforms_base_urls(raw_platforms: Any) -> None:
    if not isinstance(raw_platforms, list):
        return
    for platform in raw_platforms:
        if not isinstance(platform, dict):
            continue
        base_url = str(platform.get("baseUrl") or "").strip()
        if base_url:
            validate_llm_base_url(base_url, allow_local=is_local_platform(platform))


def _save_config(cfg_store, server, params: Dict[str, Any]) -> Dict[str, Any]:
    if "config" in params and isinstance(params["config"], dict):
        _validate_platforms_base_urls(params["config"].get("platforms"))
        saved = cfg_store.save(params["config"])
    else:
        _validate_platforms_base_urls(params.get("platforms"))
        saved = cfg_store.update(params)
    reset_search_circuit_breaker()
    clear_native_tool_capability_cache()
    default_rate_limiters.reset()
    # Sync local server state if enabled flag/port changed
    if os.environ.get("CHAOXING_ANDROID") == "1":
        cur = server.status()
        if cur["running"]:
            server.stop()
        return {
            "config": saved,
            "summary": cfg_store.summary_stats(),
            "server": server.status(),
        }
    desired_running = bool(saved["engine"].get("localServerEnabled", False))
    desired_port = int(saved["engine"].get("localServerPort", 3005))
    cur = server.status()
    if desired_running:
        if hasattr(server, "ensure_token"):
            server.ensure_token()
        if not cur["running"] or cur["port"] != desired_port:
            server.start(desired_port)
        saved = cfg_store.load()
    elif cur["running"]:
        server.stop()
    return {
        "config": saved,
        "summary": cfg_store.summary_stats(),
        "server": server.status(),
    }


def _toggle_server(cfg_store, server, params: Dict[str, Any]) -> Dict[str, Any]:
    enable = bool(params.get("enable"))
    if os.environ.get("CHAOXING_ANDROID") == "1":
        if enable:
            raise ValueError("Android 端不支持本地 OCS HTTP 题库服务")
        cfg_store.update({"engine": {"localServerEnabled": False}})
        return server.stop()
    port = params.get("port")
    patch: Dict[str, Any] = {"localServerEnabled": enable}
    if port is not None:
        patch["localServerPort"] = int(port)
    if "token" in params:
        token_val = str(params.get("token") or "").strip()
        if token_val or not enable:
            patch["localServerToken"] = token_val
    saved = cfg_store.update({"engine": patch})
    if enable:
        if hasattr(server, "ensure_token"):
            server.ensure_token()
        status = server.start(saved["engine"]["localServerPort"])
        if not status["running"]:
            cfg_store.update({"engine": {"localServerEnabled": False}})
    else:
        status = server.stop()
    return status


def _discover_platform_models(cfg_store, params: Dict[str, Any]) -> Dict[str, Any]:
    platform_id = str(params.get("platformId") or "ollama").strip()
    base_url = str(params.get("baseUrl") or "").strip()
    if not base_url:
        cfg = cfg_store.load()
        matched = next((p for p in cfg.get("platforms", []) if p.get("id") == platform_id), None)
        if matched:
            base_url = str(matched.get("baseUrl") or "").strip()
    if not base_url:
        raise ValueError("请先填写 Ollama 服务 Base URL")
    endpoint = ollama_tags_url(base_url)
    models = list_ollama_models(base_url, timeout=5)
    return {
        "platformId": platform_id,
        "endpoint": endpoint,
        "models": models,
    }


def _test_model(cfg_store, params: Dict[str, Any]) -> Dict[str, Any]:
    allow_local_override = bool(params.get("allowLocal", False))
    platform = params.get("platform")
    model = params.get("model")
    if isinstance(platform, dict) and isinstance(model, dict):
        base_url = str(platform.get("baseUrl") or "").strip()
        allow_local = allow_local_override or is_local_platform(platform)
        validate_llm_base_url(base_url, allow_local=allow_local)
        effective_platform = {**platform, "allowLocal": allow_local} if allow_local else platform
        return test_model_connection(effective_platform, model)
    model_id = str(params.get("modelId") or "").strip()
    pair = cfg_store.find_model(model_id)
    if not pair:
        raise ValueError("未找到指定模型，请先保存配置")
    plat, mod = pair
    base_url = str(plat.get("baseUrl") or "").strip()
    allow_local = allow_local_override or is_local_platform(plat)
    validate_llm_base_url(base_url, allow_local=allow_local)
    effective_platform = {**plat, "allowLocal": allow_local} if allow_local else plat
    return test_model_connection(effective_platform, mod)


def _test_search(cfg_store, params: Dict[str, Any]) -> Dict[str, Any]:
    cfg = cfg_store.load()
    search_cfg = dict(cfg["search"])
    if isinstance(params.get("search"), dict):
        search_cfg.update(params["search"])
    query = str(params.get("query") or "人工智能的定义").strip()
    return perform_web_search(query, search_cfg)


def _submit_practice(db, params: Dict[str, Any]) -> Dict[str, Any]:
    qid = int(params["questionId"])
    user_answer = str(params.get("userAnswer") or "")
    q = db.get_question(qid)
    if not q:
        raise ValueError("题目不存在")
    if "isCorrect" in params and isinstance(params["isCorrect"], bool):
        is_correct = params["isCorrect"]
    else:
        is_correct = check_practice_answer(q, user_answer)
    rec = db.record_practice(
        question_id=qid,
        user_answer=user_answer,
        is_correct=is_correct,
        note=str(params.get("note") or ""),
        source=str(params.get("source") or "practice"),
    )
    return {
        **rec,
        "correctAnswer": q["answer"],
        "explanation": q.get("explanation") or "",
    }


def _handle_query_run(ctx: _RpcContext, p: Dict[str, Any]) -> Dict[str, Any]:
    return ctx.engine.answer_question(
        {
            "title": p.get("title") or p.get("question") or "",
            "options": p.get("options") or "",
            "type": p.get("type") or "single",
            "images": p.get("images") if isinstance(p.get("images"), list) else [],
        },
        allow_local=p.get("allowLocal", True) is not False,
        allow_ai=p.get("allowAi", True) is not False,
        record_log=True,
        request_path="/test-query",
        request_method="POST",
    )


def _handle_questions_import(ctx: _RpcContext, p: Dict[str, Any]) -> Dict[str, Any]:
    fmt = str(p.get("format") or "json").strip().lower()
    raw_content = p.get("content")
    if raw_content is not None and not isinstance(raw_content, str):
        raise ValueError("导入内容必须为字符串")
    content = str(raw_content or "")
    if len(content) > _MAX_IMPORT_CONTENT_CHARS:
        raise ValueError(f"导入内容过大，最大支持 {_MAX_IMPORT_CONTENT_CHARS} 字符")
    if fmt == "json":
        try:
            parsed = json.loads(content)
        except json.JSONDecodeError as exc:
            raise ValueError(f"JSON 格式无效: {exc.msg}") from None
        if isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
            items_list = parsed["items"]
        elif isinstance(parsed, list):
            items_list = parsed
        else:
            raise ValueError("JSON 导入格式必须为数组或包含 items 数组的对象")
        if len(items_list) > _MAX_IMPORT_ITEMS:
            raise ValueError(f"单次最多导入 {_MAX_IMPORT_ITEMS} 道题目，当前包含 {len(items_list)} 条")
    elif fmt == "csv":
        row_count = 0
        for _row in csv.DictReader(io.StringIO(content)):
            row_count += 1
            if row_count > _MAX_IMPORT_ITEMS:
                raise ValueError(f"单次最多导入 {_MAX_IMPORT_ITEMS} 道题目")
    else:
        raise ValueError(f"不支持的导入格式: {fmt}")
    return ctx.db.import_questions(
        fmt=fmt,
        content=content,
        folder_id=int(p.get("folderId") or 0),
    )


def _handle_agent_session_get(ctx: _RpcContext, p: Dict[str, Any]) -> Dict[str, Any]:
    sid = str(p.get("id") or "").strip()
    if not sid:
        raise ValueError("缺少会话 id")
    sess = ctx.db.get_agent_session(sid)
    if not sess:
        raise ValueError("对话会话不存在")
    return sess


def _handle_agent_chat(ctx: _RpcContext, p: Dict[str, Any]) -> Dict[str, Any]:
    return chat_with_tutor(
        ctx.db,
        ctx.cfg_store,
        **_extract_agent_chat_kwargs(ctx, p),
        approval_gate=None,
    )


def _handle_agent_chat_start(ctx: _RpcContext, p: Dict[str, Any]) -> Dict[str, Any]:
    chat_kwargs = _extract_agent_chat_kwargs(ctx, p)
    return agent_run_manager.start_run(
        lambda on_event=None, cancel_event=None, approval_gate=None: chat_with_tutor(
            ctx.db,
            ctx.cfg_store,
            **chat_kwargs,
            on_event=on_event,
            cancel_event=cancel_event,
            approval_gate=approval_gate,
        )
    )


RPC_HANDLERS: Dict[str, RpcHandler] = {
    # Config & models
    "config.get": lambda c, _p: {
        "config": c.cfg_store.load(),
        "summary": c.cfg_store.summary_stats(),
        "searchProviders": SEARCH_PROVIDERS_META,
        "server": c.server.status(),
    },
    "config.save": lambda c, p: _save_config(c.cfg_store, c.server, p),
    "config.summary": lambda c, _p: {
        "summary": c.cfg_store.summary_stats(),
        "stats": c.db.get_stats(),
        "server": c.server.status(),
    },
    "presets.platforms": lambda _c, _p: {"platforms": default_platforms()},
    "platforms.discoverModels": lambda c, p: _discover_platform_models(c.cfg_store, p),
    "localModels.scan": lambda _c, p: scan_local_llm_services(
        host=p.get("host"),
        ports=p.get("ports"),
    ),
    "models.test": lambda c, p: _test_model(c.cfg_store, p),
    "search.test": lambda c, p: _test_search(c.cfg_store, p),

    # Local OCS HTTP server
    "server.status": lambda c, _p: c.server.status(),
    "server.toggle": lambda c, p: _toggle_server(c.cfg_store, c.server, p),

    # Query engine & logs & stats
    "query.run": _handle_query_run,
    "logs.list": lambda c, p: {"items": c.db.list_request_logs(limit=int(p.get("limit") or 80))},
    "logs.clear": lambda c, _p: {"deleted": c.db.clear_request_logs()},
    "stats.get": lambda c, _p: c.db.get_stats(),

    # Folders
    "folders.list": lambda c, _p: {"items": c.db.list_folders()},
    "folders.create": lambda c, p: c.db.create_folder(p.get("name", ""), int(p.get("parentId") or 0)),
    "folders.rename": lambda c, p: c.db.rename_folder(int(p["id"]), p.get("name", "")),
    "folders.move": lambda c, p: (c.db.move_folder(int(p["id"]), int(p.get("targetParentId") or 0)) or {"ok": True}),
    "folders.delete": lambda c, p: (
        c.db.delete_folder(int(p["id"]), delete_questions=bool(p.get("deleteQuestions", False))) or {"ok": True}
    ),
    "folders.clear": lambda c, p: {"deleted": c.db.clear_folder(int(p["id"]))},

    # Questions
    "questions.list": lambda c, p: c.db.list_questions(
        folder_id=p.get("folderId") if p.get("folderId") is not None else None,
        keyword=str(p.get("keyword") or ""),
        question_type=str(p.get("questionType") or ""),
        source=str(p.get("source") or "all"),
        pending_only=bool(p.get("pendingOnly", False)),
        page=int(p.get("page") or 1),
        page_size=int(p.get("pageSize") or 50),
    ),
    "questions.save": lambda c, p: c.db.save_question(p),
    "questions.delete": lambda c, p: {"deleted": c.db.delete_questions(p.get("ids") or [])},
    "questions.move": lambda c, p: {"moved": c.db.move_questions(p.get("ids") or [], int(p.get("targetFolderId") or 0))},
    "questions.correction": lambda c, p: c.db.set_pending_correction(
        int(p["id"]),
        bool(p.get("pending", False)),
        corrected_answer=p.get("answer"),
        explanation=p.get("explanation"),
    ),
    "questions.import": _handle_questions_import,
    "questions.export": lambda c, p: c.db.export_questions(
        fmt=str(p.get("format") or "json"),
        folder_id=p.get("folderId") if p.get("folderId") is not None else None,
    ),

    # Practice
    "practice.next": lambda c, p: {
        "items": c.db.list_practice_candidates(
            folder_id=p.get("folderId") if p.get("folderId") is not None else None,
            question_type=str(p.get("questionType") or ""),
            mode=str(p.get("mode") or "smart"),
            limit=int(p.get("limit") or 20),
        )
    },
    "practice.submit": lambda c, p: _submit_practice(c.db, p),
    "practice.explain": lambda c, p: explain_question_with_ai(
        c.db, c.cfg_store, int(p["questionId"]), str(p.get("userAnswer") or "")
    ),
    "practice.history": lambda c, p: c.db.list_practice_history(limit=int(p.get("limit") or 50)),

    # Study Knowledge Graph
    "study.subjects.list": lambda c, _p: {"items": c.db.list_subjects()},
    "study.subjects.save": lambda c, p: c.db.save_subject(
        name=str(p.get("name") or ""),
        description=str(p.get("description") or ""),
        subject_id=int(p["id"]) if p.get("id") is not None else None,
    ),
    "study.subjects.delete": lambda c, p: (c.db.delete_subject(int(p["id"])) or {"ok": True}),
    "study.graph.get": lambda c, p: c.db.get_study_graph(int(p["subjectId"])),
    "study.graph.node.save": lambda c, p: c.db.save_graph_node(p),
    "study.graph.node.delete": lambda c, p: (c.db.delete_graph_node(int(p["id"])) or {"ok": True}),
    "study.graph.edge.save": lambda c, p: c.db.save_graph_edge(
        int(p["subjectId"]), int(p["fromId"]), int(p["toId"]), str(p.get("relation") or "")
    ),
    "study.graph.edge.delete": lambda c, p: (c.db.delete_graph_edge(int(p["id"])) or {"ok": True}),
    "study.graph.link": lambda c, p: (
        c.db.link_question_node(int(p["questionId"]), int(p["nodeId"]), unlink=bool(p.get("unlink", False)))
        or {"ok": True}
    ),
    "study.graph.review": lambda c, p: c.db.review_graph_node(int(p["nodeId"]), str(p.get("quality") or "good")),
    "study.graph.generate": lambda c, p: generate_study_graph_with_ai(
        c.db,
        c.cfg_store,
        subject_id=int(p["subjectId"]),
        topic=str(p.get("topic") or ""),
        folder_id=_optional_int(p.get("folderId")),
    ),

    # AI Tutor Agent Chat
    "agent.sessions.list": lambda c, p: {
        "items": c.db.list_agent_sessions(include_messages=p.get("includeMessages", True) is not False)
    },
    "agent.sessions.get": _handle_agent_session_get,
    "agent.sessions.create": lambda c, p: c.db.create_agent_session(str(p.get("title") or "新对话")),
    "agent.sessions.rename": lambda c, p: c.db.rename_agent_session(str(p["id"]), str(p.get("title") or "")),
    "agent.sessions.deleteMessage": lambda c, p: c.db.delete_agent_message(str(p["id"]), int(p["index"])),
    "agent.sessions.clear": lambda c, p: c.db.clear_agent_session(str(p["id"])),
    "agent.sessions.delete": lambda c, p: (c.db.delete_agent_session(str(p["id"])) or {"ok": True}),
    "agent.chat": _handle_agent_chat,
    "agent.chat.start": _handle_agent_chat_start,
    "agent.chat.poll": lambda _c, p: agent_run_manager.poll_run(
        str(p.get("runId") or ""),
        content_offset=_optional_int(p.get("contentOffset")),
        reasoning_offset=_optional_int(p.get("reasoningOffset")),
    ),
    "agent.chat.approve": lambda _c, p: agent_run_manager.resolve_approval(
        str(p.get("runId") or ""),
        str(p.get("approvalId") or ""),
        bool(p.get("approved", False)),
    ),
    "agent.chat.cancel": lambda _c, p: agent_run_manager.cancel_run(str(p.get("runId") or "")),
}


def create_ai_blueprint(get_db, get_config, get_engine, get_server, get_chaoxing_bridge=None) -> Blueprint:
    bp = Blueprint("ai", __name__)

    @bp.route("/api/ai/rpc", methods=["POST"])
    def ai_rpc():
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify({"status": False, "msg": "请求体必须为 JSON 对象"}), 400
        action = str(body.get("action") or "").strip()
        params = body.get("params")
        if params is None:
            params = {}
        if not isinstance(params, dict):
            return jsonify({"status": False, "msg": "params 必须为 JSON 对象"}), 400

        handler = RPC_HANDLERS.get(action)
        if handler is None:
            return jsonify({"status": False, "msg": f"未知 AI 操作: {action}"}), 400
        ctx = _RpcContext(
            db=get_db(),
            cfg_store=get_config(),
            engine=get_engine(),
            server=get_server(),
            chaoxing_bridge=get_chaoxing_bridge() if callable(get_chaoxing_bridge) else None,
        )
        try:
            result = handler(ctx, params)
            return jsonify({"status": True, "data": result})
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except KeyError as exc:
            return jsonify({"status": False, "msg": f"缺少必要参数: {exc}"}), 400
        except Exception as exc:
            logger.error("AI RPC {} 执行异常: {}", action, redact(exc))
            return jsonify({"status": False, "msg": redact(exc)}), 500

    # Legacy REST compatibility endpoint (superseded by /api/ai/rpc platforms.discoverModels;
    # retained for existing test_ai_config coverage and exempted in desktop/tests/ipc-contract.test.mjs).
    @bp.route("/api/ai/platforms/discover-models", methods=["POST"])
    def ai_discover_platform_models():
        body = request.get_json(silent=True)
        if body is None:
            body = {}
        if not isinstance(body, dict):
            return jsonify({"status": False, "msg": "请求体必须为 JSON 对象"}), 400
        try:
            result = _discover_platform_models(get_config(), body)
            return jsonify({"status": True, "data": result})
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except ModelCallError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 502
        except Exception as exc:
            logger.error("发现平台本地模型异常: {}", redact(exc))
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @bp.route("/api/ai/questions/export", methods=["GET"])
    def ai_export_questions_stream():
        fmt = str(request.args.get("format") or "json").strip().lower()
        if fmt not in ("json", "csv"):
            return jsonify({"status": False, "msg": "format 仅支持 json 或 csv"}), 400
        raw_folder = request.args.get("folderId")
        try:
            folder_id = _optional_int(raw_folder)
        except ValueError:
            return jsonify({"status": False, "msg": "folderId 必须为整数"}), 400

        filename = f"ai-questions.{fmt}"
        mime = "text/csv; charset=utf-8" if fmt == "csv" else "application/json; charset=utf-8"
        db = get_db()

        def _generate():
            yield from db.iter_export_questions(fmt=fmt, folder_id=folder_id)

        resp = Response(stream_with_context(_generate()), mimetype=mime)
        encoded_name = quote(filename, safe="")
        resp.headers["Content-Disposition"] = (
            f"attachment; filename=\"{filename}\"; filename*=UTF-8''{encoded_name}"
        )
        resp.headers["Cache-Control"] = "no-store"
        return resp

    @bp.route("/api/ai/local-models/scan", methods=["POST"])
    def ai_scan_local_models():
        body = request.get_json(silent=True)
        if body is None:
            body = {}
        if not isinstance(body, dict):
            return jsonify({"status": False, "msg": "请求体必须为 JSON 对象"}), 400
        try:
            result = scan_local_llm_services(
                host=body.get("host"),
                ports=body.get("ports"),
            )
            return jsonify({"status": True, "data": result})
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error("扫描本地模型服务异常: {}", redact(exc))
            return jsonify({"status": False, "msg": redact(exc)}), 500

    return bp
