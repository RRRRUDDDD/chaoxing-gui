"""Material-aware question batching, batch LLM invocation, and single-question fallback."""
from __future__ import annotations

import inspect
import json
import re
import time
import uuid
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.ai.config import AIConfigStore
from api.ai.db import AIDB, normalize_question_text
from api.ai.failover import FailoverAction, ProviderFailoverState
from api.ai.llm import ModelCallError, ModelCallResult, call_model, effective_answer_text
from api.ai.prompts import (
    MAX_CORRECTION_RETRIES,
    TYPE_LABELS,
    build_batch_system_prompt,
    extract_batch_answers_from_output,
    extract_expected_blanks,
    extract_question_material,
    extract_retry_constraint,
    format_options_block,
    format_retry_constraint_hint,
    normalize_question_type,
    validate_question_answer,
)
from api.logger import logger
from api.privacy import redact
from api.question_images import download_image, png_data_url, validate_images

_IMG_SRC_RE = re.compile(r'<img[^>]*src=["\']([^"\']+)["\'][^>]*>', re.IGNORECASE)
MAX_BATCH_TIMEOUT_S = 120


def _fn_accepts_kwarg(fn: Callable[..., Any], kwarg: str) -> bool:
    if fn is call_model:
        return True
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == kwarg:
            return True
    return False


def compute_batch_timeout(base_timeout: int, item_count: int) -> int:
    """Scale batch LLM timeout with question count while capping at MAX_BATCH_TIMEOUT_S."""
    base = max(1, int(base_timeout))
    count = max(1, int(item_count))
    if count <= 1:
        return base
    return min(MAX_BATCH_TIMEOUT_S, max(base, base + 10 * (count - 1)))


def collect_question_images(q_info: Dict[str, Any]) -> List[str]:
    """Collect validated data-URL images from caller-provided images or Chaoxing img tags."""
    images: List[str] = []
    raw_images = q_info.get("images")
    if isinstance(raw_images, list) and raw_images:
        try:
            images.extend(validate_images([x for x in raw_images if isinstance(x, str) and x.startswith("data:image/")]))
        except ValueError as exc:
            logger.debug("AI 忽略无效图片列表: {}", redact(exc))

    urls: List[str] = []
    ctx = q_info.get("_image_context")
    if isinstance(ctx, dict) and isinstance(ctx.get("urls"), list):
        urls.extend(str(u) for u in ctx["urls"] if isinstance(u, str))
    if not urls:
        for field_val in (q_info.get("title"), format_options_block(q_info.get("options"))):
            if isinstance(field_val, str) and "<img" in field_val.lower():
                urls.extend(_IMG_SRC_RE.findall(field_val))

    seen = set()
    for url in urls:
        u = url.strip()
        if not u or u in seen or len(images) >= 6:
            continue
        seen.add(u)
        try:
            raw_bytes = download_image(u)
            images.append(png_data_url(raw_bytes))
        except Exception as exc:
            logger.debug("AI 下载题目图片跳过 ({}): {}", redact(u), redact(exc))
    return images


def question_has_images(q_info: Dict[str, Any]) -> bool:
    if not isinstance(q_info, dict):
        return False
    raw_images = q_info.get("images")
    if isinstance(raw_images, list) and any(isinstance(x, str) and x.startswith("data:image/") for x in raw_images):
        return True
    ctx = q_info.get("_image_context")
    if isinstance(ctx, dict) and isinstance(ctx.get("urls"), list) and any(str(u).strip() for u in ctx["urls"]):
        return True
    for field_val in (q_info.get("title"), format_options_block(q_info.get("options"))):
        if isinstance(field_val, str) and "<img" in field_val.lower():
            return True
    return False


def group_questions_for_batch(items: List[Dict[str, Any]], batch_size: int = 5) -> List[Dict[str, Any]]:
    """Group consecutive questions sharing the same material into size-bounded batches."""
    size = max(1, int(batch_size or 5))
    if not items:
        return []

    def _material_key(entry: Dict[str, Any]) -> Tuple[str, str]:
        mat = str(entry.get("material") or "").strip()
        norm = re.sub(r"\s+", " ", mat)
        return norm, mat

    batches: List[Dict[str, Any]] = []
    current_key: Optional[str] = None
    current_mat = ""
    current_group: List[Dict[str, Any]] = []

    def _flush() -> None:
        if not current_group:
            return
        for start in range(0, len(current_group), size):
            batches.append(
                {
                    "material": current_mat,
                    "items": current_group[start : start + size],
                }
            )

    for entry in items:
        norm_key, raw_mat = _material_key(entry)
        if current_group and norm_key != current_key:
            _flush()
            current_group = []
        current_key = norm_key
        current_mat = raw_mat
        current_group.append(entry)
    _flush()
    return batches


def solve_text_batch(
    batch: Dict[str, Any],
    platform: Dict[str, Any],
    model: Dict[str, Any],
    *,
    timeout: int,
    retry_count: int,
    max_batch_retries: int,
    cancel_check: Optional[Callable[[], bool]] = None,
    llm_caller: Callable[..., ModelCallResult] = call_model,
    error_out: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, str], List[Dict[str, Any]], Optional[ModelCallResult], str]:
    """Call the model for a pure-text batch with partial acceptance and targeted retries."""
    items = batch["items"]
    material = batch.get("material") or ""
    system_prompt = build_batch_system_prompt([item["qtype"] for item in items])

    used_ids = set()
    batch_id_map: Dict[str, Dict[str, Any]] = {}
    payload_questions: List[Dict[str, Any]] = []
    expected_ids: List[str] = []

    for idx, item in enumerate(items):
        raw_id = str(item["q_info"].get("id") or "").strip()
        bid = raw_id if (raw_id and raw_id not in used_ids) else f"q{idx + 1}"
        used_ids.add(bid)
        expected_ids.append(bid)
        batch_id_map[bid] = item

        q_entry: Dict[str, Any] = {
            "id": bid,
            "type": TYPE_LABELS.get(item["qtype"], "通用题"),
            "title": item["title"],
        }
        if item["options_text"]:
            q_entry["options"] = item["options_text"].splitlines()
        if item["qtype"] == "completion":
            blanks = extract_expected_blanks(item["q_info"])
            if blanks:
                q_entry["blank_count"] = blanks
        constraint_hint = format_retry_constraint_hint(extract_retry_constraint(item["q_info"]))
        if constraint_hint:
            q_entry["constraint"] = constraint_hint
        payload_questions.append(q_entry)

    user_payload: Dict[str, Any] = {}
    if material:
        user_payload["material"] = material
    user_payload["questions"] = payload_questions

    conv: List[Dict[str, Any]] = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
    ]

    max_retries = max(0, int(max_batch_retries))
    last_reason = ""
    last_res: Optional[ModelCallResult] = None
    accepted_by_bid: Dict[str, str] = {}

    def _build_outcome(err_msg: str) -> Tuple[Dict[str, str], List[Dict[str, Any]], Optional[ModelCallResult], str]:
        accepted_answers = {
            str(batch_id_map[bid]["index"]): accepted_by_bid[bid]
            for bid in expected_ids
            if bid in accepted_by_bid
        }
        failed_items = [batch_id_map[bid] for bid in expected_ids if bid not in accepted_by_bid]
        return accepted_answers, failed_items, last_res, err_msg

    for attempt in range(max_retries + 1):
        unresolved_ids = [eid for eid in expected_ids if eid not in accepted_by_bid]
        if not unresolved_ids:
            return _build_outcome("")
        if callable(cancel_check) and cancel_check():
            return _build_outcome("任务已取消")
        effective_timeout = compute_batch_timeout(timeout, len(unresolved_ids))
        call_kwargs: Dict[str, Any] = {
            "timeout": effective_timeout,
            "retry_count": retry_count,
        }
        if cancel_check is not None and _fn_accepts_kwarg(llm_caller, "cancel_check"):
            call_kwargs["cancel_check"] = cancel_check
        try:
            res = llm_caller(
                platform,
                model,
                conv,
                **call_kwargs,
            )
        except ModelCallError as exc:
            if error_out is not None:
                error_out["exception"] = exc
            return _build_outcome(redact(exc))
        except Exception as exc:
            if error_out is not None:
                error_out["exception"] = exc
            return _build_outcome(redact(exc))

        last_res = res
        raw_text = effective_answer_text(res)
        parsed_items, parse_err = extract_batch_answers_from_output(raw_text)
        errors: List[str] = []

        if parse_err or parsed_items is None:
            errors.append(parse_err or "返回内容解析失败")
        else:
            seen_round = set()
            for row in parsed_items:
                rid = row["id"]
                if rid not in batch_id_map:
                    errors.append(f"包含未知题号 id={rid}")
                    continue
                if rid in accepted_by_bid:
                    continue
                if rid in seen_round:
                    errors.append(f"题号 id={rid} 重复返回")
                    continue
                seen_round.add(rid)
                item = batch_id_map[rid]
                ok, reason = validate_question_answer(
                    row["answer"], item["q_info"], qtype=item["qtype"]
                )
                if ok:
                    accepted_by_bid[rid] = row["answer"]
                else:
                    errors.append(f"题号 {rid} 校验失败：{reason}")

            missing = [eid for eid in expected_ids if eid not in accepted_by_bid and eid not in seen_round]
            if missing:
                errors.append(f"缺少题号：{', '.join(missing)}")

        remaining_ids = [eid for eid in expected_ids if eid not in accepted_by_bid]
        if not remaining_ids:
            return _build_outcome("")

        last_reason = "；".join(errors) if errors else f"缺少题号：{', '.join(remaining_ids)}"
        if attempt < max_retries:
            logger.debug(
                "AI 批量答题批次存在未通过题号 {}，触发第 {}/{} 次重试 ({}): {}",
                remaining_ids,
                attempt + 1,
                max_retries,
                res.model_name,
                last_reason,
            )
            remaining_str = "、".join(remaining_ids)
            conv.append({"role": "assistant", "content": raw_text})
            conv.append(
                {
                    "role": "user",
                    "content": (
                        f"上次批量回答中以下题号未通过校验或缺失（{remaining_str}）：{last_reason}\n"
                        f'请仅修正并输出这些未通过的题号（{remaining_str}）的 JSON 数组：'
                        '[{"id":"...","answer":"..."}]，无需重复输出已通过校验的题号。'
                    ),
                }
            )

    return _build_outcome(f"批量答案校验失败: {last_reason}")


def _cancelled_result(q_info: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "ok": False,
        "id": str(q_info.get("id") or ""),
        "answer": "",
        "source": "cancelled",
        "error": "任务已取消",
        "durationMs": 0,
    }


def run_batch_answering(
    questions: List[Dict[str, Any]],
    *,
    db: AIDB,
    config_store: AIConfigStore,
    lookup_local_fn: Callable[..., Tuple[Optional[Dict[str, Any]], str]],
    answer_single_fn: Callable[..., Dict[str, Any]],
    batch_size: Optional[int] = None,
    allow_local: bool = True,
    allow_ai: bool = True,
    record_log: bool = True,
    request_path: str = "/chaoxing/study/batch",
    request_method: str = "INTERNAL",
    cancel_check: Optional[Callable[[], bool]] = None,
    auto_save: Optional[bool] = None,
    max_batch_retries: int = MAX_CORRECTION_RETRIES,
    llm_caller: Callable[..., ModelCallResult] = call_model,
    failover_state: Optional[ProviderFailoverState] = None,
) -> List[Dict[str, Any]]:
    """Answer a list of questions with material-aware batching and automatic single-question fallback."""
    if not questions:
        return []

    cfg = config_store.load()
    engine_cfg = cfg["engine"]
    should_auto_save = bool(engine_cfg.get("autoSaveToBank", True)) if auto_save is None else bool(auto_save)
    resolved_batch_size = max(
        1,
        min(20, int(batch_size if batch_size is not None else engine_cfg.get("batchSize", 5))),
    )
    timeout = int(engine_cfg.get("modelTimeout", 45))
    retry_count = int(engine_cfg.get("modelRetryCount", 2))
    enable_vision = bool(engine_cfg.get("enableVisionForImages", True))

    results: List[Optional[Dict[str, Any]]] = [None] * len(questions)
    pending_image: List[Dict[str, Any]] = []
    pending_text: List[Dict[str, Any]] = []

    def _cancelled() -> bool:
        return bool(callable(cancel_check) and cancel_check())

    def _call_single(q_info: Dict[str, Any]) -> Dict[str, Any]:
        single_kwargs: Dict[str, Any] = {
            "allow_local": False,
            "allow_ai": True,
            "record_log": record_log,
            "request_path": request_path,
            "request_method": request_method,
            "auto_save": should_auto_save,
        }
        if cancel_check is not None and _fn_accepts_kwarg(answer_single_fn, "cancel_check"):
            single_kwargs["cancel_check"] = cancel_check
        return answer_single_fn(q_info, **single_kwargs)

    # 1. Local SQLite lookup and partition image vs pure-text questions
    for idx, q_info in enumerate(questions):
        if _cancelled():
            results[idx] = _cancelled_result(q_info)
            continue

        title = normalize_question_text(str(q_info.get("title") or q_info.get("question") or "").strip())
        options_text = format_options_block(q_info.get("options"))
        qtype = normalize_question_type(q_info.get("type") or q_info.get("questionType"))

        if not title:
            results[idx] = {
                "ok": False,
                "id": str(q_info.get("id") or ""),
                "answer": "",
                "source": "error",
                "error": "题目内容为空",
                "durationMs": 0,
            }
            continue

        if allow_local:
            started = time.monotonic()
            lookup_kwargs: Dict[str, Any] = {"cfg": cfg, "allow_same_check": allow_ai}
            if cancel_check is not None and _fn_accepts_kwarg(lookup_local_fn, "cancel_check"):
                lookup_kwargs["cancel_check"] = cancel_check
            matched, local_status = lookup_local_fn(
                {"title": title, "options": options_text, "type": qtype},
                **lookup_kwargs,
            )
            if matched and matched.get("answer"):
                elapsed = int((time.monotonic() - started) * 1000)
                results[idx] = {
                    "ok": True,
                    "id": str(q_info.get("id") or ""),
                    "requestId": uuid.uuid4().hex[:12],
                    "answer": matched["answer"],
                    "source": "local_same" if local_status == "same_hit" else "local",
                    "localSearch": local_status,
                    "matchedQuestionId": matched["id"],
                    "modelName": matched.get("modelName") or "本地题库",
                    "durationMs": elapsed,
                }
                continue

        if not allow_ai:
            results[idx] = {
                "ok": False,
                "id": str(q_info.get("id") or ""),
                "answer": "",
                "source": "miss",
                "localSearch": "miss",
                "error": "本地题库未命中",
                "durationMs": 0,
            }
            continue

        entry = {
            "index": idx,
            "q_info": q_info,
            "title": title,
            "options_text": options_text,
            "qtype": qtype,
            "material": extract_question_material(q_info),
        }
        if enable_vision and question_has_images(q_info):
            pending_image.append(entry)
        else:
            pending_text.append(entry)

    # 2. Image questions stay on single-question vision pipeline
    for entry in pending_image:
        if _cancelled():
            results[entry["index"]] = _cancelled_result(entry["q_info"])
            continue
        res = _call_single(entry["q_info"])
        res.setdefault("id", str(entry["q_info"].get("id") or ""))
        results[entry["index"]] = res

    # 3. Material-aware batching for pure-text questions
    if pending_text:
        base_models = config_store.resolve_text_models(cfg)
        if not base_models:
            err = "未选择任何答题模型，请先在 AI 模型设置中配置 API Key 并勾选模型"
            for entry in pending_text:
                results[entry["index"]] = {
                    "ok": False,
                    "id": str(entry["q_info"].get("id") or ""),
                    "answer": "",
                    "source": "error",
                    "error": err,
                    "durationMs": 0,
                }
        else:
            batches = group_questions_for_batch(pending_text, batch_size=resolved_batch_size)
            for batch in batches:
                if _cancelled():
                    for entry in batch["items"]:
                        results[entry["index"]] = _cancelled_result(entry["q_info"])
                    continue

                if len(batch["items"]) == 1:
                    entry = batch["items"][0]
                    single_res = _call_single(entry["q_info"])
                    single_res.setdefault("id", str(entry["q_info"].get("id") or ""))
                    results[entry["index"]] = single_res
                    continue

                started = time.monotonic()
                candidates = (
                    failover_state.select_active_candidates(base_models)
                    if failover_state is not None and len(base_models) > 1
                    else [base_models[0]]
                )
                primary_plat, primary_model = candidates[0]
                accepted_answers: Dict[str, str] = {}
                failed_items: List[Dict[str, Any]] = list(batch["items"])
                batch_res: Optional[ModelCallResult] = None
                batch_err = ""

                for cand_idx, (cand_plat, cand_model) in enumerate(candidates):
                    primary_plat, primary_model = cand_plat, cand_model
                    err_info: Dict[str, Any] = {}
                    accepted_answers, failed_items, batch_res, batch_err = solve_text_batch(
                        batch,
                        cand_plat,
                        cand_model,
                        timeout=timeout,
                        retry_count=retry_count,
                        max_batch_retries=max_batch_retries,
                        cancel_check=cancel_check,
                        llm_caller=llm_caller,
                        error_out=err_info,
                    )
                    exc = err_info.get("exception")
                    if exc is None:
                        if failover_state is not None and accepted_answers:
                            failover_state.record_success(cand_plat, cand_model)
                        break
                    if failover_state is not None and not _cancelled():
                        decision = failover_state.record_failure(cand_plat, cand_model, exc)
                        if (
                            not accepted_answers
                            and cand_idx + 1 < len(candidates)
                            and decision.action in (
                                FailoverAction.SKIP_PERMANENT,
                                FailoverAction.COOLDOWN,
                                FailoverAction.QUESTION_ONLY,
                            )
                        ):
                            next_model = candidates[cand_idx + 1][1]
                            logger.warning(
                                "AI 批量答题模型 {} 出错（{}），自动切换至备用模型 {}",
                                cand_model.get("displayName"),
                                decision.reason,
                                next_model.get("displayName"),
                            )
                            continue
                    break
                elapsed = int((time.monotonic() - started) * 1000)

                if accepted_answers:
                    model_name = (
                        batch_res.model_name if batch_res else primary_model["displayName"]
                    ) or primary_model["displayName"]
                    batch_req_id = uuid.uuid4().hex[:12]
                    for entry in batch["items"]:
                        idx = entry["index"]
                        idx_key = str(idx)
                        if idx_key not in accepted_answers:
                            continue
                        ans = accepted_answers[idx_key]
                        if should_auto_save:
                            try:
                                db.upsert_cached_answer(
                                    question=entry["title"],
                                    options=entry["options_text"],
                                    question_type=entry["qtype"],
                                    answer=ans,
                                    model_name=model_name,
                                    folder_id=int(engine_cfg.get("defaultFolderId", 0)),
                                    is_ai=True,
                                )
                            except Exception as exc:
                                logger.warning("AI 批量答题写入本地题库失败: {}", redact(exc))
                        results[idx] = {
                            "ok": True,
                            "id": str(entry["q_info"].get("id") or ""),
                            "requestId": batch_req_id,
                            "answer": ans,
                            "source": "ai_batch",
                            "localSearch": "miss",
                            "modelName": model_name,
                            "durationMs": elapsed,
                        }
                    if record_log:
                        db.record_request_log(
                            request_id=batch_req_id,
                            method=request_method,
                            path=request_path,
                            status=200,
                            response_time_ms=elapsed,
                            request_body={
                                "batchSize": len(batch["items"]),
                                "hasMaterial": bool(batch.get("material")),
                            },
                            response_body={
                                "count": len(accepted_answers),
                                "fallbackCount": len(failed_items),
                                "source": "ai_batch",
                            },
                            local_search="miss",
                            model_name=model_name,
                        )

                if not failed_items:
                    continue

                # Only unresolved items fall back to single-question pipeline
                if accepted_answers:
                    logger.warning(
                        "AI 批量答题部分成功（已采纳 {} 题，{}），仅将剩余 {} 题降级为单题作答",
                        len(accepted_answers),
                        batch_err,
                        len(failed_items),
                    )
                else:
                    logger.warning(
                        "AI 批量答题批次失败（{}），自动降级为单题作答（共 {} 题）",
                        batch_err,
                        len(failed_items),
                    )
                for entry in failed_items:
                    if _cancelled():
                        results[entry["index"]] = _cancelled_result(entry["q_info"])
                        continue
                    single_res = _call_single(entry["q_info"])
                    single_res.setdefault("id", str(entry["q_info"].get("id") or ""))
                    results[entry["index"]] = single_res

    return [
        r
        if r is not None
        else {
            "ok": False,
            "id": str(questions[i].get("id") or ""),
            "answer": "",
            "source": "error",
            "error": "未获得结果",
            "durationMs": 0,
        }
        for i, r in enumerate(results)
    ]
