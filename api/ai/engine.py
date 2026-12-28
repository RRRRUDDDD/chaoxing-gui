"""Core AI question-answering pipeline facade.

Orchestrates:
1. Local SQLite exact match & AI same-question deduplication check
2. Web search enhancement
3. Vision multimodal direct answering for image questions (api/question_images.py)
4. Multi-model concurrent base answering & summary synthesis (api/ai/voting.py)
5. Material-aware batch answering with single-question fallback (api/ai/batch_solver.py)
6. Auto-caching into SQLite + RequestLogs recording
"""
from __future__ import annotations

import base64
import hashlib
import inspect
import re
import time
import uuid
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.ai.batch_solver import (
    collect_question_images as _collect_question_images,
    group_questions_for_batch,
    question_has_images as _question_has_images,
    run_batch_answering,
    solve_text_batch,
)
from api.ai.config import AIConfigStore
from api.ai.db import AIDB, normalize_question_text
from api.ai.failover import ProviderFailoverState
from api.ai.llm import ModelCallResult, call_model, effective_answer_text
from api.ai.prompts import (
    MAX_CORRECTION_RETRIES,
    build_answer_messages,
    build_batch_system_prompt,
    build_question_prompt,
    build_same_question_prompt as _build_same_question_prompt,
    extract_answer_from_output,
    extract_batch_answers_from_output,
    extract_question_material,
    extract_retry_constraint,
    format_options_block,
    format_retry_constraint_hint,
    normalize_question_type,
    parse_same_question_result as _parse_same_question_result,
    strip_markdown_code_block,
    validate_question_answer,
)
from api.ai.search import perform_web_search
from api.ai.voting import (
    get_most_frequent_answer,
    run_base_models,
    run_vision_model,
    synthesize_answers,
)
from api.logger import logger
from api.ocr import ocr_image_to_text
from api.privacy import redact
from api.vision_ocr import is_vision_ocr_enabled, vision_ocr_result

_ENGINE_IMG_SRC_RE = re.compile(r'<img[^>]*src=["\']([^"\']+)["\'][^>]*>', re.IGNORECASE)
_DATA_IMAGE_B64_RE = re.compile(r'^data:image/[a-zA-Z0-9.+-]+;base64,(.+)$', re.S)


def _error_result(
    request_id: str,
    error: str,
    *,
    source: str = "error",
    duration_ms: int = 0,
    local_search: Optional[str] = None,
    model_responses: Optional[List[Dict[str, Any]]] = None,
    search_traces: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    res: Dict[str, Any] = {
        "ok": False,
        "requestId": request_id,
        "answer": "",
        "source": source,
        "error": error,
        "durationMs": duration_ms,
    }
    if local_search is not None:
        res["localSearch"] = local_search
    if model_responses is not None:
        res["modelResponses"] = model_responses
    if search_traces is not None:
        res["searchTraces"] = search_traces
    return res


def _caller_supports_cancel(fn: Callable[..., Any]) -> bool:
    if fn is call_model:
        return True
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == "cancel_check":
            return True
    return False


class AIEngine:
    def __init__(
        self,
        db: AIDB,
        config_store: AIConfigStore,
        *,
        failover_state: Optional[ProviderFailoverState] = None,
    ) -> None:
        self.db = db
        self.config_store = config_store
        self.failover_state = failover_state if failover_state is not None else ProviderFailoverState()

    def reset_run_state(self) -> None:
        """Clear per-run provider cooldowns, vision-refusal memory, and image transcription cache."""
        self.failover_state.reset()

    def _transcribe_question_images(
        self,
        q_info: Dict[str, Any],
        images: List[str],
    ) -> str:
        """Transcribe question images via OCR/vision-OCR with per-URL/per-image caching."""
        urls: List[str] = []
        ctx = q_info.get("_image_context")
        if isinstance(ctx, dict) and isinstance(ctx.get("urls"), list):
            urls.extend(str(u).strip() for u in ctx["urls"] if isinstance(u, str) and str(u).strip())
        if not urls:
            for field_val in (q_info.get("title"), format_options_block(q_info.get("options"))):
                if isinstance(field_val, str) and "<img" in field_val.lower():
                    urls.extend(u.strip() for u in _ENGINE_IMG_SRC_RE.findall(field_val) if u.strip())

        # Deduplicate URLs preserving order.
        unique_urls: List[str] = []
        seen_urls = set()
        for url in urls:
            if url not in seen_urls:
                seen_urls.add(url)
                unique_urls.append(url)

        transcriptions: List[str] = []
        if unique_urls:
            for idx, url in enumerate(unique_urls, start=1):
                cached = self.failover_state.get_transcription(url)
                if cached is not None:
                    transcriptions.append(f"【图片{idx}内容：{cached}】")
                    continue
                text = ""
                try:
                    text = (ocr_image_to_text(url) or "").strip()
                except Exception as exc:
                    logger.debug("视觉回退 OCR 识别 URL 图片失败: {}", redact(exc))
                if not text and idx - 1 < len(images) and is_vision_ocr_enabled():
                    text = self._ocr_data_url(images[idx - 1])
                if text:
                    self.failover_state.set_transcription(url, text)
                    transcriptions.append(f"【图片{idx}内容：{text}】")
        elif images:
            for idx, data_url in enumerate(images, start=1):
                cache_key = "data:" + hashlib.sha256(data_url.encode("utf-8")).hexdigest()
                cached = self.failover_state.get_transcription(cache_key)
                if cached is not None:
                    transcriptions.append(f"【图片{idx}内容：{cached}】")
                    continue
                text = self._ocr_data_url(data_url) if is_vision_ocr_enabled() else ""
                if text:
                    self.failover_state.set_transcription(cache_key, text)
                    transcriptions.append(f"【图片{idx}内容：{text}】")

        return "\n".join(transcriptions)

    @staticmethod
    def _ocr_data_url(data_url: str) -> str:
        match = _DATA_IMAGE_B64_RE.match(str(data_url or "").strip())
        if not match:
            return ""
        try:
            raw_bytes = base64.b64decode(match.group(1), validate=False)
            res = vision_ocr_result(raw_bytes)
            return (res.text or "").strip() if res.success else ""
        except Exception as exc:
            logger.debug("视觉回退 data URL OCR 识别失败: {}", redact(exc))
            return ""

    def _log_request(
        self,
        enabled: bool,
        *,
        request_id: str,
        method: str,
        path: str,
        status: int,
        elapsed_ms: int,
        req_snapshot: Dict[str, Any],
        response_body: Dict[str, Any],
        local_search: str,
        model_name: str = "",
        reasoning: str = "",
        search_traces: Optional[List[Dict[str, Any]]] = None,
        stage: str = "completed",
    ) -> None:
        if not enabled:
            return
        kwargs: Dict[str, Any] = {
            "request_id": request_id,
            "method": method,
            "path": path,
            "status": status,
            "response_time_ms": elapsed_ms,
            "request_body": req_snapshot,
            "response_body": response_body,
            "local_search": local_search,
        }
        if stage != "completed":
            kwargs["stage"] = stage
        if model_name:
            kwargs["model_name"] = model_name
        if reasoning:
            kwargs["reasoning"] = reasoning
        if search_traces is not None:
            kwargs["search_traces"] = search_traces
        self.db.record_request_log(**kwargs)

    def _auto_save_answer(
        self,
        *,
        enabled: bool,
        title: str,
        options_text: str,
        qtype: str,
        answer: str,
        model_name: str,
        folder_id: int,
    ) -> None:
        if not enabled or not answer:
            return
        try:
            self.db.upsert_cached_answer(
                question=title,
                options=options_text,
                question_type=qtype,
                answer=answer,
                model_name=model_name,
                folder_id=folder_id,
                is_ai=True,
            )
        except Exception as exc:
            logger.warning("AI 自动写入本地题库失败: {}", redact(exc))

    def lookup_local(
        self,
        q_info: Dict[str, Any],
        *,
        cfg: Optional[Dict[str, Any]] = None,
        allow_same_check: bool = True,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Tuple[Optional[Dict[str, Any]], str]:
        """Lookup local SQLite DB (exact match first, then optional AI same-question check)."""
        title = normalize_question_text(str(q_info.get("title") or q_info.get("question") or ""))
        options_text = format_options_block(q_info.get("options"))
        qtype = normalize_question_type(q_info.get("type") or q_info.get("questionType"))
        if not title:
            return None, "miss"

        exact = self.db.find_exact_local_match(title, options_text, qtype)
        if exact:
            return exact, "hit"

        if callable(cancel_check) and cancel_check():
            return None, "miss"

        config = cfg if cfg is not None else self.config_store.load()
        if not allow_same_check or not config["engine"].get("enableSameQuestionCheck", True):
            return None, "miss"

        candidates = self.db.find_similar_candidates(title, options_text, qtype, limit=5, min_ratio=0.58)
        if not candidates:
            return None, "miss"

        text_models = self.config_store.resolve_text_models(config)
        if not text_models:
            return None, "miss"

        active_text_models = self.failover_state.select_active_candidates(text_models)
        platform, model = active_text_models[0]
        prompt = _build_same_question_prompt(title, options_text, candidates)
        try:
            call_kwargs: Dict[str, Any] = {
                "timeout": min(30, int(config["engine"].get("modelTimeout", 45))),
                "retry_count": 0,
                "max_tokens": 256,
            }
            if cancel_check is not None and _caller_supports_cancel(call_model):
                call_kwargs["cancel_check"] = cancel_check
            res = call_model(
                platform,
                model,
                [{"role": "user", "content": prompt}],
                **call_kwargs,
            )
            same, matched_id = _parse_same_question_result(effective_answer_text(res))
            if same and matched_id is not None:
                for cand in candidates:
                    if int(cand["id"]) == matched_id:
                        return cand, "same_hit"
        except Exception as exc:
            logger.debug("AI 同题判重跳过: {}", redact(exc))
        return None, "miss"

    def answer_question(
        self,
        q_info: Dict[str, Any],
        *,
        allow_local: bool = True,
        allow_ai: bool = True,
        record_log: bool = True,
        request_path: str = "/query",
        request_method: str = "POST",
        validator: Optional[Callable[..., Any]] = None,
        max_correction_retries: int = MAX_CORRECTION_RETRIES,
        auto_save: Optional[bool] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        started = time.monotonic()
        request_id = uuid.uuid4().hex[:12]

        def _is_cancelled() -> bool:
            return bool(callable(cancel_check) and cancel_check())

        if _is_cancelled():
            return _error_result(request_id, "任务已取消", source="cancelled", duration_ms=0)

        cfg = self.config_store.load()
        engine_cfg = cfg["engine"]
        should_auto_save = bool(engine_cfg.get("autoSaveToBank", True)) if auto_save is None else bool(auto_save)
        default_folder_id = int(engine_cfg.get("defaultFolderId", 0))
        title = normalize_question_text(str(q_info.get("title") or q_info.get("question") or "").strip())
        options_text = format_options_block(q_info.get("options"))
        qtype = normalize_question_type(q_info.get("type") or q_info.get("questionType"))
        material_text = extract_question_material(q_info)
        constraint_hint = format_retry_constraint_hint(extract_retry_constraint(q_info))
        answer_validator = validator or (lambda ans, qi: validate_question_answer(ans, qi, qtype=qtype))
        req_snapshot = {"title": title, "options": options_text, "type": qtype}

        if not title:
            return _error_result(request_id, "题目内容为空")

        # 1. Local SQLite lookup (exact + optional AI same-question check)
        local_status = "miss"
        if allow_local:
            matched, local_status = self.lookup_local(
                {"title": title, "options": options_text, "type": qtype},
                cfg=cfg,
                allow_same_check=allow_ai,
                cancel_check=cancel_check,
            )
            if _is_cancelled():
                return _error_result(
                    request_id, "任务已取消", source="cancelled",
                    duration_ms=int((time.monotonic() - started) * 1000),
                )
            if matched and matched.get("answer"):
                elapsed = int((time.monotonic() - started) * 1000)
                source = "local_same" if local_status == "same_hit" else "local"
                model_name = matched.get("modelName") or "本地题库"
                self._log_request(
                    record_log,
                    request_id=request_id, method=request_method, path=request_path,
                    status=200, elapsed_ms=elapsed, req_snapshot=req_snapshot,
                    response_body={"answer": matched["answer"], "source": source},
                    local_search=local_status, model_name=model_name,
                )
                return {
                    "ok": True, "requestId": request_id, "answer": matched["answer"],
                    "source": source, "localSearch": local_status, "matchedQuestionId": matched["id"],
                    "modelName": model_name, "reasoning": "", "modelResponses": [],
                    "searchTraces": [], "durationMs": elapsed,
                }

        if not allow_ai:
            return _error_result(
                request_id, "本地题库未命中", source="miss",
                local_search=local_status, duration_ms=int((time.monotonic() - started) * 1000),
            )

        # 2. Collect question images & optional web search enhancement
        if _is_cancelled():
            return _error_result(
                request_id, "任务已取消", source="cancelled",
                local_search=local_status, duration_ms=int((time.monotonic() - started) * 1000),
            )
        images = _collect_question_images(q_info) if engine_cfg.get("enableVisionForImages", True) else []
        search_traces: List[Dict[str, Any]] = []
        search_context = ""
        if cfg["search"].get("enabled") and not _is_cancelled():
            trace = perform_web_search(f"{title} {options_text[:160]}".strip(), cfg["search"])
            search_traces.append(trace)
            if trace.get("status") == "success":
                search_context = trace.get("context") or ""

        if _is_cancelled():
            return _error_result(
                request_id, "任务已取消", source="cancelled",
                local_search=local_status, search_traces=search_traces,
                duration_ms=int((time.monotonic() - started) * 1000),
            )

        timeout = int(engine_cfg.get("modelTimeout", 45))
        retry_count = int(engine_cfg.get("modelRetryCount", 2))

        # 3. Vision direct answering if images exist and a vision model is available
        vision_failure_reason = ""
        vision_failed_model_key: Optional[Tuple[str, str]] = None
        vision_refused_fallback = False
        if images:
            vision_pair = self.config_store.resolve_vision_model(cfg)
            if vision_pair:
                v_plat, v_model = vision_pair
                if self.failover_state.is_vision_refused(v_plat, v_model):
                    vision_refused_fallback = True
                    vision_failure_reason = "vision_refused"
                    logger.debug(
                        "AI 视觉模型 {} 已记录不支持图片，直接回退 OCR/文本作答",
                        v_model.get("displayName") or v_model.get("id"),
                    )
                else:
                    v_msgs = build_answer_messages(
                        title, options_text, qtype,
                        search_context=search_context, images=images,
                        material=material_text, constraint_hint=constraint_hint,
                    )
                    vision_failure: Dict[str, Any] = {}
                    vision_out = run_vision_model(
                        vision_pair, v_msgs,
                        q_info=q_info, validator=answer_validator,
                        timeout=timeout, retry_count=retry_count,
                        max_correction_retries=max_correction_retries,
                        cancel_check=cancel_check,
                        llm_caller=call_model,
                        failure_info=vision_failure,
                        failover_state=self.failover_state,
                    )
                    if vision_out is not None:
                        answer, display_name, v_reasoning, model_resp = vision_out
                        elapsed = int((time.monotonic() - started) * 1000)
                        self._auto_save_answer(
                            enabled=should_auto_save, title=title, options_text=options_text, qtype=qtype,
                            answer=answer, model_name=display_name.removesuffix(" (视觉)"), folder_id=default_folder_id,
                        )
                        self._log_request(
                            record_log,
                            request_id=request_id, method=request_method, path=request_path,
                            status=200, elapsed_ms=elapsed, req_snapshot=req_snapshot,
                            response_body={"answer": answer, "source": "ai_vision", "models": model_resp},
                            local_search=local_status, model_name=display_name,
                            reasoning=v_reasoning, search_traces=search_traces,
                        )
                        return {
                            "ok": True, "requestId": request_id, "answer": answer,
                            "source": "ai_vision", "localSearch": local_status, "modelName": display_name,
                            "reasoning": v_reasoning, "modelResponses": model_resp,
                            "searchTraces": search_traces, "durationMs": elapsed,
                        }
                    vision_failure_reason = str(vision_failure.get("reason") or "")
                    if vision_failure_reason == "cancelled" or _is_cancelled():
                        return _error_result(
                            request_id, "任务已取消", source="cancelled",
                            local_search=local_status, search_traces=search_traces,
                            duration_ms=int((time.monotonic() - started) * 1000),
                        )
                    if vision_failure.get("vision_refused"):
                        vision_refused_fallback = True
                    raw_model_key = vision_failure.get("model_key")
                    if isinstance(raw_model_key, tuple) and len(raw_model_key) == 2:
                        vision_failed_model_key = raw_model_key

        effective_material = material_text
        if vision_refused_fallback and images:
            transcribed = self._transcribe_question_images(q_info, images)
            if transcribed:
                effective_material = (
                    f"{material_text}\n\n{transcribed}" if material_text else transcribed
                )

        # 4. Concurrent base text models
        base_models = self.config_store.resolve_text_models(cfg)
        if not base_models:
            elapsed = int((time.monotonic() - started) * 1000)
            err = "未选择任何答题模型，请先在 AI 模型设置中配置 API Key 并勾选模型"
            self._log_request(
                record_log,
                request_id=request_id, method=request_method, path=request_path,
                status=400, elapsed_ms=elapsed, req_snapshot=req_snapshot,
                response_body={"error": err}, local_search=local_status,
                search_traces=search_traces, stage="error",
            )
            return _error_result(
                request_id, err, local_search=local_status,
                model_responses=[], search_traces=search_traces, duration_ms=elapsed,
            )

        base_correction_retries = max_correction_retries
        if vision_failure_reason == "validation_failed" and vision_failed_model_key is not None:
            other_models = [
                pair for pair in base_models
                if (pair[0]["id"], pair[1]["id"]) != vision_failed_model_key
            ]
            if other_models:
                if len(other_models) < len(base_models):
                    logger.info(
                        "AI 视觉模型 {} 校验失败，文本回退排除同模型，改用其余 {} 个模型",
                        vision_failed_model_key[1],
                        len(other_models),
                    )
                base_models = other_models
            else:
                logger.info(
                    "AI 视觉模型 {} 校验失败且无其他文本模型，同模型无图降级仅尝试 1 次",
                    vision_failed_model_key[1],
                )
                base_correction_retries = 0

        base_messages = build_answer_messages(
            title, options_text, qtype,
            search_context=search_context, material=effective_material, constraint_hint=constraint_hint,
        )
        model_responses = run_base_models(
            base_models, base_messages,
            q_info=q_info, validator=answer_validator,
            timeout=timeout, retry_count=retry_count,
            max_correction_retries=base_correction_retries,
            cancel_check=cancel_check,
            llm_caller=call_model,
            failover_state=self.failover_state,
        )

        if _is_cancelled():
            return _error_result(
                request_id, "任务已取消", source="cancelled",
                local_search=local_status, model_responses=model_responses,
                search_traces=search_traces, duration_ms=int((time.monotonic() - started) * 1000),
            )

        successful = [m for m in model_responses if m["success"] and m["answer"]]
        if not successful:
            elapsed = int((time.monotonic() - started) * 1000)
            err = "; ".join(f"{m['modelName']}: {m['error']}" for m in model_responses) or "模型均未返回有效答案"
            self._log_request(
                record_log,
                request_id=request_id, method=request_method, path=request_path,
                status=502, elapsed_ms=elapsed, req_snapshot=req_snapshot,
                response_body={"error": err, "models": model_responses},
                local_search=local_status, search_traces=search_traces, stage="error",
            )
            return _error_result(
                request_id, err, local_search=local_status,
                model_responses=model_responses, search_traces=search_traces, duration_ms=elapsed,
            )

        # 5. Summary / review tier synthesis or majority vote
        summary_models = self.config_store.resolve_summary_models(cfg)
        final_answer, final_model_name, final_reasoning, summary_record = synthesize_answers(
            successful, summary_models,
            title=title, options_text=options_text, qtype=qtype,
            search_context=search_context, q_info=q_info, validator=answer_validator,
            timeout=timeout, max_correction_retries=max_correction_retries,
            cancel_check=cancel_check,
            llm_caller=call_model,
            failover_state=self.failover_state,
        )
        if _is_cancelled():
            return _error_result(
                request_id, "任务已取消", source="cancelled",
                local_search=local_status, model_responses=model_responses,
                search_traces=search_traces, duration_ms=int((time.monotonic() - started) * 1000),
            )
        if summary_record is not None:
            model_responses.append(summary_record)

        # 6. Auto-save answer & record request log
        self._auto_save_answer(
            enabled=should_auto_save, title=title, options_text=options_text, qtype=qtype,
            answer=final_answer, model_name=final_model_name, folder_id=default_folder_id,
        )
        elapsed = int((time.monotonic() - started) * 1000)
        self._log_request(
            record_log,
            request_id=request_id, method=request_method, path=request_path,
            status=200, elapsed_ms=elapsed, req_snapshot=req_snapshot,
            response_body={"answer": final_answer, "source": "ai", "models": model_responses},
            local_search=local_status, model_name=final_model_name,
            reasoning=final_reasoning, search_traces=search_traces,
        )
        return {
            "ok": True, "requestId": request_id, "answer": final_answer,
            "source": "ai", "localSearch": local_status, "modelName": final_model_name,
            "reasoning": final_reasoning, "modelResponses": model_responses,
            "searchTraces": search_traces, "durationMs": elapsed,
        }

    def _solve_text_batch(
        self,
        batch: Dict[str, Any],
        platform: Dict[str, Any],
        model: Dict[str, Any],
        *,
        timeout: int,
        retry_count: int,
        max_batch_retries: int,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Tuple[Dict[str, str], List[Dict[str, Any]], Optional[ModelCallResult], str]:
        return solve_text_batch(
            batch, platform, model,
            timeout=timeout, retry_count=retry_count,
            max_batch_retries=max_batch_retries, cancel_check=cancel_check,
            llm_caller=call_model,
        )

    def answer_questions_batch(
        self,
        questions: List[Dict[str, Any]],
        *,
        batch_size: Optional[int] = None,
        allow_local: bool = True,
        allow_ai: bool = True,
        record_log: bool = True,
        request_path: str = "/chaoxing/study/batch",
        request_method: str = "INTERNAL",
        cancel_check: Optional[Callable[[], bool]] = None,
        auto_save: Optional[bool] = None,
        max_batch_retries: int = MAX_CORRECTION_RETRIES,
    ) -> List[Dict[str, Any]]:
        """Answer a list of questions with material-aware batching and automatic single-question fallback."""
        return run_batch_answering(
            questions,
            db=self.db,
            config_store=self.config_store,
            lookup_local_fn=self.lookup_local,
            answer_single_fn=self.answer_question,
            batch_size=batch_size,
            allow_local=allow_local,
            allow_ai=allow_ai,
            record_log=record_log,
            request_path=request_path,
            request_method=request_method,
            cancel_check=cancel_check,
            auto_save=auto_save,
            max_batch_retries=max_batch_retries,
            llm_caller=call_model,
            failover_state=self.failover_state,
        )


__all__ = [
    "AIEngine",
    "MAX_CORRECTION_RETRIES",
    "build_answer_messages",
    "build_batch_system_prompt",
    "build_question_prompt",
    "call_model",
    "extract_answer_from_output",
    "extract_batch_answers_from_output",
    "extract_question_material",
    "extract_retry_constraint",
    "format_options_block",
    "format_retry_constraint_hint",
    "get_most_frequent_answer",
    "group_questions_for_batch",
    "normalize_question_type",
    "strip_markdown_code_block",
    "validate_question_answer",
    "_question_has_images",
]
