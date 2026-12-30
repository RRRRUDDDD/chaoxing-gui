"""Web search enhancement for AI question answering."""
from __future__ import annotations

from collections import OrderedDict
import hashlib
import re
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import requests
from requests.adapters import HTTPAdapter

from api.logger import logger
from api.privacy import redact

MAX_RESULTS = 5
SEARCH_TIMEOUT_S = (5, 10)
CACHE_TTL_S = 300.0
CACHE_MAX_ENTRIES = 50
HARD_COOLDOWN_S = 1800.0
SOFT_COOLDOWN_S = 180.0
SOFT_FAILURE_THRESHOLD = 3
BREAKER_MAX_ENTRIES = 128
BREAKER_ENTRY_TTL_S = 3600.0

_SEARCH_POOL_CONNECTIONS = 16
_SEARCH_POOL_MAXSIZE = 32
_search_session_local = threading.local()
_search_sessions_lock = threading.Lock()
_search_sessions_generation = 0
_search_sessions_all: List[requests.Session] = []


def _create_search_session() -> requests.Session:
    sess = requests.Session()
    adapter = HTTPAdapter(pool_connections=_SEARCH_POOL_CONNECTIONS, pool_maxsize=_SEARCH_POOL_MAXSIZE)
    sess.mount("https://", adapter)
    sess.mount("http://", adapter)
    return sess


def get_search_http_session() -> requests.Session:
    """Return this thread's shared pooled requests.Session for web search requests."""
    gen = _search_sessions_generation
    cached_gen = getattr(_search_session_local, "generation", -1)
    cached_sess = getattr(_search_session_local, "session", None)
    if cached_sess is not None and cached_gen == gen:
        return cached_sess
    new_sess = _create_search_session()
    with _search_sessions_lock:
        current_gen = _search_sessions_generation
        _search_sessions_all.append(new_sess)
    _search_session_local.session = new_sess
    _search_session_local.generation = current_gen
    return new_sess


def reset_search_thread_session() -> None:
    """Discard the calling thread's pooled search HTTP session after a network handoff error."""
    old = getattr(_search_session_local, "session", None)
    _search_session_local.session = None
    _search_session_local.generation = -1
    if old is not None:
        with _search_sessions_lock:
            try:
                _search_sessions_all.remove(old)
            except ValueError:
                pass
        try:
            old.close()
        except Exception as exc:
            logger.debug("关闭旧搜索 HTTP 会话失败: {}", exc)


def close_search_http_sessions() -> int:
    """Close and discard all pooled search HTTP sessions created across threads."""
    global _search_sessions_generation
    with _search_sessions_lock:
        _search_sessions_generation += 1
        sessions = list(_search_sessions_all)
        _search_sessions_all.clear()
    _search_session_local.session = None
    _search_session_local.generation = -1
    closed = 0
    for sess in sessions:
        try:
            sess.close()
            closed += 1
        except Exception as exc:
            logger.debug("关闭联网搜索 HTTP 连接池 Session 失败: {}", redact(exc))
    return closed

_HARD_HTTP_STATUSES = frozenset({401, 402, 403, 429, 432})
_HARD_HTTP_RE = re.compile(r"\bHTTP\s+(401|402|403|429|432)\b", re.IGNORECASE)
_HARD_ERROR_KEYWORDS = ("usage limit", "quota", "invalid api key")

_PROVIDER_KEY_FIELDS = {
    "tavily": "tavilyApiKey",
    "brave": "braveApiKey",
    "exa": "exaApiKey",
    "zhipu": "zhipuApiKey",
    "you": "youApiKey",
    "deepseek": "deepseekApiKey",
}


class _SearchHttpError(RuntimeError):
    def __init__(self, message: str, *, status_code: int) -> None:
        super().__init__(message)
        self.status_code = status_code


def _key_fingerprint(api_key: str) -> str:
    cleaned = str(api_key or "").strip()
    if not cleaned:
        return ""
    return hashlib.sha256(cleaned.encode("utf-8")).hexdigest()[:16]


def _is_hard_search_error(exc: Exception) -> bool:
    if isinstance(exc, _SearchHttpError) and exc.status_code in _HARD_HTTP_STATUSES:
        return True
    msg = str(exc or "")
    if _HARD_HTTP_RE.search(msg):
        return True
    lower = msg.lower()
    return any(keyword in lower for keyword in _HARD_ERROR_KEYWORDS)


class _CircuitBreaker:
    """Thread-safe per-(provider, key_fingerprint) circuit breaker with LRU cap and TTL cleanup."""

    def __init__(
        self,
        *,
        max_entries: int = BREAKER_MAX_ENTRIES,
        entry_ttl_seconds: float = BREAKER_ENTRY_TTL_S,
    ) -> None:
        self._lock = threading.Lock()
        self._max_entries = max(1, int(max_entries))
        self._entry_ttl_seconds = max(1.0, float(entry_ttl_seconds))
        # key -> {"failures": int, "open_until": float, "reason": str, "touched_at": float}
        self._state: "OrderedDict[Tuple[str, str], Dict[str, Any]]" = OrderedDict()

    def _prune_locked(self, now: float) -> None:
        expired = [
            k
            for k, v in self._state.items()
            if float(v.get("open_until") or 0.0) <= now
            and (now - float(v.get("touched_at") or 0.0)) > self._entry_ttl_seconds
        ]
        for k in expired:
            self._state.pop(k, None)
        while len(self._state) > self._max_entries:
            self._state.popitem(last=False)

    def check_open(self, key: Tuple[str, str]) -> Optional[Tuple[float, str]]:
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            entry = self._state.get(key)
            if not entry:
                return None
            self._state.move_to_end(key)
            entry["touched_at"] = now
            open_until = float(entry.get("open_until") or 0.0)
            if open_until > now:
                return open_until - now, str(entry.get("reason") or "")
            if open_until > 0.0:
                # Cooldown expired: allow a half-open probe request.
                entry["open_until"] = 0.0
            return None

    def record_success(self, key: Tuple[str, str]) -> None:
        with self._lock:
            self._state.pop(key, None)

    def record_failure(
        self,
        key: Tuple[str, str],
        *,
        hard: bool,
        reason: str,
    ) -> Tuple[bool, float]:
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            entry = self._state.get(key)
            if entry is None:
                entry = {"failures": 0, "open_until": 0.0, "reason": "", "touched_at": now}
                self._state[key] = entry
            else:
                self._state.move_to_end(key)
            entry["touched_at"] = now
            entry["failures"] = int(entry.get("failures", 0)) + 1
            entry["reason"] = reason
            if hard:
                entry["open_until"] = now + HARD_COOLDOWN_S
                self._prune_locked(now)
                return True, HARD_COOLDOWN_S
            if entry["failures"] >= SOFT_FAILURE_THRESHOLD:
                entry["open_until"] = now + SOFT_COOLDOWN_S
                self._prune_locked(now)
                return True, SOFT_COOLDOWN_S
            self._prune_locked(now)
            return False, 0.0

    def reset(self, provider: Optional[str] = None) -> None:
        with self._lock:
            if not provider:
                self._state.clear()
                return
            norm = provider.strip().lower()
            for key in [k for k in self._state if k[0] == norm]:
                self._state.pop(key, None)


_circuit_breaker = _CircuitBreaker()


def reset_search_circuit_breaker(provider: Optional[str] = None) -> None:
    """Clear search circuit breaker state (e.g. after updating search config or API key)."""
    _circuit_breaker.reset(provider)


class _SearchCache:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._store: Dict[str, tuple[float, Dict[str, Any]]] = {}

    def get(self, key: str) -> Optional[Dict[str, Any]]:
        now = time.monotonic()
        with self._lock:
            item = self._store.get(key)
            if not item:
                return None
            ts, value = item
            if now - ts > CACHE_TTL_S:
                self._store.pop(key, None)
                return None
            return value

    def set(self, key: str, value: Dict[str, Any]) -> None:
        now = time.monotonic()
        with self._lock:
            self._store[key] = (now, value)
            if len(self._store) > CACHE_MAX_ENTRIES:
                oldest = min(self._store.items(), key=lambda kv: kv[1][0])[0]
                self._store.pop(oldest, None)


_cache = _SearchCache()


def _clean_query(raw: str) -> str:
    text = re.sub(r"https?://\S+", " ", str(raw or ""), flags=re.I)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:400]


def _search_tavily(query: str, api_key: str, session: Optional[requests.Session]) -> List[Dict[str, str]]:
    if not api_key:
        raise ValueError("未配置 Tavily API Key")
    http = session if session is not None else get_search_http_session()
    resp = http.post(
        "https://api.tavily.com/search",
        json={
            "api_key": api_key,
            "query": query,
            "max_results": MAX_RESULTS,
            "search_depth": "basic",
            "include_answer": True,
        },
        timeout=SEARCH_TIMEOUT_S,
    )
    if not resp.ok:
        raise _SearchHttpError(f"Tavily HTTP {resp.status_code}: {resp.text[:200]}", status_code=resp.status_code)
    data = resp.json()
    results: List[Dict[str, str]] = []
    if data.get("answer"):
        results.append({"title": "Tavily 摘要", "url": "", "snippet": str(data["answer"])[:600]})
    for item in data.get("results", [])[:MAX_RESULTS]:
        results.append(
            {
                "title": str(item.get("title") or "")[:200],
                "url": str(item.get("url") or ""),
                "snippet": str(item.get("content") or "")[:600],
            }
        )
    return results


def _search_brave(query: str, api_key: str, session: Optional[requests.Session]) -> List[Dict[str, str]]:
    if not api_key:
        raise ValueError("未配置 Brave Search API Key")
    http = session if session is not None else get_search_http_session()
    resp = http.get(
        "https://api.search.brave.com/res/v1/web/search",
        headers={"Accept": "application/json", "X-Subscription-Token": api_key},
        params={"q": query, "count": MAX_RESULTS},
        timeout=SEARCH_TIMEOUT_S,
    )
    if not resp.ok:
        raise _SearchHttpError(f"Brave HTTP {resp.status_code}: {resp.text[:200]}", status_code=resp.status_code)
    data = resp.json()
    items = (data.get("web") or {}).get("results") or []
    return [
        {
            "title": str(item.get("title") or "")[:200],
            "url": str(item.get("url") or ""),
            "snippet": str(item.get("description") or "")[:600],
        }
        for item in items[:MAX_RESULTS]
    ]


def _search_exa(query: str, api_key: str, session: Optional[requests.Session]) -> List[Dict[str, str]]:
    if not api_key:
        raise ValueError("未配置 Exa API Key")
    http = session if session is not None else get_search_http_session()
    resp = http.post(
        "https://api.exa.ai/search",
        headers={"Content-Type": "application/json", "x-api-key": api_key},
        json={"query": query, "numResults": MAX_RESULTS, "contents": {"text": {"maxCharacters": 600}}},
        timeout=SEARCH_TIMEOUT_S,
    )
    if not resp.ok:
        raise _SearchHttpError(f"Exa HTTP {resp.status_code}: {resp.text[:200]}", status_code=resp.status_code)
    data = resp.json()
    return [
        {
            "title": str(item.get("title") or "")[:200],
            "url": str(item.get("url") or ""),
            "snippet": str(item.get("text") or item.get("summary") or "")[:600],
        }
        for item in data.get("results", [])[:MAX_RESULTS]
    ]


def _search_zhipu(query: str, api_key: str, session: Optional[requests.Session]) -> List[Dict[str, str]]:
    if not api_key:
        raise ValueError("未配置智谱 API Key")
    http = session if session is not None else get_search_http_session()
    resp = http.post(
        "https://open.bigmodel.cn/api/paas/v4/web_search",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
        json={"search_query": query, "search_engine": "search_std", "count": MAX_RESULTS},
        timeout=SEARCH_TIMEOUT_S,
    )
    if not resp.ok:
        raise _SearchHttpError(f"智谱搜索 HTTP {resp.status_code}: {resp.text[:200]}", status_code=resp.status_code)
    data = resp.json()
    items = data.get("search_result") or data.get("results") or []
    return [
        {
            "title": str(item.get("title") or "")[:200],
            "url": str(item.get("link") or item.get("url") or ""),
            "snippet": str(item.get("content") or item.get("snippet") or "")[:600],
        }
        for item in items[:MAX_RESULTS]
    ]


def _search_you(query: str, api_key: str, session: Optional[requests.Session]) -> List[Dict[str, str]]:
    if not api_key:
        raise ValueError("未配置 You.com API Key")
    http = session if session is not None else get_search_http_session()
    resp = http.get(
        "https://api.ydc-index.io/search",
        headers={"X-API-Key": api_key},
        params={"query": query, "count": MAX_RESULTS},
        timeout=SEARCH_TIMEOUT_S,
    )
    if not resp.ok:
        raise _SearchHttpError(f"You.com HTTP {resp.status_code}: {resp.text[:200]}", status_code=resp.status_code)
    data = resp.json()
    hits = data.get("hits") or []
    return [
        {
            "title": str(item.get("title") or "")[:200],
            "url": str(item.get("url") or ""),
            "snippet": " ".join(str(s) for s in (item.get("snippets") or [])[:3])[:600],
        }
        for item in hits[:MAX_RESULTS]
    ]


def _search_deepseek(query: str, api_key: str, session: Optional[requests.Session]) -> List[Dict[str, str]]:
    if not api_key:
        raise ValueError("未配置 DeepSeek API Key")
    http = session if session is not None else get_search_http_session()
    resp = http.post(
        "https://api.deepseek.com/v1/chat/completions",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
        json={
            "model": "deepseek-flash",
            "messages": [
                {
                    "role": "system",
                    "content": "请简明提供与下列题目最相关的权威知识点、定义与关键结论（200字以内），用于辅助核对答案。",
                },
                {"role": "user", "content": query},
            ],
            "max_tokens": 512,
            "temperature": 0.1,
        },
        timeout=SEARCH_TIMEOUT_S,
    )
    if not resp.ok:
        raise _SearchHttpError(f"DeepSeek 检索 HTTP {resp.status_code}: {resp.text[:200]}", status_code=resp.status_code)
    data = resp.json()
    text = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
    if not text:
        return []
    return [{"title": "DeepSeek 知识检索", "url": "", "snippet": text[:600]}]


def perform_web_search(
    raw_query: str,
    search_cfg: Dict[str, Any],
    *,
    session: Optional[requests.Session] = None,
) -> Dict[str, Any]:
    query = _clean_query(raw_query)
    provider = str(search_cfg.get("provider") or "tavily").strip().lower()
    if not query:
        return {"status": "skipped", "provider": provider, "query": "", "results": [], "context": "", "durationMs": 0}

    cache_key = f"{provider}:{query}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return dict(cached)

    key_field = _PROVIDER_KEY_FIELDS.get(provider, "")
    api_key = str(search_cfg.get(key_field) or "") if key_field else ""
    breaker_key = (provider, _key_fingerprint(api_key))
    open_state = _circuit_breaker.check_open(breaker_key)
    if open_state is not None:
        remaining_s, open_reason = open_state
        logger.debug(
            "AI 联网搜题熔断冷却中 ({}, 剩余 {}s): {}",
            provider,
            int(remaining_s),
            open_reason,
        )
        return {
            "status": "skipped",
            "reason": "circuit_open",
            "provider": provider,
            "query": query,
            "results": [],
            "context": "",
            "error": open_reason,
            "durationMs": 0,
        }

    started = time.monotonic()
    try:
        if provider == "tavily":
            results = _search_tavily(query, api_key, session)
        elif provider == "brave":
            results = _search_brave(query, api_key, session)
        elif provider == "exa":
            results = _search_exa(query, api_key, session)
        elif provider == "zhipu":
            results = _search_zhipu(query, api_key, session)
        elif provider == "you":
            results = _search_you(query, api_key, session)
        elif provider == "deepseek":
            results = _search_deepseek(query, api_key, session)
        else:
            raise ValueError(f"未知搜索供应商: {provider}")

        _circuit_breaker.record_success(breaker_key)
        duration_ms = int((time.monotonic() - started) * 1000)
        context = format_search_context(results)
        outcome = {
            "status": "success",
            "provider": provider,
            "query": query,
            "results": results,
            "context": context,
            "durationMs": duration_ms,
        }
        _cache.set(cache_key, outcome)
        return outcome
    except Exception as exc:
        if isinstance(exc, requests.RequestException):
            reset_search_thread_session()
        duration_ms = int((time.monotonic() - started) * 1000)
        err = redact(exc)
        if not isinstance(exc, ValueError):
            hard = _is_hard_search_error(exc)
            tripped, cooldown_s = _circuit_breaker.record_failure(breaker_key, hard=hard, reason=err)
            if tripped:
                logger.warning(
                    "AI 联网搜题失败 ({})，已触发{}熔断冷却 {}s: {}",
                    provider,
                    "配额/鉴权" if hard else "连续失败",
                    int(cooldown_s),
                    err,
                )
            else:
                logger.warning("AI 联网搜题失败 ({}): {}", provider, err)
        else:
            logger.warning("AI 联网搜题失败 ({}): {}", provider, err)
        return {
            "status": "error",
            "provider": provider,
            "query": query,
            "results": [],
            "context": "",
            "error": err,
            "durationMs": duration_ms,
        }


def format_search_context(results: List[Dict[str, str]]) -> str:
    if not results:
        return ""
    lines = ["【联网搜索参考资料（仅供辅助核对，请结合题目严谨判断）】"]
    for idx, item in enumerate(results[:MAX_RESULTS], start=1):
        title = (item.get("title") or "").strip()
        snippet = (item.get("snippet") or "").strip()
        if title or snippet:
            lines.append(f"{idx}. {title}: {snippet}" if title else f"{idx}. {snippet}")
    return "\n".join(lines)
