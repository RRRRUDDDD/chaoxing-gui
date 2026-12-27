"""Tool registration, argument coercion, and execution dispatch for AI Agent tools."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import threading
from typing import Any, Callable, Dict, FrozenSet, List, Literal, Optional, Tuple

from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.logger import logger
from api.privacy import redact


@dataclass
class ToolContext:
    """Shared runtime dependencies and per-run caches passed to tool handlers."""

    db: AIDB
    config_store: AIConfigStore
    engine: Any = None
    chaoxing_bridge: Any = None
    chaoxing_ctx: Optional[Dict[str, Any]] = None
    course_cache: Dict[str, List[Dict[str, Any]]] = field(default_factory=dict)
    cache_lock: Optional[threading.Lock] = None
    current_images: List[str] = field(default_factory=list)


ToolHandler = Callable[[Dict[str, Any], ToolContext], Tuple[Dict[str, Any], List[Dict[str, Any]]]]
ToolSummarizer = Callable[[Dict[str, Any]], str]
ToolRiskLevel = Literal["read", "write", "confirm"]
ToolApprovalFormatter = Callable[[Dict[str, Any], ToolContext], Optional[Dict[str, Any]]]


@dataclass(frozen=True)
class ToolSpec:
    """Single source of truth for an agent tool's schema, metadata, and handler."""

    name: str
    label: str
    description: str
    parameters: Dict[str, Any]
    handler: ToolHandler
    read_only: bool = False
    summarizer: Optional[ToolSummarizer] = None
    requires_search: bool = False
    risk_level: ToolRiskLevel = "write"
    approval_formatter: Optional[ToolApprovalFormatter] = None

    def to_openai_schema(self) -> Dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


def coerce_bool(value: Any) -> Optional[bool]:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes", "on", "是"):
            return True
        if low in ("false", "0", "no", "off", "否"):
            return False
    return None


def coerce_int(value: Any, default: Optional[int] = None) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return default


def coerce_float(value: Any, default: Optional[float] = None) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return default
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return default


def sanitize_args_for_trace(args: Dict[str, Any]) -> Dict[str, Any]:
    cleaned: Dict[str, Any] = {}
    for k, v in (args or {}).items():
        if str(k).lower() in ("password", "apikey", "api_key", "token", "secret"):
            continue
        if isinstance(v, str) and len(v) > 200:
            cleaned[k] = v[:200] + "…"
        else:
            cleaned[k] = v
    return cleaned


def canonical_call_key(name: str, args: Dict[str, Any]) -> str:
    try:
        serialized = json.dumps(args or {}, ensure_ascii=False, sort_keys=True)
    except Exception:
        serialized = str(args)
    return f"{name}:{serialized}"


class ToolRegistry:
    """Registry unifying tool declarations, schemas, metadata, summaries, and dispatch."""

    def __init__(self) -> None:
        self._specs: Dict[str, ToolSpec] = {}

    def register(self, spec: ToolSpec) -> ToolSpec:
        if spec.name in self._specs:
            raise ValueError(f"Duplicate agent tool registration: {spec.name}")
        self._specs[spec.name] = spec
        return spec

    def get(self, name: str) -> Optional[ToolSpec]:
        return self._specs.get(name)

    def names(self) -> List[str]:
        return list(self._specs.keys())

    def list_specs(self, *, search_enabled: bool = True) -> List[ToolSpec]:
        return [
            spec
            for spec in self._specs.values()
            if search_enabled or not spec.requires_search
        ]

    def build_schemas(self, *, search_enabled: bool = True) -> List[Dict[str, Any]]:
        return [spec.to_openai_schema() for spec in self.list_specs(search_enabled=search_enabled)]

    def tool_labels(self) -> Dict[str, str]:
        return {name: spec.label for name, spec in self._specs.items()}

    def read_only_tools(self) -> FrozenSet[str]:
        return frozenset(name for name, spec in self._specs.items() if spec.read_only)

    def summarize(self, name: str, result: Dict[str, Any]) -> str:
        if not result.get("ok"):
            return str(result.get("error") or "执行失败")[:120]
        spec = self._specs.get(name)
        if spec is not None and spec.summarizer is not None:
            return spec.summarizer(result)
        return "执行成功"

    def check_approval(
        self,
        name: str,
        arguments: Dict[str, Any],
        ctx: ToolContext,
        *,
        auto_approve_low_risk: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Return a human-readable approval request dict if this tool call requires confirmation."""
        spec = self._specs.get(name)
        if spec is None or spec.read_only:
            return None
        args = arguments if isinstance(arguments, dict) else {}
        summary: Optional[Dict[str, Any]] = None
        if spec.approval_formatter is not None:
            try:
                summary = spec.approval_formatter(args, ctx)
            except Exception as exc:
                logger.warning("Agent 工具 {} 风险评估异常，已按高危操作要求确认: {}", name, redact(exc))
                summary = {
                    "title": spec.label,
                    "risk": "high",
                    "details": ["风险评估异常，已按高危操作要求确认。"],
                }
        elif spec.risk_level == "confirm":
            summary = {
                "title": spec.label,
                "risk": "high",
                "details": [],
            }
        if not summary:
            return None
        risk = str(summary.get("risk") or "high").lower()
        if auto_approve_low_risk and risk == "medium":
            return None
        return {
            "toolName": name,
            "label": spec.label,
            "risk": risk,
            "title": str(summary.get("title") or spec.label),
            "details": list(summary.get("details") or []),
            "arguments": sanitize_args_for_trace(args),
        }

    def execute(
        self,
        name: str,
        arguments: Dict[str, Any],
        ctx: ToolContext,
    ) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
        """Execute one registered tool safely. Returns (tool_result_dict, ui_effects_list)."""
        args = arguments if isinstance(arguments, dict) else {}
        spec = self._specs.get(name)
        if spec is None:
            return {"ok": False, "error": f"未知工具: {name}"}, []
        try:
            return spec.handler(args, ctx)
        except Exception as exc:
            logger.warning("Agent 工具 {} 执行失败: {}", name, redact(exc))
            return {"ok": False, "error": redact(exc)}, []
