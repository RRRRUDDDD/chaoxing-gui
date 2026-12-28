"""Unit tests for Lumi-inspired answer matching, cache/tiku resilience, AI failover, and adaptive vision."""
from __future__ import annotations

import json
import math
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests

from api import vision_ocr
from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import AIEngine
from api.ai.failover import (
    DEFAULT_FAILOVER_COOLDOWN_S,
    FailoverAction,
    ProviderFailoverState,
    classify_failover,
    is_content_filter_error,
    is_vision_refusal_error,
)
from api.ai.llm import ModelCallError, ModelCallResult, call_model
from api.ai.rate_limit import ProviderRateLimiter
from api.answer_check import (
    best_option_by_similarity,
    check_answer,
    check_judgement,
    exact_option,
    exact_options,
    is_an_option,
    match_answer,
    normalize_chars,
    parse_options,
)
from api.ocs_tiku import TikuOcs
from api.tiku_base import CacheDAO, Tiku


class PrecisionAnswerMatchingTests(unittest.TestCase):
    """Tests for Lumi matching.rs precision normalization, exact matching, and guards."""

    def test_cjk_radicals_supplement_and_nfkc_normalization(self):
        # Upstream #655: CJK Radicals Supplement chars map to standard CJK before NFKC.
        self.assertEqual(normalize_chars("⻛⻔⻋⻢⻣⻝⻜⻥⻦⻓⻅⻆⻚⻨⻩⻬⻮⻯⻰⻊⻁⻄⻉⻈"), "风门车马骨食飞鱼鸟长见角页麦黄齐齿龙龟足虎西贝讠")
        self.assertEqual(normalize_chars("⻗⻘⻤⺠⺮⺼⻌⻟ＡＢＣ１．５（Ｂ）"), "雨青鬼民竹肉辶饣ABC1.5(B)")

        q = {"type": "single", "options": "A. ⻛雨同舟\nB. ⻰⻜⻛舞\nC. ⻝古不化"}
        self.assertEqual(match_answer("风雨同舟", q).answer, "A")
        self.assertEqual(match_answer("龙飞风舞", q).answer, "B")
        self.assertEqual(match_answer("食古不化", q).answer, "C")

    def test_exact_raw_text_and_letter_win_before_stripping_or_fuzzing(self):
        pick = lambda opts, ans: match_answer(ans, {"type": "single", "options": opts}).answer

        # Core precision bugs prevented: "1" vs "10", "3.6" vs "36", "MB" vs "KB", "A B型" vs "AB型".
        self.assertEqual(pick("A 10\nB 1\nC 0", "1"), "B")
        self.assertEqual(pick("A 36\nB 3.6\nC 0.36", "3.6"), "B")
        self.assertEqual(pick("A KB\nB MB\nC GB", "MB"), "B")
        self.assertEqual(pick("A B型\nB A型\nC AB型", "A B型"), "A")
        self.assertEqual(pick("A Bob\nB Alice", "B"), "B")
        self.assertEqual(pick("A.尊重自然\nB.尊重自然、保护自然", "尊重自然、保护自然"), "B")
        self.assertEqual(pick("A 点面结合、标本兼治\nB 点面结合", "点面结合。"), "B")
        self.assertEqual(pick("A 上海\nB 北京", "B. 上海"), "A")
        self.assertEqual(pick("A a little\nB little\nC a few", "A little"), "A")
        self.assertEqual(pick("A take off\nB takeoff", "takeoff."), "B")
        self.assertEqual(pick("A a few\nB few", "答案：a few"), "A")
        self.assertEqual(pick("A 1.5\nB 15", "（A）1.5"), "A")
        self.assertEqual(pick("A 甲\nB 乙", "（B）"), "B")
        self.assertEqual(pick("A E\nB H\nC B", "B"), "B")
        self.assertEqual(pick("A mA\nB A\nC V", "A."), "A")

    def test_every_option_is_found_by_its_own_text_matrix(self):
        matrix = [
            "1.5|15|150|0.15",
            "KB|MB|GB|TB",
            "AB型|B型|A型|O型",
            "kg|g|mg|t",
            "mm|cm|m|km",
            "SRAM|DRAM|ROM|RAM",
            "AC|DC|AB|BC",
            "n-1|n|n+1|-1",
            "HTTP|TTP|FTP|TP",
            "x=1|x=-1|=1|x=0",
            ".5|5|0.5|50",
            "i++|++i|i+1|i",
            "a[0]|a(0)|a0|a",
            "<p>|</p>|<P/>|p",
            "3:2|32|2:3|23",
            "是。|是？|是|不是",
        ]
        labels = ["A", "B", "C", "D"]
        for spec in matrix:
            items = spec.split("|")
            for sep in (" ", ".", ". ", "、"):
                options_text = "\n".join(f"{lbl}{sep}{item}" for lbl, item in zip(labels, items))
                for lbl, item in zip(labels, items):
                    with self.subTest(spec=spec, sep=sep, item=item):
                        self.assertEqual(
                            match_answer(item, {"type": "single", "options": options_text}).answer,
                            lbl,
                        )

    def test_exact_options_for_multiple_choice_preserves_decimals_and_symbols(self):
        several = lambda opts, ans: match_answer(ans, {"type": "multiple", "options": opts}).answer

        self.assertEqual(several("A 1\nB 10\nC 0", "1\n0"), "AC")
        self.assertEqual(several("A 甲、乙\nB 甲\nC 乙", "甲、乙"), "A")
        self.assertEqual(several("A 1.5\nB 2.5\nC 1\nD 5", "1.5、2.5"), "AB")
        self.assertEqual(several("A 1.5\nB 5\nC 1\nD 15", "1.5。"), "A")
        self.assertEqual(several("A C++\nB C#\nC Java\nD Python", "C++、C#"), "AB")
        self.assertEqual(several("A 甲，乙\nB 甲\nC 丙，丁\nD 戊", "甲，乙#丙，丁"), "AC")
        self.assertEqual(several("A 甲\nB 乙\nC 丙", "A、C"), "AC")

        parsed = parse_options("A. 1.5\nB. 2.5\nC. 1\nD. 5")
        self.assertEqual(exact_options("1.5、2.5", parsed), ["A", "B"])
        self.assertEqual(exact_option("1.5。", parsed, several=True), "A")

    def test_is_an_option_guard_upstream_631(self):
        tiku = SimpleNamespace(
            true_list=["正确", "对", "True", "1"],
            false_list=["错误", "错", "False", "0"],
        )
        long_opts = "A 坚持独立负责、不参与国际组织的活动\nB 坚持党的领导\nC 对外开放"
        self.assertTrue(is_an_option("坚持独立负责、不参与国际组织的活动。", "single", long_opts))
        self.assertTrue(is_an_option("坚持独立负责、不参与国际组织活动", "single", long_opts))
        self.assertTrue(is_an_option("1", "single", "A 10\nB 1"))
        self.assertTrue(is_an_option("0", "multiple", "A 0\nB 1"))
        self.assertTrue(is_an_option("对", "single", "A 对\nB 错"))
        # check_answer with options preserves "对" when it is literally an option text.
        self.assertTrue(check_answer("对", "single", tiku, options="A 对\nB 错"))
        self.assertFalse(check_answer("对", "single", tiku, options=long_opts))

        # Non-options or multi-answers remain rejected.
        self.assertFalse(is_an_option("1", "single", "A 甲\nB 乙"))
        self.assertFalse(is_an_option("对", "single", long_opts))
        self.assertFalse(is_an_option("A、B", "single", long_opts))
        self.assertFalse(is_an_option("A、 B、C", "single", long_opts))
        self.assertFalse(is_an_option("苹果、香蕉", "single", "A 苹果\nB 香蕉"))
        self.assertFalse(is_an_option("第一\n第二", "single", "A 第一\nB 第二"))
        self.assertFalse(is_an_option("1\n2", "single", "A 12\nB 3"))
        self.assertFalse(is_an_option("", "single", long_opts))
        self.assertFalse(is_an_option("1", "single", ""))

    def test_judgement_returns_none_on_ambiguous_text_no_coin_flip(self):
        tiku = Tiku()
        tiku.true_list = ["正确", "对", "T", "True"]
        tiku.false_list = ["错误", "错", "F", "False"]

        self.assertIs(tiku.judgement_select("正确"), True)
        self.assertIs(tiku.judgement_select(" true "), True)
        self.assertIs(tiku.judgement_select("错误"), False)
        self.assertIs(tiku.judgement_select("FALSE"), False)
        self.assertIs(tiku.judgement_select("√"), True)
        self.assertIs(tiku.judgement_select("×"), False)
        for ambiguous in ("", "   ", "不确定", "可能是对的", "None", "null"):
            with self.subTest(ambiguous=ambiguous):
                self.assertIsNone(tiku.judgement_select(ambiguous))

        # Built-in fallback when lists are empty
        self.assertEqual(check_judgement("  True ", (), ()), 1)
        self.assertEqual(check_judgement("不正确", (), ()), 0)
        self.assertEqual(check_judgement("无法确定", (), ()), -1)

    def test_short_answer_similarity_threshold_tuning(self):
        # <=4 chars uses 0.75 threshold: "马克思" (3) vs "马克思主义" (5) -> ratio = 6/8 = 0.75
        opts = "A. 马克思主义\nB. 列宁主义"
        self.assertEqual(best_option_by_similarity("马克思", opts), "A")
        self.assertEqual(match_answer("马克思", {"type": "single", "options": opts}).answer, "A")
        self.assertEqual(
            match_answer("人工智能", {"type": "single", "options": "A. 人工智能学\nB. 机器学习"}).answer,
            "A",
        )
        # >4 chars requires 0.80 threshold (5/8 = 0.769 < 0.80)
        self.assertIsNone(
            best_option_by_similarity("中国近代史", "A. 中国近代史纲要论\nB. 世界现代史", threshold=0.80, short_threshold=0.75)
        )
        # ASCII short fragments remain strictly rejected in match_answer
        self.assertIsNone(match_answer("TCP", {"type": "single", "options": "A. TCP/IP\nB. UDP"}).answer)
        self.assertIsNone(match_answer("Because A", {"type": "single", "options": "A. Because\nB. Other"}).answer)


class CacheAndTikuResilienceTests(unittest.TestCase):
    """Tests for CacheDAO corruption recovery, literal None/null rejection, and slow-failure breaker."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.cache_path = Path(self.tmpdir.name) / "cache.json"

    def test_cache_rejects_and_ignores_literal_none_and_null_answers(self):
        # Pre-seed disk file with poisoned "None", "null", JSON null, empty, and one valid entry
        self.cache_path.write_text(
            json.dumps({
                "k_none_str": "None",
                "k_null_str": "null",
                "k_none_ws": "  None  ",
                "k_json_null": None,
                "k_empty": "   ",
                "k_valid": "真实答案",
            }, ensure_ascii=False),
            encoding="utf8",
        )
        dao = CacheDAO(str(self.cache_path), flush_every=1)
        self.assertIsNone(dao.get_cache("k_none_str"))
        self.assertIsNone(dao.get_cache("k_null_str"))
        self.assertIsNone(dao.get_cache("k_none_ws"))
        self.assertIsNone(dao.get_cache("k_json_null"))
        self.assertIsNone(dao.get_cache("k_empty"))
        self.assertEqual(dao.get_cache("k_valid"), "真实答案")

        # Attempting to cache "None", "null", None, or blank must be ignored
        for bad in ("None", "none", "NULL", " null ", "", "  ", None):
            dao.add_cache("new_bad", bad)  # type: ignore[arg-type]
        self.assertTrue(dao.flush())
        self.assertIsNone(dao.get_cache("new_bad"))
        on_disk = json.loads(self.cache_path.read_text(encoding="utf8"))
        self.assertNotIn("new_bad", on_disk)

    def test_cache_corrupted_json_partial_recovery_and_bak_backup(self):
        # 1) Partial recovery when valid JSON object is surrounded by garbage bytes
        self.cache_path.write_bytes(b"\xff\xfeGARBAGE{\"recovered\": \"ok\"}TRAILING_JUNK")
        dao_partial = CacheDAO(str(self.cache_path))
        self.assertEqual(dao_partial.get_cache("recovered"), "ok")

        # 2) Unrecoverable corruption creates timestamped .bak file and continues with empty cache
        broken_path = Path(self.tmpdir.name) / "broken_cache.json"
        broken_path.write_text("{not valid json at all", encoding="utf8")
        dao_broken = CacheDAO(str(broken_path))
        self.assertIsNone(dao_broken.get_cache("anything"))
        backups = list(broken_path.parent.glob("broken_cache.json.bak.*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(encoding="utf8"), "{not valid json at all")

        # New valid writes still persist atomically after recovery
        dao_broken.add_cache("fresh", "answer")
        self.assertTrue(dao_broken.flush())
        self.assertEqual(json.loads(broken_path.read_text(encoding="utf8")), {"fresh": "answer"})

    def test_tiku_query_rejects_literal_none_from_backend(self):
        dao = CacheDAO(str(self.cache_path), flush_every=1)
        tiku = Tiku()
        tiku._query = Mock(side_effect=["None", "null", "有效答案"])
        q = {"title": "测试题干", "type": "shortanswer", "options": ""}
        with patch.object(CacheDAO, "get_shared", return_value=dao):
            self.assertIsNone(tiku.query(q))
            self.assertIsNone(tiku.query(q))
            self.assertEqual(tiku.query(q), "有效答案")
        self.assertEqual(tiku._query.call_count, 3)

    def test_ocs_tiku_ignores_literal_none_and_fast_trips_on_slow_failures(self):
        wrapper = {
            "name": "测试外部题库",
            "url": "https://example.test/search",
            "method": "get",
            "contentType": "json",
            "data": {"q": "${title}"},
            "handler": "return r => [r.question, r.answer]",
        }
        bank = TikuOcs()
        self.addCleanup(bank.close)
        bank.config_set({"wrappers": [wrapper]})
        bank.init_tiku()

        # 1) Literal "None" answer is rejected unless an actual option has text "None"
        resp_none = Mock()
        resp_none.json.return_value = {"question": "Q", "answer": "None"}
        with patch.object(bank._session, "request", return_value=resp_none):
            self.assertIsNone(bank._query({"title": "Q", "type": "shortanswer", "options": ""}))
            self.assertEqual(
                bank._query({"title": "Q", "type": "single", "options": "A. None\nB. All"}),
                "None",
            )

        # 2) Slow failures (>= 8s) trip circuit in 2 consecutive failures instead of 3
        ticks = iter([100.0, 110.0, 200.0, 210.0])
        req_mock = Mock(side_effect=requests.Timeout("slow hang"))
        with patch.object(bank._session, "request", req_mock), \
                patch("api.ocs_tiku.time.monotonic", side_effect=lambda: next(ticks)):
            self.assertIsNone(bank._query({"title": "Q1"}))
            self.assertEqual(bank.query_diagnostics[0]["status"], "timeout")
            self.assertIsNone(bank._query({"title": "Q2"}))
            self.assertEqual(bank.query_diagnostics[0]["status"], "timeout")
            # 3rd call must be short-circuited immediately without hitting network
            self.assertIsNone(bank._query({"title": "Q3"}))
            self.assertEqual(bank.query_diagnostics[0]["status"], "circuit_open")
        self.assertEqual(req_mock.call_count, 2)


class AIFailoverClassificationTests(unittest.TestCase):
    """Tests for granular failover classification, Retry-After backoff, and reasoning OCR."""

    def test_classify_failover_decisions(self):
        # 401 / 403 / 404 / auth / quota -> permanent skip for rest of run
        for exc in (
            ModelCallError("HTTP 401", status_code=401, retryable=False),
            ModelCallError("HTTP 403", status_code=403, retryable=False),
            ModelCallError("HTTP 404", status_code=404, retryable=False),
            ModelCallError("quota", status_code=429, retryable=False, error_code="insufficient_quota"),
        ):
            with self.subTest(exc=str(exc)):
                dec = classify_failover(exc)
                self.assertEqual(dec.action, FailoverAction.SKIP_PERMANENT)
                self.assertTrue(math.isinf(dec.cooldown_seconds))

        # 429 / 402 / 408 / 5xx / timeout -> 300s cooldown
        for exc in (
            ModelCallError("rate limit", status_code=429, retryable=True),
            ModelCallError("payment required", status_code=402, retryable=False),
            ModelCallError("timeout", status_code=408, retryable=True),
            ModelCallError("server error", status_code=503, retryable=True),
            ModelCallError("network down", status_code=None, retryable=True),
        ):
            with self.subTest(exc=str(exc)):
                dec = classify_failover(exc)
                self.assertEqual(dec.action, FailoverAction.COOLDOWN)
                self.assertEqual(dec.cooldown_seconds, DEFAULT_FAILOVER_COOLDOWN_S)

        # 400 matching CONTENT_FILTER -> QuestionOnly (does NOT poison primary)
        for msg in (
            "Error code: 400 - data_inspection_failed: Input data may contain inappropriate content.",
            "内容审核未通过：输入包含敏感信息",
            "Blocked by content_filter moderation policy",
        ):
            with self.subTest(msg=msg):
                exc = ModelCallError(msg, status_code=400, retryable=False)
                dec = classify_failover(exc)
                self.assertEqual(dec.action, FailoverAction.QUESTION_ONLY)
                self.assertEqual(dec.cooldown_seconds, 0.0)
                self.assertFalse(is_vision_refusal_error(exc))

        # Ordinary 400 malformed request -> NONE (does NOT cooldown)
        for msg in ("invalid max_tokens", "unknown parameter foo"):
            exc = ModelCallError(msg, status_code=400, retryable=False)
            dec = classify_failover(exc)
            self.assertEqual(dec.action, FailoverAction.NONE)
            self.assertEqual(dec.cooldown_seconds, 0.0)

        # Image 400 is vision refusal, NOT content filter
        img_exc = ModelCallError("image too large", status_code=400, retryable=False)
        self.assertFalse(is_content_filter_error(400, "image too large"))
        self.assertTrue(is_vision_refusal_error(img_exc))
        self.assertEqual(classify_failover(img_exc).action, FailoverAction.NONE)

    def test_call_model_503_honors_retry_after_and_reasoning_list_content(self):
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-test"}
        model = {"id": "openai/reasoner", "modelId": "reasoner", "displayName": "Reasoner"}

        resp_503 = Mock(status_code=503, ok=False, headers={"Retry-After": "1.5"}, text="busy")
        resp_503.json.side_effect = ValueError("not json")
        resp_ok = Mock(status_code=200, ok=True, headers={})
        resp_ok.json.return_value = {
            "choices": [{
                "message": {
                    "content": "",
                    "reasoning_content": [{"text": "分析完毕："}, {"text": '{"answer":"正确"}'}],
                }
            }]
        }

        session = Mock()
        session.post.side_effect = [resp_503, resp_ok]
        sleeps = []
        with patch("api.ai.llm._cancellable_sleep", side_effect=lambda s, _cc=None: sleeps.append(s)):
            res = call_model(
                platform,
                model,
                [{"role": "user", "content": "q"}],
                retry_count=2,
                session=session,
                rate_limiter=ProviderRateLimiter(concurrency=2),
            )
        self.assertEqual(res.content, "")
        self.assertEqual(res.reasoning, '分析完毕：{"answer":"正确"}')
        self.assertEqual(sleeps, [1.5])

    def test_vision_ocr_falls_back_to_reasoning_content_when_content_empty(self):
        resp = Mock(status_code=200)
        resp.json.return_value = {
            "choices": [{"message": {"content": "", "reasoning_content": "$x^2 + y^2 = 1$"}}]
        }
        cfg = {"provider": "openai", "key": "sk-test", "model": "o-vision"}
        with vision_ocr.ocr_context(cfg), patch.object(vision_ocr._get_session(), "post", return_value=resp):
            res = vision_ocr.vision_ocr_result(b"\x89PNG\r\n\x1a\nfake")
        self.assertTrue(res.success)
        self.assertEqual(res.text, "$x^2 + y^2 = 1$")


class MultiProviderFailoverAndAdaptiveVisionTests(unittest.TestCase):
    """End-to-end AIEngine tests for multi-provider failover and adaptive vision refusal fallback."""

    SAMPLE_PNG = (
        "data:image/png;base64,"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="
    )

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.addCleanup(self.db.close)
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-deepseek"
        cfg["platforms"][1]["apiKey"] = "sk-openai"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash", "openai/gpt-6.2-sol"]
        cfg["selectedVisionModel"] = "openai/gpt-6.2-sol"
        cfg["engine"]["enabled"] = True
        cfg["engine"]["enableVisionForImages"] = True
        cfg["engine"]["autoSaveToBank"] = False
        self.cfg.save(cfg)
        self.now = [1000.0]
        self.failover = ProviderFailoverState(cooldown_seconds=300.0, clock=lambda: self.now[0])
        self.engine = AIEngine(self.db, self.cfg, failover_state=self.failover)

    def test_401_skips_primary_permanently_for_subsequent_questions(self):
        called = []

        def fake_call(platform, model, messages, **kwargs):
            called.append(model["id"])
            if model["id"] == "deepseek/deepseek-flash":
                raise ModelCallError("HTTP 401 unauthorized", status_code=401, retryable=False)
            return ModelCallResult(content='{"answer":"正确"}', model_id=model["id"], model_name=model["displayName"])

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            r1 = self.engine.answer_question({"title": "第一题", "type": "judgement"}, allow_local=False)
            r2 = self.engine.answer_question({"title": "第二题", "type": "judgement"}, allow_local=False)

        self.assertTrue(r1["ok"] and r2["ok"])
        # Q1 tries primary + backup; Q2 skips permanently-failed primary completely!
        self.assertEqual(called.count("deepseek/deepseek-flash"), 1)
        self.assertEqual(called.count("openai/gpt-6.2-sol"), 2)

    def test_transient_503_cooldown_skips_primary_then_recovers_after_window(self):
        called = []

        def fake_call(platform, model, messages, **kwargs):
            called.append(model["id"])
            if model["id"] == "deepseek/deepseek-flash" and self.now[0] < 1200.0:
                raise ModelCallError("HTTP 503 service unavailable", status_code=503, retryable=True)
            return ModelCallResult(content='{"answer":"正确"}', model_id=model["id"], model_name=model["displayName"])

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            r1 = self.engine.answer_question({"title": "Q1", "type": "judgement"}, allow_local=False)
            self.now[0] += 60.0  # still within 300s cooldown
            r2 = self.engine.answer_question({"title": "Q2", "type": "judgement"}, allow_local=False)
            self.now[0] += 300.0  # cooldown expired
            r3 = self.engine.answer_question({"title": "Q3", "type": "judgement"}, allow_local=False)

        self.assertTrue(r1["ok"] and r2["ok"] and r3["ok"])
        # Primary tried on Q1 (failed), skipped on Q2 (cooldown), retried on Q3 (recovered!)
        self.assertEqual(called.count("deepseek/deepseek-flash"), 2)
        self.assertEqual(called.count("openai/gpt-6.2-sol"), 3)

    def test_content_filter_400_fails_over_question_only_keeping_primary_active(self):
        called_batches = []

        def fake_call(platform, model, messages, **kwargs):
            called_batches.append((model["id"], messages[1]["content"]))
            if model["id"] == "deepseek/deepseek-flash" and "敏感题" in messages[1]["content"]:
                raise ModelCallError(
                    "Error code: 400 - data_inspection_failed: Input data may contain inappropriate content.",
                    status_code=400,
                    retryable=False,
                )
            payload = json.loads(messages[1]["content"])
            return ModelCallResult(
                content=json.dumps([{"id": q["id"], "answer": "正确"} for q in payload["questions"]], ensure_ascii=False),
                model_id=model["id"],
                model_name=model["displayName"],
            )

        batch1 = [
            {"id": "1", "title": "敏感题A", "type": "judgement"},
            {"id": "2", "title": "敏感题B", "type": "judgement"},
        ]
        batch2 = [
            {"id": "3", "title": "普通题A", "type": "judgement"},
            {"id": "4", "title": "普通题B", "type": "judgement"},
        ]
        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res1 = self.engine.answer_questions_batch(batch1, allow_local=False)
            res2 = self.engine.answer_questions_batch(batch2, allow_local=False)

        self.assertTrue(all(r["ok"] for r in res1 + res2))
        # Batch 1: primary refused by content filter -> immediately failed over to backup
        # Batch 2: primary was NOT cooled down -> handled batch 2 directly!
        self.assertEqual([m for m, _ in called_batches], [
            "deepseek/deepseek-flash",
            "openai/gpt-6.2-sol",
            "deepseek/deepseek-flash",
        ])

    def test_adaptive_vision_refusal_remembers_and_transcribes_with_url_cache(self):
        img_url = "https://p.ananas.chaoxing.com/formula-demo.png"
        cfg = self.cfg.load()
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        cfg["selectedVisionModel"] = "openai/gpt-6.2-sol"
        self.cfg.save(cfg)

        calls = []
        seen_text_prompts = []

        def fake_call(platform, model, messages, **kwargs):
            has_images = any(isinstance(m, dict) and m.get("images") for m in messages)
            calls.append((model["id"], has_images))
            if has_images:
                raise ModelCallError(
                    "HTTP 400: model does not support image_url input",
                    status_code=400,
                    retryable=False,
                )
            seen_text_prompts.append(messages[-1]["content"])
            return ModelCallResult(content='{"answer":"42"}', model_id=model["id"], model_name=model["displayName"])

        q1 = {
            "title": f"求图中公式结果：<img src='{img_url}'>",
            "type": "short",
            "_image_context": {"urls": [img_url]},
            "images": [self.SAMPLE_PNG],
        }
        q2 = {
            "title": f"第二题同样引用：<img src='{img_url}'>",
            "type": "short",
            "_image_context": {"urls": [img_url]},
            "images": [self.SAMPLE_PNG],
        }

        with patch("api.ai.engine.call_model", side_effect=fake_call), \
                patch("api.ai.engine.ocr_image_to_text", return_value="6 * 7 = ?") as mock_ocr:
            r1 = self.engine.answer_question(q1, allow_local=False)
            r2 = self.engine.answer_question(q2, allow_local=False)

        self.assertTrue(r1["ok"] and r2["ok"])
        self.assertEqual(r1["answer"], "42")
        self.assertEqual(r2["answer"], "42")
        # Vision model was only attempted ONCE (on q1); q2 skipped vision immediately!
        vision_calls = [c for c in calls if c[1]]
        text_calls = [c for c in calls if not c[1]]
        self.assertEqual(vision_calls, [("openai/gpt-6.2-sol", True)])
        self.assertEqual(len(text_calls), 2)
        # OCR transcription ran only ONCE and was cached for q2!
        mock_ocr.assert_called_once_with(img_url)
        for prompt in seen_text_prompts:
            self.assertIn("【图片1内容：6 * 7 = ?】", prompt)

        # Resetting run state forgets vision refusal & clears transcription cache
        self.engine.reset_run_state()
        self.assertFalse(self.failover.is_vision_refused({"id": "openai"}, {"id": "openai/gpt-6.2-sol"}))
        self.assertIsNone(self.failover.get_transcription(img_url))


if __name__ == "__main__":
    unittest.main()
