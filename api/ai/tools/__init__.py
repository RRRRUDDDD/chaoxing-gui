"""Modular AI Agent tool registry, domain tool suites, and execution loop."""
from __future__ import annotations

import threading
from typing import Any, Dict, List, Optional, Tuple

from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.tools.loop import (
    MAX_AGENT_STEPS,
    MAX_TOOLS_PER_STEP,
    AgentRunCancelled,
    create_default_registry,
    extract_react_tool_calls,
    get_default_registry,
    run_agent_loop,
    strip_react_tool_tags,
)
from api.ai.tools.registry import (
    ToolContext,
    ToolRegistry,
    ToolSpec,
    canonical_call_key,
    sanitize_args_for_trace,
)

DEFAULT_REGISTRY = get_default_registry()
TOOL_LABELS = DEFAULT_REGISTRY.tool_labels()
READ_ONLY_TOOLS = DEFAULT_REGISTRY.read_only_tools()


def build_agent_tools(*, search_enabled: bool = True) -> List[Dict[str, Any]]:
    return DEFAULT_REGISTRY.build_schemas(search_enabled=search_enabled)


def execute_agent_tool(
    name: str,
    arguments: Dict[str, Any],
    *,
    db: AIDB,
    config_store: AIConfigStore,
    engine: Any = None,
    chaoxing_bridge: Any = None,
    chaoxing_ctx: Optional[Dict[str, Any]] = None,
    course_cache: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    cache_lock: Optional[threading.Lock] = None,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    ctx = ToolContext(
        db=db,
        config_store=config_store,
        engine=engine,
        chaoxing_bridge=chaoxing_bridge,
        chaoxing_ctx=chaoxing_ctx,
        course_cache=course_cache if course_cache is not None else {},
        cache_lock=cache_lock,
    )
    return DEFAULT_REGISTRY.execute(name, arguments, ctx)


def summarize_tool_result(name: str, result: Dict[str, Any]) -> str:
    return DEFAULT_REGISTRY.summarize(name, result)


__all__ = [
    "AgentRunCancelled",
    "DEFAULT_REGISTRY",
    "MAX_AGENT_STEPS",
    "MAX_TOOLS_PER_STEP",
    "READ_ONLY_TOOLS",
    "TOOL_LABELS",
    "ToolContext",
    "ToolRegistry",
    "ToolSpec",
    "build_agent_tools",
    "canonical_call_key",
    "create_default_registry",
    "execute_agent_tool",
    "extract_react_tool_calls",
    "get_default_registry",
    "run_agent_loop",
    "sanitize_args_for_trace",
    "strip_react_tool_tags",
    "summarize_tool_result",
]
