"""Unit tests for LLM rate limiting, error classification, key redaction, and Ollama discovery."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
import threading
import time
import unittest
from unittest.mock import MagicMock

from api.ai.llm import (
    ModelCallError,
    call_model,
    classify_llm_error,
    list_ollama_models,
    ollama_tags_url,
    validate_ollama_base_url,
)
from api.ai.rate_limit import ProviderRateLimiter, parse_retry_after


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start
        self.sleeps: list[float] = []
        self._lock = threading.Lock()

    def monotonic(self) -> float:
        with self._lock:
            return self.now

    def sleep(self, secs: float) -> None:
        with self._lock:
            self.sleeps.append(secs)
            self.now += max(0.0, secs)


def _mock_response(status_code: int, json_body=None, text: str = "", headers=None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.ok = 200 <= status_code < 300
    resp.headers = headers or {}
    resp.text = text
    if json_body is not None:
        resp.json.return_value = json_body
    else:
        resp.json.side_effect = ValueError("not json")
    return resp


class TestRateLimiterAndRetry(unittest.TestCase):
    def test_parse_retry_after_integer_http_date_and_invalid(self):
        ref = datetime(2026, 6, 1, 12, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(parse_retry_after("5", now=ref), 5.0)
        self.assertEqual(parse_retry_after(" 0 ", now=ref), 0.0)

        future_hdr = format_datetime(ref + timedelta(seconds=12), usegmt=True)
        self.assertAlmostEqual(parse_retry_after(future_hdr, now=ref), 12.0, places=2)

        past_hdr = format_datetime(ref - timedelta(seconds=10), usegmt=True)
        self.assertEqual(parse_retry_after(past_hdr, now=ref), 0.0)

        self.assertIsNone(parse_retry_after(None, now=ref))
        self.assertIsNone(parse_retry_after("", now=ref))
        self.assertIsNone(parse_retry_after("-3", now=ref))
        self.assertIsNone(parse_retry_after("not-a-date", now=ref))

    def test_429_without_header_uses_exponential_backoff_1_2_4_max_3_retries(self):
        clock = FakeClock()
        limiter = ProviderRateLimiter(concurrency=4, stagger_seconds=0.25, clock=clock.monotonic, sleep_fn=clock.sleep)
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test-secret"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        session = MagicMock()
        session.post.side_effect = [
            _mock_response(429, {"error": {"message": "rate limit"}}, headers={}),
            _mock_response(429, {"error": {"message": "rate limit"}}, headers={}),
            _mock_response(429, {"error": {"message": "rate limit"}}, headers={}),
            _mock_response(200, {"choices": [{"message": {"content": '{"answer":"A"}'}}]}),
        ]

        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=2,
            session=session,
            rate_limiter=limiter,
        )
        self.assertEqual(res.content, '{"answer":"A"}')
        self.assertEqual(session.post.call_count, 4)
        self.assertEqual(clock.sleeps, [1.0, 2.0, 4.0])
        self.assertTrue(limiter.degraded_serial)

    def test_429_with_retry_after_header_honors_header_and_stops_after_3_retries(self):
        clock = FakeClock()
        limiter = ProviderRateLimiter(concurrency=4, stagger_seconds=0.25, clock=clock.monotonic, sleep_fn=clock.sleep)
        platform = {"id": "deepseek", "baseUrl": "https://api.deepseek.com/v1", "apiKey": "sk-test"}
        model = {"id": "deepseek/deepseek-chat", "modelId": "deepseek-chat", "displayName": "DeepSeek"}

        session = MagicMock()
        session.post.return_value = _mock_response(
            429,
            {"error": {"message": "too many requests"}},
            headers={"Retry-After": "3"},
        )

        with self.assertRaises(ModelCallError) as ctx:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=2,
                session=session,
                rate_limiter=limiter,
            )
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(session.post.call_count, 4)  # 1 initial + 3 retries
        self.assertEqual(clock.sleeps, [3.0, 3.0, 3.0])

    def test_concurrent_429_degrades_to_serial_and_staggers_250ms(self):
        clock = FakeClock()
        limiter = ProviderRateLimiter(concurrency=4, stagger_seconds=0.25, clock=clock.monotonic, sleep_fn=clock.sleep)
        # Simulate first 429 setting a 1.0s cooldown
        delay = limiter.record_rate_limit(None, attempt=0)
        self.assertEqual(delay, 1.0)
        self.assertTrue(limiter.degraded_serial)

        # First caller waits out 1.0s cooldown and pushes next release +250ms
        limiter.wait_before_request()
        self.assertEqual(clock.sleeps, [1.0])
        self.assertAlmostEqual(limiter.cooldown_until, 101.25, places=6)

        # Second caller arrives immediately and must wait the 250ms stagger
        limiter.wait_before_request()
        self.assertEqual(clock.sleeps, [1.0, 0.25])

        # Verify serial slot enforces max 1 active request after degradation
        real_limiter = ProviderRateLimiter(concurrency=4, stagger_seconds=0.0)
        real_limiter.record_rate_limit("0", attempt=0)
        active = 0
        max_active = 0
        lock = threading.Lock()
        barrier = threading.Barrier(3)

        def worker():
            nonlocal active, max_active
            barrier.wait()
            with real_limiter.acquire_slot():
                with lock:
                    active += 1
                    max_active = max(max_active, active)
                time.sleep(0.02)
                with lock:
                    active -= 1

        threads = [threading.Thread(target=worker) for _ in range(3)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(max_active, 1)

    def test_wait_before_request_honors_cancel_check(self):
        clock = FakeClock()
        limiter = ProviderRateLimiter(concurrency=2, clock=clock.monotonic, sleep_fn=clock.sleep)
        limiter.record_rate_limit("5", attempt=0)
        checks = 0

        def cancel_soon():
            nonlocal checks
            checks += 1
            return checks >= 2

        with self.assertRaises(InterruptedError):
            limiter.wait_before_request(cancel_check=cancel_soon)


class TestErrorClassificationAndKeyRedaction(unittest.TestCase):
    def test_classify_llm_error_redacts_echoed_api_key(self):
        secret = "sk-live-super-secret-987654321"
        msg = classify_llm_error(
            401,
            {"error": {"code": "invalid_api_key", "message": f"Incorrect API key provided: {secret}."}},
            "",
            secret,
        )
        self.assertNotIn(secret, msg)
        self.assertIn("[已隐藏 API Key]", msg)
        self.assertIn("身份验证失败", msg)

    def test_classify_llm_error_semantic_categories(self):
        quota_msg = classify_llm_error(429, {"error": {"code": "insufficient_quota", "message": "exceeded"}}, "", "")
        self.assertIn("账户额度不足", quota_msg)

        ctx_msg = classify_llm_error(400, {"error": {"code": "context_length_exceeded", "message": "too long"}}, "", "")
        self.assertIn("上下文长度", ctx_msg)

        not_found_msg = classify_llm_error(404, {"error": {"code": "model_not_found", "message": "missing"}}, "", "")
        self.assertIn("未找到", not_found_msg)

        for status, expected in (
            (403, "拒绝访问"),
            (408, "超时"),
            (413, "过大"),
            (422, "拒绝了请求"),
            (429, "频率限制"),
            (503, "暂时无法处理"),
        ):
            with self.subTest(status=status):
                out = classify_llm_error(status, None, f"raw err {status}", "")
                self.assertIn(expected, out)

    def test_429_insufficient_quota_is_not_retried(self):
        clock = FakeClock()
        limiter = ProviderRateLimiter(concurrency=2, clock=clock.monotonic, sleep_fn=clock.sleep)
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-quota-key"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}
        session = MagicMock()
        session.post.return_value = _mock_response(
            429,
            {"error": {"code": "insufficient_quota", "message": "No credits for sk-quota-key"}},
        )
        with self.assertRaises(ModelCallError) as ctx:
            call_model(platform, model, [{"role": "user", "content": "hi"}], retry_count=2, session=session, rate_limiter=limiter)
        self.assertFalse(ctx.exception.retryable)
        self.assertEqual(session.post.call_count, 1)
        self.assertNotIn("sk-quota-key", str(ctx.exception))
        self.assertIn("[已隐藏 API Key]", str(ctx.exception))


class TestOllamaDiscovery(unittest.TestCase):
    def test_ollama_tags_url_and_url_policy(self):
        self.assertEqual(ollama_tags_url("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/api/tags")
        self.assertEqual(ollama_tags_url("http://localhost:11434"), "http://localhost:11434/api/tags")
        self.assertEqual(ollama_tags_url("http://localhost:11434/api/chat"), "http://localhost:11434/api/tags")

        for bad in (
            "",
            "file:///etc/passwd",
            "ftp://127.0.0.1:11434/v1",
            "http://user:pass@127.0.0.1:11434/v1",
            "http://127.0.0.1:11434/v1?x=1",
            "http://127.0.0.1:11434/v1#frag",
            "http://169.254.169.254/v1",
            "http://0.0.0.0:11434/v1",
            "http://127.0.0.1:11434/admin/secret",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    validate_ollama_base_url(bad)

    def test_list_ollama_models_parses_tags(self):
        session = MagicMock()
        session.get.return_value = _mock_response(
            200,
            {
                "models": [
                    {
                        "name": "qwen2.5:7b",
                        "model": "qwen2.5:7b",
                        "size": 4683087332,
                        "details": {"parameter_size": "7.6B", "family": "qwen2"},
                    },
                    {
                        "name": "llava:latest",
                        "model": "llava:latest",
                        "details": {"parameter_size": "7B"},
                    },
                    {
                        "name": "deepseek-r1:8b",
                        "model": "deepseek-r1:8b",
                        "details": {},
                    },
                ]
            },
        )
        models = list_ollama_models("http://127.0.0.1:11434/v1", timeout=5, session=session)
        session.get.assert_called_once_with("http://127.0.0.1:11434/api/tags", timeout=5, allow_redirects=False)
        self.assertEqual([m["modelId"] for m in models], ["qwen2.5:7b", "llava:latest", "deepseek-r1:8b"])
        self.assertEqual(models[0]["displayName"], "qwen2.5:7b (7.6B)")
        self.assertTrue(models[1]["hasVision"])
        self.assertTrue(models[2]["enableThinking"])


if __name__ == "__main__":
    unittest.main()
