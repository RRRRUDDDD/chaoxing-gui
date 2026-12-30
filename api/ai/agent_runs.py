"""In-memory background run manager for live Agent streaming, approval & cancellation over RPC."""
from __future__ import annotations

from contextvars import copy_context
import inspect
import threading
import time
import uuid
from typing import Any, Callable, Dict, List, Optional

from api.logger import logger
from api.privacy import redact
from api.ai.agent_tools import MAX_AGENT_STEPS, AgentRunCancelled

_RUN_TTL_S = 600.0
_MAX_RUNS = 60
_MAX_CONCURRENT_RUNS = 8
_MAX_RUNNING_TTL_S = 900.0
_DEFAULT_APPROVAL_TIMEOUT_S = 120.0


def _accepts_kwarg(fn: Callable[..., Any], kwarg: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == kwarg:
            return True
    return False


class _AgentRunState:
    def __init__(self, run_id: str, *, approval_timeout: float = _DEFAULT_APPROVAL_TIMEOUT_S) -> None:
        self.run_id = run_id
        self.status = "running"
        self.phase = "thinking"
        self.step = 1
        self.max_steps = MAX_AGENT_STEPS
        self.active_tools: List[Dict[str, Any]] = []
        self.tool_calls: List[Dict[str, Any]] = []
        self.stream_content: str = ""
        self.stream_reasoning: str = ""
        self.stream_seq: int = 0
        self.pending_approval: Optional[Dict[str, Any]] = None
        self._approval_event: Optional[threading.Event] = None
        self._approval_id: Optional[str] = None
        self._approval_decision: Optional[bool] = None
        self._approval_timeout = max(0.05, float(approval_timeout))
        self.result: Optional[Dict[str, Any]] = None
        self.error: str = ""
        self.started_at = time.monotonic()
        self.finished_at: Optional[float] = None
        self.cancel_event = threading.Event()
        self.lock = threading.Lock()

    def on_event(self, event: Dict[str, Any]) -> None:
        etype = event.get("type")
        with self.lock:
            if etype == "step_start":
                self.step = int(event.get("step") or self.step)
                self.max_steps = int(event.get("maxSteps") or self.max_steps)
                self.phase = str(event.get("phase") or "thinking")
                if self.stream_content:
                    self.stream_content = ""
                    self.stream_seq += 1
            elif etype == "text_delta":
                delta = str(event.get("delta") or "")
                if delta:
                    self.stream_content += delta
                    self.stream_seq += 1
                    if self.phase in ("thinking", "summarizing"):
                        self.phase = "streaming"
            elif etype == "reasoning_delta":
                delta = str(event.get("delta") or "")
                if delta:
                    self.stream_reasoning += delta
                    self.stream_seq += 1
            elif etype == "stream_reset":
                changed = False
                if self.stream_content:
                    self.stream_content = ""
                    changed = True
                if event.get("resetReasoning") and self.stream_reasoning:
                    self.stream_reasoning = ""
                    changed = True
                if changed:
                    self.stream_seq += 1
            elif etype == "tool_start":
                self.phase = "running_tools"
                tid = str(event.get("id") or "")
                if not any(t.get("id") == tid for t in self.active_tools):
                    self.active_tools.append({
                        "id": tid,
                        "name": str(event.get("name") or ""),
                        "label": str(event.get("label") or event.get("name") or ""),
                        "arguments": event.get("arguments") or {},
                    })
            elif etype == "tool_done":
                trace = event.get("trace")
                if isinstance(trace, dict):
                    tid = str(trace.get("id") or "")
                    self.active_tools = [t for t in self.active_tools if t.get("id") != tid]
                    self.tool_calls.append(trace)
                if not self.active_tools and self.phase != "waiting_approval":
                    self.phase = "thinking"
            elif etype == "cancelled":
                self.active_tools = []
                self.pending_approval = None
                self.status = "cancelled"
                self.phase = "cancelled"

    def request_approval(self, summary: Dict[str, Any]) -> bool:
        if self.cancel_event.is_set():
            return False
        approval_id = uuid.uuid4().hex[:12]
        ev = threading.Event()
        with self.lock:
            self._approval_id = approval_id
            self._approval_event = ev
            self._approval_decision = None
            self.phase = "waiting_approval"
            self.pending_approval = {
                **summary,
                "approvalId": approval_id,
                "timeoutSec": int(round(self._approval_timeout)),
            }

        deadline = time.monotonic() + self._approval_timeout
        while True:
            if self.cancel_event.is_set():
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if ev.wait(timeout=min(0.1, remaining)):
                break

        with self.lock:
            approved = bool(self._approval_decision) and not self.cancel_event.is_set()
            self.pending_approval = None
            self._approval_event = None
            self._approval_id = None
            self._approval_decision = None
            if not self.cancel_event.is_set():
                self.phase = "running_tools" if approved else "thinking"
        return approved

    def resolve_approval(self, approval_id: str, approved: bool) -> Dict[str, Any]:
        aid = str(approval_id or "").strip()
        with self.lock:
            if not aid or self._approval_id != aid or self._approval_event is None:
                raise ValueError("待确认操作不存在或已过期")
            self._approval_decision = bool(approved)
            ev = self._approval_event
        ev.set()
        return self.snapshot()

    def snapshot(
        self,
        *,
        content_offset: Optional[int] = None,
        reasoning_offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        with self.lock:
            end_ts = self.finished_at if self.finished_at is not None else time.monotonic()
            elapsed_ms = max(0, int((end_ts - self.started_at) * 1000))
            payload: Dict[str, Any] = {
                "runId": self.run_id,
                "status": self.status,
                "phase": self.phase,
                "step": self.step,
                "maxSteps": self.max_steps,
                "activeTools": list(self.active_tools),
                "toolCalls": list(self.tool_calls),
                "elapsedMs": elapsed_ms,
                "streamSeq": self.stream_seq,
            }
            if content_offset is None:
                payload["streamContent"] = self.stream_content
            else:
                off = max(0, int(content_offset))
                if off > len(self.stream_content):
                    payload["streamContentReset"] = True
                    payload["streamContentDelta"] = self.stream_content
                else:
                    payload["streamContentReset"] = False
                    payload["streamContentDelta"] = self.stream_content[off:]
                payload["streamContentLength"] = len(self.stream_content)

            if reasoning_offset is None:
                payload["streamReasoning"] = self.stream_reasoning
            else:
                off_r = max(0, int(reasoning_offset))
                if off_r > len(self.stream_reasoning):
                    payload["streamReasoningReset"] = True
                    payload["streamReasoningDelta"] = self.stream_reasoning
                else:
                    payload["streamReasoningReset"] = False
                    payload["streamReasoningDelta"] = self.stream_reasoning[off_r:]
                payload["streamReasoningLength"] = len(self.stream_reasoning)

            if self.pending_approval is not None:
                payload["pendingApproval"] = dict(self.pending_approval)
            if self.result is not None:
                payload["result"] = self.result
            if self.error:
                payload["error"] = self.error
            return payload


class AgentRunManager:
    def __init__(
        self,
        *,
        approval_timeout: float = _DEFAULT_APPROVAL_TIMEOUT_S,
        max_concurrent_runs: int = _MAX_CONCURRENT_RUNS,
        max_running_ttl: float = _MAX_RUNNING_TTL_S,
    ) -> None:
        self._lock = threading.Lock()
        self._runs: Dict[str, _AgentRunState] = {}
        self._approval_timeout = approval_timeout
        self._max_concurrent_runs = max(1, int(max_concurrent_runs))
        self._max_running_ttl = max(0.05, float(max_running_ttl))

    def _reap_stale_running_locked(self, now: float) -> List[threading.Event]:
        events_to_wake: List[threading.Event] = []
        for state in self._runs.values():
            ev_to_wake: Optional[threading.Event] = None
            with state.lock:
                if state.status == "running" and (now - state.started_at) > self._max_running_ttl:
                    state.cancel_event.set()
                    state.status = "error"
                    state.phase = "error"
                    state.error = "Agent 执行超时，系统已自动终止挂起任务"
                    state.active_tools = []
                    state.pending_approval = None
                    state.finished_at = now
                    ev_to_wake = state._approval_event
            if ev_to_wake is not None:
                events_to_wake.append(ev_to_wake)
        return events_to_wake

    def _prune_locked(self) -> List[threading.Event]:
        now = time.monotonic()
        events_to_wake = self._reap_stale_running_locked(now)
        expired = [
            rid for rid, r in self._runs.items()
            if r.finished_at is not None and (now - r.finished_at) > _RUN_TTL_S
        ]
        for rid in expired:
            self._runs.pop(rid, None)
        if len(self._runs) > _MAX_RUNS:
            finished_sorted = sorted(
                ((rid, r.finished_at or 0.0) for rid, r in self._runs.items() if r.finished_at is not None),
                key=lambda item: item[1],
            )
            for rid, _ in finished_sorted[: len(self._runs) - _MAX_RUNS]:
                self._runs.pop(rid, None)
        return events_to_wake

    def _active_running_count_locked(self) -> int:
        count = 0
        for r in self._runs.values():
            with r.lock:
                if r.status == "running":
                    count += 1
        return count

    def start_run(self, runner: Callable[..., Dict[str, Any]]) -> Dict[str, Any]:
        run_id = uuid.uuid4().hex[:16]
        state = _AgentRunState(run_id, approval_timeout=self._approval_timeout)
        events_to_wake: List[threading.Event] = []
        with self._lock:
            events_to_wake = self._prune_locked()
            if self._active_running_count_locked() >= self._max_concurrent_runs:
                for ev in events_to_wake:
                    ev.set()
                raise ValueError(f"当前运行中的 AI 对话任务已达上限（{self._max_concurrent_runs}），请等待或取消部分任务后再试")
            self._runs[run_id] = state
        for ev in events_to_wake:
            ev.set()

        def _worker() -> None:
            try:
                run_kwargs: Dict[str, Any] = {
                    "on_event": state.on_event,
                    "cancel_event": state.cancel_event,
                }
                if _accepts_kwarg(runner, "approval_gate"):
                    run_kwargs["approval_gate"] = state.request_approval
                result = runner(**run_kwargs)
                with state.lock:
                    if state.cancel_event.is_set():
                        state.status = "cancelled"
                        state.phase = "cancelled"
                    else:
                        state.result = result
                        state.status = "completed"
                        state.phase = "done"
                    state.active_tools = []
                    state.pending_approval = None
                    state.finished_at = time.monotonic()
            except AgentRunCancelled:
                with state.lock:
                    state.status = "cancelled"
                    state.phase = "cancelled"
                    state.active_tools = []
                    state.pending_approval = None
                    state.finished_at = time.monotonic()
            except Exception as exc:
                logger.error("Agent 异步执行异常 ({}): {}", run_id, redact(exc))
                with state.lock:
                    state.status = "error"
                    state.phase = "error"
                    state.error = redact(exc)
                    state.active_tools = []
                    state.pending_approval = None
                    state.finished_at = time.monotonic()

        ctx = copy_context()
        thread = threading.Thread(target=ctx.run, args=(_worker,), name=f"agent-run-{run_id[:8]}", daemon=True)
        thread.start()
        return {"runId": run_id, "status": "running"}

    def poll_run(
        self,
        run_id: str,
        *,
        content_offset: Optional[int] = None,
        reasoning_offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        rid = str(run_id or "").strip()
        events_to_wake: List[threading.Event] = []
        with self._lock:
            events_to_wake = self._reap_stale_running_locked(time.monotonic())
            state = self._runs.get(rid)
        for ev in events_to_wake:
            ev.set()
        if state is None:
            raise ValueError("Agent 运行任务不存在或已过期")
        return state.snapshot(content_offset=content_offset, reasoning_offset=reasoning_offset)

    def resolve_approval(self, run_id: str, approval_id: str, approved: bool) -> Dict[str, Any]:
        rid = str(run_id or "").strip()
        with self._lock:
            state = self._runs.get(rid)
        if state is None:
            raise ValueError("Agent 运行任务不存在或已过期")
        return state.resolve_approval(approval_id, approved)

    def cancel_run(self, run_id: str) -> Dict[str, Any]:
        rid = str(run_id or "").strip()
        with self._lock:
            state = self._runs.get(rid)
        if state is None:
            return {"runId": rid, "status": "cancelled"}
        state.cancel_event.set()
        ev_to_wake: Optional[threading.Event] = None
        with state.lock:
            ev_to_wake = state._approval_event
            if state.status == "running":
                state.status = "cancelled"
                state.phase = "cancelled"
                state.active_tools = []
                state.pending_approval = None
                state.finished_at = time.monotonic()
        if ev_to_wake is not None:
            ev_to_wake.set()
        return state.snapshot()


    def active_count(self) -> int:
        events_to_wake: List[threading.Event] = []
        with self._lock:
            events_to_wake = self._reap_stale_running_locked(time.monotonic())
            count = self._active_running_count_locked()
        for ev in events_to_wake:
            ev.set()
        return count

    def cancel_all(self) -> int:
        events_to_wake: List[threading.Event] = []
        cancelled = 0
        now = time.monotonic()
        with self._lock:
            runs = list(self._runs.values())
        for state in runs:
            state.cancel_event.set()
            with state.lock:
                if state._approval_event is not None:
                    events_to_wake.append(state._approval_event)
                if state.status == "running":
                    state.status = "cancelled"
                    state.phase = "cancelled"
                    state.active_tools = []
                    state.pending_approval = None
                    state.finished_at = now
                    cancelled += 1
        for ev in events_to_wake:
            ev.set()
        return cancelled


agent_run_manager = AgentRunManager()
