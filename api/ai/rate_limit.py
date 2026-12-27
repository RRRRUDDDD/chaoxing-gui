"""Shared provider-scoped 429 rate-limit cooldown and adaptive serial degradation."""
from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import threading
import time
from typing import Any, Callable, Dict, Iterator, Optional
from urllib.parse import urlsplit

from api.logger import logger

DEFAULT_STAGGER_SECONDS = 0.25
MAX_RATE_LIMIT_RETRIES = 3
MAX_RETRY_AFTER_SECONDS = 120.0
DEFAULT_RECOVERY_SUCCESS_COUNT = 5
DEFAULT_RECOVERY_WINDOW_SECONDS = 60.0
DEFAULT_REGISTRY_MAX_ENTRIES = 128
DEFAULT_REGISTRY_TTL_SECONDS = 3600.0


def parse_retry_after(
    header_value: Optional[str],
    *,
    now: Optional[datetime] = None,
) -> Optional[float]:
    """Parse an HTTP Retry-After header (integer/float seconds or HTTP-date).

    Returns delay in seconds (>= 0.0), or None when missing or invalid.
    """
    if header_value is None:
        return None
    raw = str(header_value).strip()
    if not raw:
        return None
    try:
        secs = float(raw)
        if secs < 0 or secs != secs:  # reject negative or NaN
            return None
        return min(secs, MAX_RETRY_AFTER_SECONDS)
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt is None:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        ref = now if now is not None else datetime.now(timezone.utc)
        if ref.tzinfo is None:
            ref = ref.replace(tzinfo=timezone.utc)
        delta = (dt - ref).total_seconds()
        return min(max(0.0, delta), MAX_RETRY_AFTER_SECONDS)
    except (TypeError, ValueError, OverflowError):
        return None


class ProviderRateLimiter:
    """Per-provider concurrency gate with shared 429 cooldown and serial fallback.

    - Normal state allows up to ``concurrency`` in-flight requests.
    - On the first 429, ``degraded_serial`` atomically flips to True so subsequent
      requests additionally acquire a serial lock (effective concurrency = 1)
      until ``reset()`` is called.
    - ``wait_before_request`` releases its cooldown lock while sleeping so concurrent
      429 responses can extend ``cooldown_until``. On recovery it staggers the next
      release by ``stagger_seconds`` (default 250ms) to prevent retry bursts.
    """

    def __init__(
        self,
        concurrency: int = 5,
        *,
        stagger_seconds: float = DEFAULT_STAGGER_SECONDS,
        recovery_success_count: int = DEFAULT_RECOVERY_SUCCESS_COUNT,
        recovery_window_seconds: float = DEFAULT_RECOVERY_WINDOW_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] = time.sleep,
        wall_clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._concurrency = max(1, int(concurrency))
        self._stagger_seconds = max(0.0, float(stagger_seconds))
        self._recovery_success_count = max(1, int(recovery_success_count))
        self._recovery_window_seconds = max(1.0, float(recovery_window_seconds))
        self._clock = clock
        self._sleep = sleep_fn
        self._wall_clock = wall_clock

        self._slots = threading.Semaphore(self._concurrency)
        self._serial_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._cooldown_lock = threading.Lock()

        self._degraded_serial = False
        self._consecutive_successes = 0
        self._last_rate_limit_at: Optional[float] = None
        self._cooldown_until: Optional[float] = None

    def _maybe_recover_by_time(self, now: Optional[float] = None) -> bool:
        """Auto-recover from serial degradation once recovery_window_seconds elapses without a 429."""
        cur = self._clock() if now is None else now
        recovered = False
        with self._state_lock:
            if (
                self._degraded_serial
                and self._last_rate_limit_at is not None
                and (cur - self._last_rate_limit_at) >= self._recovery_window_seconds
            ):
                self._degraded_serial = False
                self._consecutive_successes = 0
                self._last_rate_limit_at = None
                recovered = True
        if recovered:
            with self._cooldown_lock:
                if self._cooldown_until is not None and self._cooldown_until <= cur:
                    self._cooldown_until = None
            logger.info("限流冷却窗口已满，当前平台请求并发恢复正常")
        return recovered

    @property
    def degraded_serial(self) -> bool:
        self._maybe_recover_by_time()
        with self._state_lock:
            return self._degraded_serial

    @property
    def cooldown_until(self) -> Optional[float]:
        with self._cooldown_lock:
            return self._cooldown_until

    @contextmanager
    def acquire_slot(
        self,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Iterator[None]:
        """Acquire a concurrency slot, plus the serial lock when degraded (cancel-responsive)."""
        if cancel_check is None:
            self._slots.acquire()
        else:
            while True:
                if cancel_check():
                    raise InterruptedError("任务已取消")
                if self._slots.acquire(timeout=0.1):
                    break
        serial_acquired = False
        try:
            if self.degraded_serial:
                if cancel_check is None:
                    self._serial_lock.acquire()
                    serial_acquired = True
                else:
                    while True:
                        if cancel_check():
                            raise InterruptedError("任务已取消")
                        if not self.degraded_serial:
                            break
                        if self._serial_lock.acquire(timeout=0.1):
                            serial_acquired = True
                            break
            yield
        finally:
            if serial_acquired:
                self._serial_lock.release()
            self._slots.release()

    def wait_before_request(
        self,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> None:
        """Wait out any active shared cooldown, releasing the lock while sleeping."""
        while True:
            if cancel_check is not None and cancel_check():
                raise InterruptedError("任务已取消")
            with self._cooldown_lock:
                deadline = self._cooldown_until
                if deadline is None:
                    return
                now = self._clock()
                if deadline <= now:
                    still_degraded = False
                    with self._state_lock:
                        if self._degraded_serial:
                            if (
                                self._last_rate_limit_at is not None
                                and (now - self._last_rate_limit_at) >= self._recovery_window_seconds
                            ):
                                self._degraded_serial = False
                                self._consecutive_successes = 0
                                self._last_rate_limit_at = None
                            else:
                                still_degraded = True
                    if still_degraded and self._stagger_seconds > 0:
                        self._cooldown_until = now + self._stagger_seconds
                    else:
                        self._cooldown_until = None
                    return
                remaining = deadline - now

            # Sleep outside _cooldown_lock so concurrent 429s can extend cooldown_until.
            if cancel_check is None:
                self._sleep(remaining)
            else:
                while True:
                    if cancel_check():
                        raise InterruptedError("任务已取消")
                    left = deadline - self._clock()
                    if left <= 0:
                        break
                    self._sleep(min(left, 0.1))

    def record_success(self) -> None:
        """Track consecutive successes to exit serial degradation automatically."""
        now = self._clock()
        recovered = False
        with self._state_lock:
            if not self._degraded_serial:
                return
            self._consecutive_successes += 1
            if (
                self._consecutive_successes >= self._recovery_success_count
                or (
                    self._last_rate_limit_at is not None
                    and (now - self._last_rate_limit_at) >= self._recovery_window_seconds
                )
            ):
                self._degraded_serial = False
                self._consecutive_successes = 0
                self._last_rate_limit_at = None
                recovered = True
        if recovered:
            with self._cooldown_lock:
                self._cooldown_until = None
            logger.info("连续请求成功，当前平台请求并发从串行降级恢复")

    def record_rate_limit(
        self,
        retry_after_header: Optional[str] = None,
        attempt: int = 0,
    ) -> float:
        """Extend shared cooldown and collapse concurrency to serial (1)."""
        parsed = parse_retry_after(retry_after_header, now=self._wall_clock())
        if parsed is not None:
            delay = parsed
        else:
            step = max(0, min(int(attempt), MAX_RATE_LIMIT_RETRIES - 1))
            delay = float(1 << step)  # 1s, 2s, 4s

        now = self._clock()
        with self._cooldown_lock:
            deadline = now + delay
            if self._cooldown_until is None or deadline > self._cooldown_until:
                self._cooldown_until = deadline

        first_degrade = False
        with self._state_lock:
            self._consecutive_successes = 0
            self._last_rate_limit_at = now
            if not self._degraded_serial:
                self._degraded_serial = True
                first_degrade = True
        if first_degrade:
            logger.warning("触发 API 限流 (429)，当前平台请求并发收缩为 1")
        return delay

    def reset(self) -> None:
        """Reset cooldown and serial degradation state (e.g., at session boundary)."""
        with self._cooldown_lock:
            self._cooldown_until = None
        with self._state_lock:
            self._degraded_serial = False
            self._consecutive_successes = 0
            self._last_rate_limit_at = None


def key_for_platform(platform: Dict[str, Any]) -> str:
    """Derive a stable rate-limiter isolation key from platform_id or baseUrl."""
    pid = str(platform.get("id") or "").strip().lower()
    if pid:
        return f"platform:{pid}"
    raw_url = str(platform.get("baseUrl") or "").strip()
    if raw_url:
        try:
            parts = urlsplit(raw_url)
            host = (parts.netloc or "").lower()
            path = (parts.path or "").rstrip("/")
            if host:
                return f"url:{parts.scheme.lower()}://{host}{path}"
        except ValueError:
            pass
        return f"url:{raw_url.lower()}"
    return "platform:default"


class ProviderRateLimiterRegistry:
    """Thread-safe LRU + TTL bounded registry mapping provider keys to ProviderRateLimiter instances."""

    def __init__(
        self,
        default_concurrency: int = 5,
        *,
        max_entries: int = DEFAULT_REGISTRY_MAX_ENTRIES,
        entry_ttl_seconds: float = DEFAULT_REGISTRY_TTL_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._default_concurrency = max(1, int(default_concurrency))
        self._max_entries = max(1, int(max_entries))
        self._entry_ttl_seconds = max(1.0, float(entry_ttl_seconds))
        self._clock = clock
        self._lock = threading.Lock()
        self._limiters: "OrderedDict[str, ProviderRateLimiter]" = OrderedDict()
        self._last_used: Dict[str, float] = {}

    def _prune_locked(self, now: float) -> None:
        expired = [
            k
            for k, ts in list(self._last_used.items())
            if (now - ts) > self._entry_ttl_seconds
        ]
        for k in expired:
            self._limiters.pop(k, None)
            self._last_used.pop(k, None)
        while len(self._limiters) > self._max_entries:
            evicted_key, _ = self._limiters.popitem(last=False)
            self._last_used.pop(evicted_key, None)

    def get(self, key: str, *, concurrency: Optional[int] = None) -> ProviderRateLimiter:
        norm = str(key or "platform:default").strip().lower()
        now = self._clock()
        with self._lock:
            self._prune_locked(now)
            limiter = self._limiters.get(norm)
            if limiter is None:
                limiter = ProviderRateLimiter(concurrency or self._default_concurrency)
                self._limiters[norm] = limiter
            else:
                self._limiters.move_to_end(norm)
            self._last_used[norm] = now
            self._prune_locked(now)
            return limiter

    def get_for_platform(
        self,
        platform: Dict[str, Any],
        *,
        concurrency: Optional[int] = None,
    ) -> ProviderRateLimiter:
        return self.get(key_for_platform(platform), concurrency=concurrency)

    def reset(self, key: Optional[str] = None) -> None:
        with self._lock:
            if key is None:
                for limiter in self._limiters.values():
                    limiter.reset()
                return
            limiter = self._limiters.get(str(key).strip().lower())
            if limiter is not None:
                limiter.reset()


default_rate_limiters = ProviderRateLimiterRegistry()
