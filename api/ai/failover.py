"""Granular AI provider failover classification, cooldown tracking, and vision refusal memory.

Modelled after Lumi's multi-provider failover semantics:
- Auth / permission / not-found / quota errors (401/403/404) -> skip provider for rest of run.
- Rate-limit / payment / timeout / 5xx / network errors (429/402/408/5xx) -> cooldown (300s).
- Content-filter / safety moderation 400 -> fail over for current question ONLY (QuestionOnly).
- Ordinary 400 malformed request -> do not poison/cooldown the provider.
- Vision refusal (400/413/415/422 or vision-unsupported error) -> remember model refuses images
  for this run and fall back to OCR/transcription with per-URL caching.
"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from enum import Enum
import math
import re
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from api.logger import logger

DEFAULT_FAILOVER_COOLDOWN_S = 300.0
MAX_TRANSCRIPTION_CACHE_ENTRIES = 256

CONTENT_FILTER_RE = re.compile(
    r"data_inspection_failed|content[_ ]?filter|content_policy|sensitive|"
    r"inappropriate|risk|moderation|safety|敏感|违规|不安全|安全审核|内容审核",
    re.IGNORECASE,
)

VISION_REFUSAL_RE = re.compile(
    r"image_url|multimodal|unsupported content|\bvision\b|\bimage\b|"
    r"does not support image|cannot process image|not support(?:ed)?.*image|"
    r"不支持图片|不支持图像|不支持视觉|无法识别图片",
    re.IGNORECASE,
)

_PERMANENT_ERROR_CODES = frozenset({
    "invalid_api_key",
    "authentication_error",
    "invalid_x_api_key",
    "unauthorized",
    "permission_error",
    "model_not_found",
    "not_found_error",
    "deployment_not_found",
    "insufficient_quota",
    "quota_exceeded",
    "billing_hard_limit_reached",
    "insufficient_balance",
    "no_key",
})

_COOLDOWN_ERROR_CODES = frozenset({
    "rate_limit_error",
    "overloaded_error",
    "server_error",
    "stream_interrupted",
})


class FailoverAction(str, Enum):
    NONE = "none"
    QUESTION_ONLY = "question_only"
    COOLDOWN = "cooldown"
    SKIP_PERMANENT = "skip_permanent"


@dataclass(frozen=True)
class FailoverDecision:
    action: FailoverAction
    cooldown_seconds: float = 0.0
    reason: str = ""


def _extract_error_attrs(exc_or_status: Any, message: str = "", error_code: str = "") -> Tuple[Optional[int], str, str, Optional[bool]]:
    if isinstance(exc_or_status, BaseException):
        status = getattr(exc_or_status, "status_code", None)
        code = str(getattr(exc_or_status, "error_code", "") or error_code or "").strip().lower()
        msg = str(exc_or_status) or message
        retryable = getattr(exc_or_status, "retryable", None)
        return status, code, msg, retryable
    status = int(exc_or_status) if isinstance(exc_or_status, int) else None
    return status, str(error_code or "").strip().lower(), str(message or ""), None


def is_content_filter_error(
    status_code: Optional[int],
    message: str = "",
    error_code: str = "",
) -> bool:
    """Return True when a 400 error is caused by content-filter / safety moderation (not image refusal)."""
    code = str(error_code or "").strip().lower()
    combined = f"{code} {message or ''}"
    if code == "content_filter":
        return True
    if status_code != 400:
        return False
    return bool(CONTENT_FILTER_RE.search(combined)) and not bool(VISION_REFUSAL_RE.search(combined))


def is_vision_refusal_error(
    exc_or_status: Any,
    message: str = "",
    error_code: str = "",
) -> bool:
    """Return True when an error indicates the provider/model refused image input."""
    status, code, msg, _ = _extract_error_attrs(exc_or_status, message, error_code)
    if "已取消" in msg:
        return False
    if is_content_filter_error(status, msg, code):
        return False
    if status in (400, 413, 415, 422):
        return True
    return bool(VISION_REFUSAL_RE.search(f"{code} {msg}"))


def classify_failover(
    exc: BaseException,
    *,
    cooldown_seconds: float = DEFAULT_FAILOVER_COOLDOWN_S,
) -> FailoverDecision:
    """Classify an LLM call error into a granular multi-provider failover decision."""
    status, code, msg, retryable = _extract_error_attrs(exc)

    if "已取消" in msg:
        return FailoverDecision(FailoverAction.NONE, 0.0, "cancelled")

    if (
        status in (401, 403, 404)
        or code in _PERMANENT_ERROR_CODES
        or "未配置平台" in msg
        or "未填写 API Key" in msg
    ):
        return FailoverDecision(FailoverAction.SKIP_PERMANENT, math.inf, "auth_or_not_found")

    if is_content_filter_error(status, msg, code):
        return FailoverDecision(FailoverAction.QUESTION_ONLY, 0.0, "content_filter")

    if (
        status in (402, 408, 409, 429)
        or (status is not None and 500 <= status <= 599)
        or code in _COOLDOWN_ERROR_CODES
        or (status is None and retryable is True)
    ):
        return FailoverDecision(FailoverAction.COOLDOWN, max(0.0, float(cooldown_seconds)), "transient_or_rate_limit")

    return FailoverDecision(FailoverAction.NONE, 0.0, "client_error")


def provider_model_key(platform: Dict[str, Any], model: Dict[str, Any]) -> Tuple[str, str]:
    """Stable identity key for a (platform, model) pair."""
    pid = str(platform.get("id") or platform.get("baseUrl") or "").strip().lower()
    mid = str(model.get("id") or model.get("modelId") or "").strip().lower()
    return (pid, mid)


class ProviderFailoverState:
    """Thread-safe per-run provider health, vision refusal memory, and image transcription cache."""

    def __init__(
        self,
        *,
        cooldown_seconds: float = DEFAULT_FAILOVER_COOLDOWN_S,
        max_transcriptions: int = MAX_TRANSCRIPTION_CACHE_ENTRIES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._cooldown_seconds = max(0.0, float(cooldown_seconds))
        self._max_transcriptions = max(1, int(max_transcriptions))
        self._clock = clock
        self._lock = threading.Lock()
        self._down_until: Dict[Tuple[str, str], float] = {}
        self._vision_refused: set[Tuple[str, str]] = set()
        self._transcriptions: "OrderedDict[str, str]" = OrderedDict()

    def down_until(self, platform: Dict[str, Any], model: Dict[str, Any]) -> Optional[float]:
        key = provider_model_key(platform, model)
        with self._lock:
            return self._down_until.get(key)

    def is_down(self, platform: Dict[str, Any], model: Dict[str, Any]) -> bool:
        key = provider_model_key(platform, model)
        now = self._clock()
        with self._lock:
            until = self._down_until.get(key)
            if until is None:
                return False
            if math.isinf(until):
                return True
            if until > now:
                return True
            self._down_until.pop(key, None)
            return False

    def is_permanently_down(self, platform: Dict[str, Any], model: Dict[str, Any]) -> bool:
        key = provider_model_key(platform, model)
        with self._lock:
            until = self._down_until.get(key)
            return until is not None and math.isinf(until)

    def record_failure(
        self,
        platform: Dict[str, Any],
        model: Dict[str, Any],
        exc: BaseException,
    ) -> FailoverDecision:
        decision = classify_failover(exc, cooldown_seconds=self._cooldown_seconds)
        key = provider_model_key(platform, model)
        if decision.action == FailoverAction.SKIP_PERMANENT:
            with self._lock:
                self._down_until[key] = math.inf
            logger.warning(
                "AI 模型 {} ({}) 发生不可恢复错误（{}），本轮运行内将跳过",
                model.get("displayName") or key[1],
                platform.get("displayName") or key[0],
                decision.reason,
            )
        elif decision.action == FailoverAction.COOLDOWN:
            deadline = self._clock() + decision.cooldown_seconds
            with self._lock:
                prev = self._down_until.get(key, 0.0)
                if not math.isinf(prev) and deadline > prev:
                    self._down_until[key] = deadline
            logger.warning(
                "AI 模型 {} ({}) 触发暂时故障冷却 {:.0f}s（{}）",
                model.get("displayName") or key[1],
                platform.get("displayName") or key[0],
                decision.cooldown_seconds,
                decision.reason,
            )
        return decision

    def record_success(self, platform: Dict[str, Any], model: Dict[str, Any]) -> None:
        key = provider_model_key(platform, model)
        with self._lock:
            self._down_until.pop(key, None)

    def order_candidates(
        self,
        pairs: Iterable[Tuple[Dict[str, Any], Dict[str, Any]]],
    ) -> List[Tuple[Dict[str, Any], Dict[str, Any]]]:
        """Return pairs with healthy providers first and cooled-down/down providers last."""
        items = list(pairs)
        if len(items) <= 1:
            return items
        healthy: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
        cooled: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
        permanent: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
        for pair in items:
            plat, mod = pair
            if not self.is_down(plat, mod):
                healthy.append(pair)
            elif self.is_permanently_down(plat, mod):
                permanent.append(pair)
            else:
                cooled.append(pair)
        return healthy + cooled + permanent

    def select_active_candidates(
        self,
        pairs: Iterable[Tuple[Dict[str, Any], Dict[str, Any]]],
    ) -> List[Tuple[Dict[str, Any], Dict[str, Any]]]:
        """Return healthy candidates when available, falling back to all pairs if every provider is down."""
        items = list(pairs)
        if len(items) <= 1:
            return items
        healthy = [pair for pair in items if not self.is_down(pair[0], pair[1])]
        if healthy:
            return healthy
        # If every provider is currently marked down, try non-permanent (cooled) first, else all.
        cooled = [pair for pair in items if not self.is_permanently_down(pair[0], pair[1])]
        return cooled if cooled else items

    def mark_vision_refused(self, platform: Dict[str, Any], model: Dict[str, Any]) -> None:
        key = provider_model_key(platform, model)
        with self._lock:
            first_time = key not in self._vision_refused
            self._vision_refused.add(key)
        if first_time:
            logger.warning(
                "AI 视觉模型 {} ({}) 不支持图片输入，本轮运行内将自动回退为 OCR/文本转写",
                model.get("displayName") or key[1],
                platform.get("displayName") or key[0],
            )

    def is_vision_refused(self, platform: Dict[str, Any], model: Dict[str, Any]) -> bool:
        key = provider_model_key(platform, model)
        with self._lock:
            return key in self._vision_refused

    def get_transcription(self, cache_key: str) -> Optional[str]:
        if not cache_key:
            return None
        with self._lock:
            val = self._transcriptions.get(cache_key)
            if val is not None:
                self._transcriptions.move_to_end(cache_key)
            return val

    def set_transcription(self, cache_key: str, text: str) -> None:
        cleaned = str(text or "").strip()
        if not cache_key or not cleaned:
            return
        with self._lock:
            self._transcriptions[cache_key] = cleaned
            self._transcriptions.move_to_end(cache_key)
            while len(self._transcriptions) > self._max_transcriptions:
                self._transcriptions.popitem(last=False)

    def reset(self) -> None:
        with self._lock:
            self._down_until.clear()
            self._vision_refused.clear()
            self._transcriptions.clear()


__all__ = [
    "CONTENT_FILTER_RE",
    "DEFAULT_FAILOVER_COOLDOWN_S",
    "FailoverAction",
    "FailoverDecision",
    "ProviderFailoverState",
    "VISION_REFUSAL_RE",
    "classify_failover",
    "is_content_filter_error",
    "is_vision_refusal_error",
    "provider_model_key",
]
