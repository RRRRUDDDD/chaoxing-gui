"""Multi-model concurrent execution, validation retries, summary synthesis, and majority voting."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import inspect
import re
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.ai.failover import ProviderFailoverState, is_vision_refusal_error
from api.ai.llm import ModelCallError, ModelCallResult, call_model, effective_answer_text
from api.ai.prompts import (
    MAX_CORRECTION_RETRIES,
    SYSTEM_RULES,
    build_summary_prompt,
    extract_answer_from_output,
    run_validator,
)
from api.logger import logger
from api.privacy import redact


def _accepts_kwarg(fn: Callable[..., Any], kwarg: str) -> bool:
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


def call_model_with_correction(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    messages: List[Dict[str, Any]],
    *,
    q_info: Dict[str, Any],
    validator: Callable[..., Any],
    timeout: int,
    retry_count: int,
    max_correction_retries: int = MAX_CORRECTION_RETRIES,
    cancel_check: Optional[Callable[[], bool]] = None,
    llm_caller: Callable[..., ModelCallResult] = call_model,
) -> Tuple[ModelCallResult, str, bool, str, int]:
    """Invoke a model and append up to `max_correction_retries` feedback turns on validation failure.

    Hard errors (HTTP 401/403/quota/network failures raised by `llm_caller`) propagate immediately
    without triggering format-correction retries.
    """
    conv = list(messages)
    max_corr = max(0, int(max_correction_retries))
    last_res: Optional[ModelCallResult] = None
    last_reason = ""

    for corr_attempt in range(max_corr + 1):
        if callable(cancel_check) and cancel_check():
            raise ModelCallError("任务已取消", retryable=False)
        call_kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "retry_count": retry_count,
        }
        if cancel_check is not None and _accepts_kwarg(llm_caller, "cancel_check"):
            call_kwargs["cancel_check"] = cancel_check
        res = llm_caller(
            platform,
            model,
            conv,
            **call_kwargs,
        )
        last_res = res
        raw_text = effective_answer_text(res)
        ans = extract_answer_from_output(raw_text)
        ok, reason = run_validator(validator, ans, q_info)
        if ok:
            return res, ans, True, "", corr_attempt

        last_reason = reason or "答案格式或选项匹配无效"
        if corr_attempt < max_corr:
            logger.debug(
                "AI 答题结果未通过校验，触发第 {}/{} 次纠偏重试 ({}): {}",
                corr_attempt + 1,
                max_corr,
                res.model_name,
                last_reason,
            )
            conv.append({"role": "assistant", "content": raw_text})
            conv.append(
                {
                    "role": "user",
                    "content": (
                        f"上次回答未通过校验：{last_reason}\n"
                        '请修正后仅输出一行有效 JSON：{"answer":"..."}'
                    ),
                }
            )

    assert last_res is not None
    return last_res, "", False, f"答案校验失败: {last_reason}", max_corr


def get_most_frequent_answer(answers: List[str]) -> str:
    stats: Dict[str, Tuple[int, int, str]] = {}
    for idx, ans in enumerate(answers):
        orig = str(ans or "").strip()
        key = re.sub(r"\s+", " ", orig).lower()
        if not key:
            continue
        if key in stats:
            cnt, first_idx, sample = stats[key]
            stats[key] = (cnt + 1, first_idx, sample)
        else:
            stats[key] = (1, idx, orig)
    if not stats:
        return ""
    best = max(stats.values(), key=lambda item: (item[0], -item[1]))
    return best[2]


def run_vision_model(
    vision_pair: Tuple[Dict[str, Any], Dict[str, Any]],
    messages: List[Dict[str, Any]],
    *,
    q_info: Dict[str, Any],
    validator: Callable[..., Any],
    timeout: int,
    retry_count: int,
    max_correction_retries: int = MAX_CORRECTION_RETRIES,
    cancel_check: Optional[Callable[[], bool]] = None,
    llm_caller: Callable[..., ModelCallResult] = call_model,
    failure_info: Optional[Dict[str, Any]] = None,
    failover_state: Optional[ProviderFailoverState] = None,
) -> Optional[Tuple[str, str, str, List[Dict[str, Any]]]]:
    """Try answering an image question with the configured vision model.

    Returns (answer, display_model_name, reasoning, model_responses) on success, else None.
    When `failure_info` is provided, populates failure `reason` ('validation_failed',
    'vision_refused', 'api_error', or 'cancelled'), `model_key` ((platform_id, model_id)),
    `vision_refused` (bool), and `error` on failure.
    """
    v_plat, v_model = vision_pair
    model_key = (v_plat["id"], v_model["id"])
    if callable(cancel_check) and cancel_check():
        if failure_info is not None:
            failure_info.update({
                "reason": "cancelled",
                "model_key": model_key,
                "vision_refused": False,
                "error": "任务已取消",
            })
        return None
    try:
        vres, answer, valid_ok, valid_err, corr_retries = call_model_with_correction(
            v_plat,
            v_model,
            messages,
            q_info=q_info,
            validator=validator,
            timeout=timeout,
            retry_count=retry_count,
            max_correction_retries=max_correction_retries,
            cancel_check=cancel_check,
            llm_caller=llm_caller,
        )
        if valid_ok and answer:
            if failover_state is not None:
                failover_state.record_success(v_plat, v_model)
            display_name = f"{vres.model_name} (视觉)"
            model_resp = [
                {
                    "modelId": vres.model_id,
                    "modelName": display_name,
                    "platformName": vres.platform_name,
                    "raw": vres.content,
                    "answer": answer,
                    "reasoning": vres.reasoning,
                    "durationMs": vres.duration_ms,
                    "success": True,
                    "correctionRetries": corr_retries,
                }
            ]
            return answer, display_name, vres.reasoning, model_resp
        if failure_info is not None:
            failure_info.update({
                "reason": "validation_failed",
                "model_key": model_key,
                "vision_refused": False,
                "error": valid_err or "答案校验失败",
            })
        logger.warning("AI 视觉模型回答未通过校验，回退文本模型: {}", valid_err)
    except Exception as exc:
        err_text = redact(exc)
        is_cancelled = bool(callable(cancel_check) and cancel_check())
        refused = False if is_cancelled else is_vision_refusal_error(exc)
        if failover_state is not None and not is_cancelled:
            if refused:
                failover_state.mark_vision_refused(v_plat, v_model)
            else:
                failover_state.record_failure(v_plat, v_model, exc)
        if failure_info is not None:
            failure_info.update({
                "reason": "cancelled" if is_cancelled else ("vision_refused" if refused else "api_error"),
                "model_key": model_key,
                "vision_refused": refused,
                "error": "任务已取消" if is_cancelled else err_text,
            })
        if not is_cancelled:
            logger.warning("AI 视觉模型直答失败，回退文本模型: {}", err_text)
    return None


def run_base_models(
    base_models: List[Tuple[Dict[str, Any], Dict[str, Any]]],
    base_messages: List[Dict[str, Any]],
    *,
    q_info: Dict[str, Any],
    validator: Callable[..., Any],
    timeout: int,
    retry_count: int,
    max_correction_retries: int = MAX_CORRECTION_RETRIES,
    cancel_check: Optional[Callable[[], bool]] = None,
    llm_caller: Callable[..., ModelCallResult] = call_model,
    failover_state: Optional[ProviderFailoverState] = None,
) -> List[Dict[str, Any]]:
    """Invoke one or more base text models (concurrently when >1) and collect normalized responses."""
    active_models = (
        failover_state.select_active_candidates(base_models)
        if failover_state is not None and len(base_models) > 1
        else list(base_models)
    )
    per_model_retry = retry_count if len(active_models) == 1 else min(1, retry_count)

    def _invoke_one(pair: Tuple[Dict[str, Any], Dict[str, Any]]) -> Dict[str, Any]:
        plat, mod = pair
        try:
            res, ans, valid_ok, valid_err, corr_retries = call_model_with_correction(
                plat,
                mod,
                base_messages,
                q_info=q_info,
                validator=validator,
                timeout=timeout,
                retry_count=per_model_retry,
                max_correction_retries=max_correction_retries,
                cancel_check=cancel_check,
                llm_caller=llm_caller,
            )
            if failover_state is not None:
                failover_state.record_success(plat, mod)
            return {
                "modelId": res.model_id,
                "modelName": res.model_name,
                "platformName": res.platform_name,
                "raw": res.content,
                "answer": ans if valid_ok else "",
                "reasoning": res.reasoning,
                "durationMs": res.duration_ms,
                "success": bool(valid_ok and ans),
                "error": "" if (valid_ok and ans) else (valid_err or "模型返回空答案"),
                "correctionRetries": corr_retries,
            }
        except Exception as exc:
            if failover_state is not None and not (callable(cancel_check) and cancel_check()):
                failover_state.record_failure(plat, mod, exc)
            return {
                "modelId": mod["id"],
                "modelName": mod["displayName"],
                "platformName": plat["displayName"],
                "raw": "",
                "answer": "",
                "reasoning": "",
                "durationMs": 0,
                "success": False,
                "error": redact(exc),
            }

    model_responses: List[Dict[str, Any]] = []
    if len(active_models) == 1:
        model_responses.append(_invoke_one(active_models[0]))
    else:
        pool = ThreadPoolExecutor(max_workers=min(5, len(active_models)))
        cancelled = False
        try:
            pending = [pool.submit(_invoke_one, pair) for pair in active_models]
            while pending:
                if callable(cancel_check) and cancel_check():
                    cancelled = True
                    break
                still_pending = []
                for fut in pending:
                    if fut.done():
                        model_responses.append(fut.result())
                    else:
                        still_pending.append(fut)
                if not still_pending:
                    break
                try:
                    still_pending[0].result(timeout=0.1)
                except FuturesTimeoutError:
                    pass
                pending = still_pending
        finally:
            if cancelled:
                pool.shutdown(wait=False, cancel_futures=True)
            else:
                pool.shutdown(wait=True)
    return model_responses


def synthesize_answers(
    successful: List[Dict[str, Any]],
    summary_models: List[Tuple[Dict[str, Any], Dict[str, Any]]],
    *,
    title: str,
    options_text: str,
    qtype: str,
    search_context: str,
    q_info: Dict[str, Any],
    validator: Callable[..., Any],
    timeout: int,
    max_correction_retries: int = MAX_CORRECTION_RETRIES,
    cancel_check: Optional[Callable[[], bool]] = None,
    llm_caller: Callable[..., ModelCallResult] = call_model,
    failover_state: Optional[ProviderFailoverState] = None,
) -> Tuple[str, str, str, Optional[Dict[str, Any]]]:
    """Synthesize final answer via summary tier model, falling back to majority vote.

    Returns (final_answer, final_model_name, final_reasoning, optional_summary_response_record).
    """
    final_answer = ""
    final_model_name = ""
    final_reasoning = ""
    summary_record: Optional[Dict[str, Any]] = None

    if summary_models and not (callable(cancel_check) and cancel_check()):
        candidates = (
            failover_state.select_active_candidates(summary_models)
            if failover_state is not None and len(summary_models) > 1
            else list(summary_models)
        )
        s_plat, s_model = candidates[0]
        summary_prompt = build_summary_prompt(
            title,
            options_text,
            qtype,
            successful,
            search_context=search_context,
        )
        try:
            sres, s_ans, s_ok, s_err, s_corr = call_model_with_correction(
                s_plat,
                s_model,
                [{"role": "system", "content": SYSTEM_RULES}, {"role": "user", "content": summary_prompt}],
                q_info=q_info,
                validator=validator,
                timeout=timeout,
                retry_count=1,
                max_correction_retries=max_correction_retries,
                cancel_check=cancel_check,
                llm_caller=llm_caller,
            )
            if failover_state is not None:
                failover_state.record_success(s_plat, s_model)
            summary_record = {
                "modelId": f"summary:{sres.model_id}",
                "modelName": f"总结复核: {sres.model_name}",
                "platformName": sres.platform_name,
                "raw": sres.content,
                "answer": s_ans if s_ok else "",
                "reasoning": sres.reasoning,
                "durationMs": sres.duration_ms,
                "success": bool(s_ok and s_ans),
                "isSummary": True,
                "error": "" if (s_ok and s_ans) else s_err,
                "correctionRetries": s_corr,
            }
            if s_ok and s_ans:
                final_answer = s_ans
                final_model_name = f"{sres.model_name} (总结复核)"
                final_reasoning = sres.reasoning
        except Exception as exc:
            if failover_state is not None and not (callable(cancel_check) and cancel_check()):
                failover_state.record_failure(s_plat, s_model, exc)
            logger.warning("AI 总结复核模型失败，回退基础模型多数投票: {}", redact(exc))
            summary_record = {
                "modelId": f"summary:{s_model['id']}",
                "modelName": f"总结复核: {s_model['displayName']}",
                "platformName": s_plat["displayName"],
                "raw": "",
                "answer": "",
                "reasoning": "",
                "durationMs": 0,
                "success": False,
                "isSummary": True,
                "error": redact(exc),
            }

    if not final_answer:
        if len(successful) == 1:
            final_answer = successful[0]["answer"]
            final_model_name = successful[0]["modelName"]
            final_reasoning = successful[0]["reasoning"]
        else:
            final_answer = get_most_frequent_answer([m["answer"] for m in successful])
            final_model_name = " / ".join(m["modelName"] for m in successful)
            final_reasoning = "\n\n".join(
                f"[{m['modelName']}]\n{m['reasoning']}" for m in successful if m.get("reasoning")
            )

    return final_answer, final_model_name, final_reasoning, summary_record
