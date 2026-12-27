"""Unit tests for LLM rate limiting, error classification, key redaction, and Ollama discovery."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
import io
import json
import threading
import time
import unittest
from unittest.mock import MagicMock

import requests
from requests.utils import get_encoding_from_headers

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

    def test_call_model_cancels_during_retry_sleep_and_429_backoff(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        # 1) Cancel during general retry sleep
        cancel_ev = threading.Event()
        session = MagicMock()

        def fail_then_cancel(*_args, **_kwargs):
            threading.Timer(0.05, cancel_ev.set).start()
            return _mock_response(503, {"error": {"message": "busy"}})

        session.post.side_effect = fail_then_cancel
        limiter = ProviderRateLimiter(concurrency=2)
        started = time.monotonic()
        with self.assertRaises(ModelCallError) as ctx:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=2,
                session=session,
                rate_limiter=limiter,
                cancel_check=cancel_ev.is_set,
            )
        elapsed = time.monotonic() - started
        self.assertIn("已取消", str(ctx.exception))
        self.assertFalse(ctx.exception.retryable)
        self.assertLess(elapsed, 0.35)

        # 2) Cancel during 429 cooldown wait
        cancel_ev2 = threading.Event()
        session2 = MagicMock()

        def fail_429(*_args, **_kwargs):
            threading.Timer(0.05, cancel_ev2.set).start()
            return _mock_response(429, {"error": {"message": "rate limit"}}, headers={"Retry-After": "10"})

        session2.post.side_effect = fail_429
        limiter2 = ProviderRateLimiter(concurrency=2)
        started2 = time.monotonic()
        with self.assertRaises(ModelCallError) as ctx2:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=2,
                session=session2,
                rate_limiter=limiter2,
                cancel_check=cancel_ev2.is_set,
            )
        elapsed2 = time.monotonic() - started2
        self.assertIn("已取消", str(ctx2.exception))
        self.assertLess(elapsed2, 0.5)

    def test_rate_limiter_auto_recovers_after_consecutive_successes_or_time_window(self):
        # 1) Recovers after N=5 consecutive successes and clears cooldown_until
        clock = FakeClock(start=200.0)
        limiter = ProviderRateLimiter(
            concurrency=4,
            stagger_seconds=0.25,
            recovery_success_count=5,
            recovery_window_seconds=60.0,
            clock=clock.monotonic,
            sleep_fn=clock.sleep,
        )
        limiter.record_rate_limit("1", attempt=0)
        self.assertTrue(limiter.degraded_serial)
        limiter.wait_before_request()
        for _ in range(4):
            limiter.record_success()
            self.assertTrue(limiter.degraded_serial)
        limiter.record_success()
        self.assertFalse(limiter.degraded_serial)
        self.assertIsNone(limiter.cooldown_until)

        # Subsequent wait_before_request does not sleep or re-arm cooldown
        before_sleeps = len(clock.sleeps)
        limiter.wait_before_request()
        self.assertEqual(len(clock.sleeps), before_sleeps)
        self.assertIsNone(limiter.cooldown_until)

        # 2) Recovers automatically after 60s without any 429
        clock2 = FakeClock(start=500.0)
        limiter2 = ProviderRateLimiter(
            concurrency=4,
            stagger_seconds=0.25,
            recovery_window_seconds=60.0,
            clock=clock2.monotonic,
            sleep_fn=clock2.sleep,
        )
        limiter2.record_rate_limit("1", attempt=0)
        self.assertTrue(limiter2.degraded_serial)
        clock2.now += 61.0
        self.assertFalse(limiter2.degraded_serial)
        limiter2.wait_before_request()
        self.assertIsNone(limiter2.cooldown_until)

    def test_acquire_slot_responds_to_cancel_while_blocked_on_slots_or_serial_lock(self):
        # 1) Cancel while waiting for concurrency slot
        limiter = ProviderRateLimiter(concurrency=1)
        cancel_ev = threading.Event()
        with limiter.acquire_slot():
            threading.Timer(0.05, cancel_ev.set).start()
            started = time.monotonic()
            with self.assertRaises(InterruptedError):
                with limiter.acquire_slot(cancel_check=cancel_ev.is_set):
                    pass
            self.assertLess(time.monotonic() - started, 0.5)

        # 2) Cancel while waiting on degraded serial lock
        limiter2 = ProviderRateLimiter(concurrency=4)
        limiter2.record_rate_limit("0", attempt=0)
        cancel_ev2 = threading.Event()
        with limiter2.acquire_slot():
            threading.Timer(0.05, cancel_ev2.set).start()
            started2 = time.monotonic()
            with self.assertRaises(InterruptedError):
                with limiter2.acquire_slot(cancel_check=cancel_ev2.is_set):
                    pass
            self.assertLess(time.monotonic() - started2, 0.5)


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
                    {
                        "name": "qwen3.5:9b",
                        "model": "qwen3.5:9b",
                        "details": {"parameter_size": "9B"},
                    },
                ]
            },
        )
        models = list_ollama_models("http://127.0.0.1:11434/v1", timeout=5, session=session)
        session.get.assert_called_once_with("http://127.0.0.1:11434/api/tags", timeout=5, allow_redirects=False)
        self.assertEqual([m["modelId"] for m in models], ["qwen2.5:7b", "llava:latest", "deepseek-r1:8b", "qwen3.5:9b"])
        self.assertEqual(models[0]["displayName"], "qwen2.5:7b (7.6B)")
        self.assertTrue(models[1]["hasVision"])
        self.assertTrue(models[2]["enableThinking"])
        self.assertTrue(models[3]["hasVision"])


def _mock_sse_response(lines, *, status_code: int = 200, content_type: str = "text/event-stream; charset=utf-8"):
    resp = MagicMock()
    resp.status_code = status_code
    resp.ok = 200 <= status_code < 300
    resp.headers = {"Content-Type": content_type}
    resp.iter_lines.return_value = iter(lines)
    resp.text = "\n".join(lines)
    return resp


class TestLLMStreaming(unittest.TestCase):
    def test_openai_chat_stream_reasoning_content_and_fragmented_tool_calls(self):
        platform = {"id": "deepseek", "baseUrl": "https://api.deepseek.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_chat"}
        model = {"id": "deepseek/deepseek-reasoner", "modelId": "deepseek-reasoner", "displayName": "DeepSeek R1"}
        sse_lines = [
            'data: {"choices":[{"delta":{"reasoning_content":"先分析"}}]}',
            'data: {"choices":[{"delta":{"reasoning_content":"再作答"}}]}',
            'data: {"choices":[{"delta":{"content":"你好，"}}]}',
            'data: {"choices":[{"delta":{"content":"世界！"}}]}',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"chaoxing_list_courses","arguments":"{\\"a\\""}}]}}]}',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":": 1}"}}]}}]}',
            'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":20,"total_tokens":70}}',
            "data: [DONE]",
        ]
        session = MagicMock()
        session.post.return_value = _mock_sse_response(sse_lines)
        deltas = []
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda kind, chunk: deltas.append((kind, chunk)),
        )
        self.assertEqual(res.reasoning, "先分析再作答")
        self.assertEqual(res.content, "你好，世界！")
        self.assertEqual(res.usage["total_tokens"], 70)
        self.assertEqual(res.tool_calls, [{"id": "call_1", "name": "chaoxing_list_courses", "arguments": {"a": 1}}])
        self.assertEqual(deltas, [("reasoning", "先分析"), ("reasoning", "再作答"), ("text", "你好，"), ("text", "世界！")])

    def test_anthropic_stream_thinking_text_and_tool_use(self):
        platform = {"id": "anthropic", "baseUrl": "https://api.anthropic.com/v1", "apiKey": "sk-ant", "apiProtocol": "anthropic"}
        model = {"id": "anthropic/claude-3-7-sonnet", "modelId": "claude-3-7-sonnet", "displayName": "Claude"}
        sse_lines = [
            "event: message_start",
            'data: {"type":"message_start","message":{"usage":{"input_tokens":88}}}',
            "event: content_block_start",
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"思考中"}}',
            "event: content_block_start",
            'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"答案是 A"}}',
            "event: content_block_start",
            'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"ai_search_bank"}}',
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"keyword\\":\\"高数\\"}"}}',
            "event: message_delta",
            'data: {"type":"message_delta","usage":{"output_tokens":32}}',
        ]
        session = MagicMock()
        session.post.return_value = _mock_sse_response(sse_lines)
        deltas = []
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda kind, chunk: deltas.append((kind, chunk)),
        )
        self.assertEqual(res.reasoning, "思考中")
        self.assertEqual(res.content, "答案是 A")
        self.assertEqual(res.usage, {"input_tokens": 88, "output_tokens": 32})
        self.assertEqual(res.tool_calls, [{"id": "tu_1", "name": "ai_search_bank", "arguments": {"keyword": "高数"}}])
        self.assertEqual(deltas, [("reasoning", "思考中"), ("text", "答案是 A")])

    def test_openai_responses_stream_reasoning_text_and_function_call(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_responses"}
        model = {"id": "openai/o3-mini", "modelId": "o3-mini", "displayName": "o3-mini"}
        sse_lines = [
            'data: {"type":"response.reasoning_summary_text.delta","delta":"推理步骤"}',
            'data: {"type":"response.output_text.delta","delta":"最终结论"}',
            'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","call_id":"call_r1","type":"function_call","name":"ai_get_study_overview"}}',
            'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{}"}',
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":40,"output_tokens":15,"total_tokens":55}}}',
        ]
        session = MagicMock()
        session.post.return_value = _mock_sse_response(sse_lines)
        deltas = []
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda kind, chunk: deltas.append((kind, chunk)),
        )
        self.assertEqual(res.reasoning, "推理步骤")
        self.assertEqual(res.content, "最终结论")
        self.assertEqual(res.usage["total_tokens"], 55)
        self.assertEqual(res.tool_calls, [{"id": "call_r1", "name": "ai_get_study_overview", "arguments": {}}])
        self.assertEqual(deltas, [("reasoning", "推理步骤"), ("text", "最终结论")])

    def test_stream_mid_flight_cancellation_and_non_sse_fallback(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_chat"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        # 1) Mid-stream cancellation closes response immediately
        cancel_ev = threading.Event()
        stream_resp = _mock_sse_response([
            'data: {"choices":[{"delta":{"content":"第一段"}}]}',
            'data: {"choices":[{"delta":{"content":"不应读取"}}]}',
        ])
        session = MagicMock()
        session.post.return_value = stream_resp

        def on_delta(_kind, _chunk):
            cancel_ev.set()

        with self.assertRaises(ModelCallError) as ctx:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=0,
                session=session,
                rate_limiter=ProviderRateLimiter(concurrency=2),
                cancel_check=cancel_ev.is_set,
                on_delta=on_delta,
            )
        self.assertIn("已取消", str(ctx.exception))
        stream_resp.close.assert_called()

        # 2) Non-SSE HTTP 200 JSON response is parsed directly without issuing a duplicate POST
        session2 = MagicMock()
        non_sse_resp = _mock_response(
            200,
            {"choices": [{"message": {"content": "非流式直接解析响应"}}]},
            headers={"Content-Type": "application/json"},
        )
        session2.post.return_value = non_sse_resp
        deltas2 = []
        res2 = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session2,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda k, c: deltas2.append((k, c)),
        )
        self.assertEqual(res2.content, "非流式直接解析响应")
        self.assertEqual(session2.post.call_count, 1)
        self.assertEqual(deltas2, [("text", "非流式直接解析响应")])

    def test_sse_stream_utf8_without_charset_header_does_not_mojibake_or_split_on_0x85(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_chat"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        # Includes UTF-8 characters whose bytes contain 0x85 (e.g. 情=E6 83 85, 全=E5 85 A8, 内=E5 86 85),
        # which `requests.iter_lines(decode_unicode=True)` with default ISO-8859-1 both garbles and splits on U+0085.
        text_chunks = [
            "一、当前状态与全部内容情况：",
            "本地题库总题数 1928 题（100% 为 AI 题目）。",
        ]
        reasoning_chunk = "先核对学习总览情况与关联数据。"
        raw_sse = (
            "\ufeff"
            + f"data: {json.dumps({'choices': [{'delta': {'reasoning_content': reasoning_chunk}}]}, ensure_ascii=False)}\n\n"
            + f"data: {json.dumps({'choices': [{'delta': {'content': text_chunks[0]}}]}, ensure_ascii=False)}\n\n"
            + f"data: {json.dumps({'choices': [{'delta': {'content': text_chunks[1]}}]}, ensure_ascii=False)}\n\n"
            + "data: [DONE]\n\n"
        ).encode("utf-8")

        resp = requests.Response()
        resp.status_code = 200
        resp.headers["Content-Type"] = "text/event-stream"  # No charset parameter!
        resp.encoding = get_encoding_from_headers(resp.headers)
        self.assertEqual(resp.encoding, "ISO-8859-1")
        resp.raw = io.BytesIO(raw_sse)
        resp.raw.decode_content = True

        session = MagicMock()
        session.post.return_value = resp
        deltas = []
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "查看学习总览"}],
            retry_count=0,
            session=session,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda kind, chunk: deltas.append((kind, chunk)),
        )
        self.assertEqual(res.reasoning, reasoning_chunk)
        self.assertEqual(res.content, "".join(text_chunks))
        self.assertEqual(
            deltas,
            [
                ("reasoning", reasoning_chunk),
                ("text", text_chunks[0]),
                ("text", text_chunks[1]),
            ],
        )

    def test_non_stream_text_plain_utf8_json_without_charset_header(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_chat"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        resp = requests.Response()
        resp.status_code = 200
        resp.headers["Content-Type"] = "text/plain"  # `requests` defaults this to ISO-8859-1
        resp.encoding = get_encoding_from_headers(resp.headers)
        resp._content = json.dumps(
            {"choices": [{"message": {"content": "非流式中文回复：学习情况正常"}}]},
            ensure_ascii=False,
        ).encode("utf-8")

        session = MagicMock()
        session.post.return_value = resp
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session,
            rate_limiter=ProviderRateLimiter(concurrency=2),
        )
        self.assertEqual(res.content, "非流式中文回复：学习情况正常")

    def test_gpt6_uses_max_completion_tokens_in_openai_chat(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_chat"}
        model = {"id": "openai/gpt-6.2-sol", "modelId": "gpt-6.2-sol", "displayName": "GPT-6.2 Sol", "maxTokens": 2048}

        session = MagicMock()
        session.post.return_value = _mock_response(200, {"choices": [{"message": {"content": "ok"}}]})
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session,
            rate_limiter=ProviderRateLimiter(concurrency=2),
        )
        self.assertEqual(res.content, "ok")
        sent_payload = session.post.call_args.kwargs["json"]
        self.assertEqual(sent_payload["max_completion_tokens"], 2048)
        self.assertNotIn("max_tokens", sent_payload)

    def test_mid_stream_failure_after_partial_output_respects_on_stream_reset(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test", "apiProtocol": "openai_chat"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        def _broken_stream():
            yield b'data: {"choices":[{"delta":{"reasoning_content":"\xe6\x97\xa7\xe6\x80\x9d\xe8\x80\x83"}}]}'
            yield b'data: {"choices":[{"delta":{"content":"\xe6\x97\xa7\xe5\x8d\x8a\xe5\x8f\xa5"}}]}'
            raise requests.exceptions.ChunkedEncodingError("connection reset mid-stream")

        # 1) Without on_stream_reset: does NOT silently retry after emitting partial chunks
        broken_resp1 = MagicMock()
        broken_resp1.status_code = 200
        broken_resp1.ok = True
        broken_resp1.headers = {"Content-Type": "text/event-stream"}
        broken_resp1.iter_lines.side_effect = lambda decode_unicode=False: _broken_stream()

        session1 = MagicMock()
        session1.post.return_value = broken_resp1
        chunks1 = []
        with self.assertRaises(ModelCallError) as ctx:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=2,
                session=session1,
                rate_limiter=ProviderRateLimiter(concurrency=2),
                on_delta=lambda k, c: chunks1.append((k, c)),
            )
        self.assertFalse(ctx.exception.retryable)
        self.assertEqual(session1.post.call_count, 1)
        self.assertEqual(chunks1, [("reasoning", "旧思考"), ("text", "旧半句")])

        # 2) With on_stream_reset: invokes reset callback before retry so buffer never concatenates old+new
        broken_resp2 = MagicMock()
        broken_resp2.status_code = 200
        broken_resp2.ok = True
        broken_resp2.headers = {"Content-Type": "text/event-stream"}
        broken_resp2.iter_lines.side_effect = lambda decode_unicode=False: _broken_stream()

        good_resp = _mock_sse_response([
            'data: {"choices":[{"delta":{"reasoning_content":"新思考"}}]}',
            'data: {"choices":[{"delta":{"content":"完整新回复"}}]}',
            "data: [DONE]",
        ])
        session2 = MagicMock()
        session2.post.side_effect = [broken_resp2, good_resp]

        buf = {"text": "", "reasoning": ""}
        resets = []

        def on_delta(kind, chunk):
            buf[kind] += chunk

        def on_reset():
            resets.append(True)
            buf["text"] = ""
            buf["reasoning"] = ""

        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "hi"}],
            retry_count=1,
            session=session2,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=on_delta,
            on_stream_reset=on_reset,
        )
        self.assertEqual(session2.post.call_count, 2)
        self.assertEqual(len(resets), 1)
        self.assertEqual(res.content, "完整新回复")
        self.assertEqual(buf["text"], "完整新回复")
        self.assertEqual(buf["reasoning"], "新思考")

    def test_non_sse_http_200_parses_directly_for_anthropic_and_responses(self):
        # Anthropic JSON returned when streaming was requested -> 1 POST only
        anth_plat = {"id": "anthropic", "baseUrl": "https://api.anthropic.com/v1", "apiKey": "sk-ant", "apiProtocol": "anthropic"}
        anth_mod = {"id": "anthropic/claude-sonnet", "modelId": "claude-sonnet", "displayName": "Claude"}
        session_a = MagicMock()
        session_a.post.return_value = _mock_response(
            200,
            {"content": [{"type": "text", "text": "Anthropic 非流式正文"}], "usage": {"input_tokens": 10, "output_tokens": 5}},
            headers={"Content-Type": "application/json"},
        )
        res_a = call_model(
            anth_plat,
            anth_mod,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session_a,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda _k, _c: None,
        )
        self.assertEqual(res_a.content, "Anthropic 非流式正文")
        self.assertEqual(session_a.post.call_count, 1)

        # OpenAI Responses JSON returned when streaming was requested -> 1 POST only
        resp_plat = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-oai", "apiProtocol": "openai_responses"}
        resp_mod = {"id": "openai/o3-mini", "modelId": "o3-mini", "displayName": "o3-mini"}
        session_r = MagicMock()
        session_r.post.return_value = _mock_response(
            200,
            {"output_text": "Responses 非流式正文", "usage": {"total_tokens": 25}},
            headers={"Content-Type": "application/json"},
        )
        res_r = call_model(
            resp_plat,
            resp_mod,
            [{"role": "user", "content": "hi"}],
            retry_count=0,
            session=session_r,
            rate_limiter=ProviderRateLimiter(concurrency=2),
            on_delta=lambda _k, _c: None,
        )
        self.assertEqual(res_r.content, "Responses 非流式正文")
        self.assertEqual(session_r.post.call_count, 1)


class TestTask33PoolingAndBoundedState(unittest.TestCase):
    def test_http_session_pool_reuse_and_shutdown_cleanup(self):
        from api.ai import shutdown_ai_runtime
        from api.ai.llm import close_llm_http_sessions, get_llm_http_session
        from api.ai.search import close_search_http_sessions, get_search_http_session

        close_llm_http_sessions()
        close_search_http_sessions()
        try:
            s1 = get_llm_http_session()
            s2 = get_llm_http_session()
            self.assertIs(s1, s2)
            adapter = s1.get_adapter("https://api.openai.com")
            self.assertEqual(adapter._pool_connections, 16)
            self.assertEqual(adapter._pool_maxsize, 32)

            q1 = get_search_http_session()
            q2 = get_search_http_session()
            self.assertIs(q1, q2)
            s_adapter = q1.get_adapter("https://api.tavily.com")
            self.assertEqual(s_adapter._pool_connections, 16)
            self.assertEqual(s_adapter._pool_maxsize, 32)

            # Different threads get isolated pooled sessions, all closed on shutdown_ai_runtime()
            worker_sessions = []

            def worker():
                worker_sessions.append((get_llm_http_session(), get_search_http_session()))

            t = threading.Thread(target=worker)
            t.start()
            t.join(timeout=5.0)
            self.assertEqual(len(worker_sessions), 1)
            self.assertIsNot(worker_sessions[0][0], s1)
            self.assertIsNot(worker_sessions[0][1], q1)

            shutdown_ai_runtime()
            s3 = get_llm_http_session()
            q3 = get_search_http_session()
            self.assertIsNot(s3, s1)
            self.assertIsNot(q3, q1)
        finally:
            close_llm_http_sessions()
            close_search_http_sessions()

    def test_rate_limiter_registry_and_search_circuit_breaker_lru_ttl_bounds(self):
        from api.ai.rate_limit import ProviderRateLimiterRegistry
        from api.ai.search import _CircuitBreaker

        # 1) ProviderRateLimiterRegistry LRU cap & TTL expiry
        clock = FakeClock(start=100.0)
        reg = ProviderRateLimiterRegistry(max_entries=3, entry_ttl_seconds=60.0, clock=clock.monotonic)
        reg.get("p1")
        clock.now += 1.0
        reg.get("p2")
        clock.now += 1.0
        reg.get("p3")
        clock.now += 1.0
        # Touch p1 so p2 becomes least-recently-used
        reg.get("p1")
        clock.now += 1.0
        reg.get("p4")
        self.assertEqual(set(reg._limiters.keys()), {"p1", "p3", "p4"})

        # Advance past TTL -> stale entries evicted on next access
        clock.now += 120.0
        reg.get("p5")
        self.assertEqual(set(reg._limiters.keys()), {"p5"})

        # 2) _CircuitBreaker LRU cap & TTL expiry
        breaker = _CircuitBreaker(max_entries=3, entry_ttl_seconds=30.0)
        now = [1000.0]
        from unittest.mock import patch

        with patch("api.ai.search.time.monotonic", side_effect=lambda: now[0]):
            breaker.record_failure(("tavily", "k1"), hard=False, reason="err1")
            now[0] += 1.0
            breaker.record_failure(("tavily", "k2"), hard=False, reason="err2")
            now[0] += 1.0
            breaker.record_failure(("tavily", "k3"), hard=False, reason="err3")
            now[0] += 1.0
            # Touch k1 so k2 is evicted on 4th entry
            breaker.check_open(("tavily", "k1"))
            now[0] += 1.0
            breaker.record_failure(("tavily", "k4"), hard=False, reason="err4")
            self.assertEqual(set(breaker._state.keys()), {("tavily", "k1"), ("tavily", "k3"), ("tavily", "k4")})

            now[0] += 60.0
            breaker.check_open(("tavily", "k5"))
            self.assertEqual(len(breaker._state), 0)

    def test_agent_run_manager_max_concurrency_and_stale_run_reaping(self):
        from api.ai.agent_runs import AgentRunManager

        # 1) Max concurrent runs limit rejects overflow cleanly
        mgr = AgentRunManager(max_concurrent_runs=2, max_running_ttl=60.0)
        release = threading.Event()
        started = [threading.Event(), threading.Event()]

        def make_runner(idx):
            def _run(on_event=None, cancel_event=None):
                started[idx].set()
                release.wait(timeout=3.0)
                return {"ok": True}
            return _run

        try:
            r1 = mgr.start_run(make_runner(0))
            r2 = mgr.start_run(make_runner(1))
            self.assertTrue(started[0].wait(timeout=2.0))
            self.assertTrue(started[1].wait(timeout=2.0))
            with self.assertRaises(ValueError) as ctx:
                mgr.start_run(lambda on_event=None, cancel_event=None: {"ok": True})
            self.assertIn("上限", str(ctx.exception))
        finally:
            release.set()
            mgr.cancel_run(r1["runId"])
            mgr.cancel_run(r2["runId"])

        # 2) Hung/stale running task past max_running_ttl is automatically reaped
        fast_mgr = AgentRunManager(max_concurrent_runs=1, max_running_ttl=0.06)
        hang_release = threading.Event()
        hang_started = threading.Event()

        def hung_runner(on_event=None, cancel_event=None):
            hang_started.set()
            hang_release.wait(timeout=3.0)
            return {"ok": True}

        try:
            hung = fast_mgr.start_run(hung_runner)
            self.assertTrue(hang_started.wait(timeout=2.0))
            time.sleep(0.09)
            snap = fast_mgr.poll_run(hung["runId"])
            self.assertEqual(snap["status"], "error")
            self.assertIn("超时", snap["error"])
            # Slot freed after reaping -> new run can start immediately
            fresh = fast_mgr.start_run(lambda on_event=None, cancel_event=None: {"ok": True})
            self.assertEqual(fresh["status"], "running")
        finally:
            hang_release.set()

    def test_llm_refactored_call_once_stream_parsers_and_unified_question_types(self):
        import api.ai.llm as llm_mod
        from api.ai.prompts import normalize_question_type
        from api.ai.repos.helpers import QUESTION_TYPE_ALIASES, _normalize_question_type_for_match

        # 1) Dead code _strip_code_fence removed
        self.assertFalse(hasattr(llm_mod, "_strip_code_fence"))

        # 2) _call_once reuses _build_protocol_request across all 3 protocols
        for proto, expected_suffix, resp_body in (
            ("openai_chat", "/chat/completions", {"choices": [{"message": {"content": "chat-ok"}}]}),
            ("openai_responses", "/responses", {"output_text": "resp-ok"}),
            ("anthropic", "/messages", {"content": [{"type": "text", "text": "anth-ok"}]}),
        ):
            with self.subTest(proto=proto):
                plat = {"id": "p", "baseUrl": "https://api.example.com/v1", "apiKey": "sk-test", "apiProtocol": proto}
                mod = {"id": "p/m1", "modelId": "m1", "displayName": "M1"}
                session = MagicMock()
                session.post.return_value = _mock_response(200, resp_body)
                res = call_model(
                    plat,
                    mod,
                    [{"role": "user", "content": "hi"}],
                    retry_count=0,
                    session=session,
                    rate_limiter=ProviderRateLimiter(concurrency=2),
                )
                self.assertTrue(res.content.endswith("-ok"))
                called_url = session.post.call_args.args[0]
                self.assertTrue(called_url.endswith(expected_suffix))

        # 3) Per-protocol stream parsers registered and usable directly
        self.assertEqual(set(llm_mod._STREAM_CHUNK_PARSERS.keys()), {"anthropic", "openai_responses", "openai_chat"})

        # 4) Single source of truth for question type normalization between prompts and repos
        for raw, expected in QUESTION_TYPE_ALIASES.items():
            self.assertEqual(normalize_question_type(raw), expected)
            self.assertEqual(_normalize_question_type_for_match(raw), expected)
        self.assertEqual(normalize_question_type(""), "single")
        self.assertEqual(_normalize_question_type_for_match(""), "")


if __name__ == "__main__":
    unittest.main()
