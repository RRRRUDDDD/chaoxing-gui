"""Unit tests for AI engine question normalization, prompts, and validation retries."""
from __future__ import annotations

import os
import tempfile
import unittest
from unittest.mock import patch

from api.answer import Tiku
from api.answer_check import check_answer, match_answer
from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import (
    AIEngine,
    build_question_prompt,
    normalize_question_type,
    validate_question_answer,
)
from api.ai.llm import ModelCallError, ModelCallResult
from api.ai.tiku_adapter import TikuHybrid


class TestQuestionTypeNormalization(unittest.TestCase):
    def test_shortanswer_and_code_4_normalize_to_short(self):
        for raw in ("shortanswer", "4", "short", "简答", "简答题", "论述", "论述题", "计算", "计算题"):
            with self.subTest(raw=raw):
                self.assertEqual(normalize_question_type(raw), "short")

        self.assertEqual(normalize_question_type("翻译"), "translation")
        self.assertEqual(normalize_question_type("翻译题"), "translation")

    def test_prompt_uses_short_and_translation_labels(self):
        short_prompt = build_question_prompt("请简述 TCP 三次握手。", "", normalize_question_type("shortanswer"))
        self.assertIn("【题目类型：简答题】", short_prompt)
        self.assertNotIn("通用题", short_prompt)

        code4_prompt = build_question_prompt("请简述 OSI 七层模型。", "", normalize_question_type("4"))
        self.assertIn("【题目类型：简答题】", code4_prompt)

        trans_prompt = build_question_prompt("Hello world", "", normalize_question_type("翻译"))
        self.assertIn("【题目类型：翻译题】", trans_prompt)

    def test_answer_check_and_tiku_adapter_consistent_for_short_and_shortanswer(self):
        tiku = Tiku()
        for kind in ("short", "shortanswer"):
            with self.subTest(kind=kind):
                self.assertTrue(check_answer("这是简答内容", kind, tiku))
                self.assertFalse(check_answer("   ", kind, tiku))
                self.assertEqual(match_answer("第一点；第二点", {"type": kind}).answer, "第一点；第二点")

        with tempfile.TemporaryDirectory() as tmpdir:
            db = AIDB(os.path.join(tmpdir, "ai.db"))
            cfg = AIConfigStore(os.path.join(tmpdir, "ai_config.json"))
            engine = AIEngine(db, cfg)
            hybrid = TikuHybrid(ai_engine=engine, config_store=cfg)
            hybrid._auto_save = True
            hybrid._save_to_local_bank(
                {"title": "简述操作系统的四大特征", "type": "shortanswer", "options": ""},
                "并发、共享、虚拟、异步",
                is_ai=False,
                model_name="OCS",
            )
            matched, status = engine.lookup_local(
                {"title": "简述操作系统的四大特征", "type": "shortanswer", "options": ""},
                allow_same_check=False,
            )
            self.assertEqual(status, "hit")
            self.assertIsNotNone(matched)
            self.assertEqual(matched["answer"], "并发、共享、虚拟、异步")

            # Legacy DB row stored as "shortanswer" also matches normalized "short" query
            db.save_question(
                {
                    "question": "什么是死锁",
                    "questionType": "shortanswer",
                    "answer": "多个进程循环等待资源",
                }
            )
            matched2, status2 = engine.lookup_local(
                {"title": "什么是死锁", "type": "4"},
                allow_same_check=False,
            )
            self.assertEqual(status2, "hit")
            self.assertIsNotNone(matched2)
            self.assertEqual(matched2["answer"], "多个进程循环等待资源")


class TestAnswerValidationAndCorrectionRetry(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-engine"
        cfg["selectedTextModels"] = ["deepseek/deepseek-chat"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["autoSaveToBank"] = True
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_choice_validation_correction_retry_succeeds_within_two_retries(self):
        seen_messages = []
        outputs = iter([
            ModelCallResult(content='{"answer":"无效选项X"}', model_name="DeepSeek"),
            ModelCallResult(content='{"answer":"另一个无效选项"}', model_name="DeepSeek"),
            ModelCallResult(content='{"answer":"传动角"}', model_name="DeepSeek"),
        ])

        def fake_call(platform, model, messages, **kwargs):
            seen_messages.append(list(messages))
            return next(outputs)

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res = self.engine.answer_question(
                {
                    "title": "凸轮机构从动件运动规律取决于（ ）。",
                    "type": "single",
                    "options": "A. 压力角\nB. 传动角\nC. 极力夹角\nD. 偏心距",
                },
                allow_local=False,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["answer"], "传动角")
        self.assertEqual(len(seen_messages), 3)
        self.assertIn("A/B/C/D", seen_messages[1][-1]["content"])
        self.assertEqual(res["modelResponses"][0]["correctionRetries"], 2)

    def test_completion_blank_count_mismatch_triggers_feedback_and_succeeds(self):
        seen_messages = []
        outputs = iter([
            ModelCallResult(content='{"answer":"北京###上海"}', model_name="DeepSeek"),
            ModelCallResult(content='{"answer":"北京###上海###广州"}', model_name="DeepSeek"),
        ])

        def fake_call(platform, model, messages, **kwargs):
            seen_messages.append(list(messages))
            return next(outputs)

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res = self.engine.answer_question(
                {
                    "id": "55",
                    "title": "请依次填写三个城市：___、___、___。",
                    "type": "completion",
                    "answerField": {
                        "answer55_0": "",
                        "answer55_1": "",
                        "answer55_2": "",
                    },
                },
                allow_local=False,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["answer"], "北京###上海###广州")
        self.assertEqual(len(seen_messages), 2)
        self.assertIn("本题共 3 个空", seen_messages[1][-1]["content"])
        self.assertIn("###", seen_messages[1][-1]["content"])

    def test_correction_retries_exhausted_returns_failure_and_does_not_cache(self):
        calls = 0

        def always_invalid(platform, model, messages, **kwargs):
            nonlocal calls
            calls += 1
            return ModelCallResult(content="我不知道该选什么", model_name="DeepSeek")

        with patch("api.ai.engine.call_model", side_effect=always_invalid):
            res = self.engine.answer_question(
                {
                    "title": "地球绕太阳公转一周约为 365 天。",
                    "type": "judgement",
                },
                allow_local=False,
            )

        self.assertFalse(res["ok"])
        self.assertEqual(calls, 3)  # 1 initial + 2 correction retries
        self.assertIn("答案校验失败", res["error"])
        self.assertEqual(self.db.list_questions()["total"], 0)

    def test_hard_errors_do_not_trigger_correction_retries(self):
        for status, code in ((401, "invalid_api_key"), (403, "permission_error"), (429, "insufficient_quota")):
            with self.subTest(status=status, code=code):
                calls = 0

                def fail_hard(platform, model, messages, **kwargs):
                    nonlocal calls
                    calls += 1
                    raise ModelCallError(
                        f"HTTP {status} error",
                        status_code=status,
                        retryable=False,
                        error_code=code,
                    )

                with patch("api.ai.engine.call_model", side_effect=fail_hard):
                    res = self.engine.answer_question(
                        {"title": "测试题", "type": "judgement"},
                        allow_local=False,
                    )
                self.assertFalse(res["ok"])
                self.assertEqual(calls, 1)

    def test_summary_model_also_runs_correction_retry(self):
        cfg = self.cfg.load()
        cfg["selectedSummaryModels"] = ["deepseek/deepseek-reasoner"]
        self.cfg.save(cfg)

        summary_calls = 0

        def fake_call(platform, model, messages, **kwargs):
            nonlocal summary_calls
            if model["id"] == "deepseek/deepseek-reasoner":
                summary_calls += 1
                if summary_calls == 1:
                    return ModelCallResult(content='{"answer":"无此选项"}', model_name="DeepSeek Reasoner")
                return ModelCallResult(content='{"answer":"键盘###鼠标"}', model_name="DeepSeek Reasoner")
            return ModelCallResult(content='{"answer":"键盘###鼠标"}', model_name="DeepSeek Chat")

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res = self.engine.answer_question(
                {
                    "title": "下列属于输入设备的有？",
                    "type": "multiple",
                    "options": "A. 键盘\nB. 显示器\nC. 鼠标\nD. 打印机",
                },
                allow_local=False,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["answer"], "键盘###鼠标")
        self.assertIn("总结复核", res["modelName"])
        self.assertEqual(summary_calls, 2)

    def test_validate_question_answer_helper(self):
        ok, _ = validate_question_answer("正确", {"type": "judgement"})
        self.assertTrue(ok)
        ok2, msg2 = validate_question_answer("也许吧", {"type": "judgement"})
        self.assertFalse(ok2)
        self.assertIn("正确", msg2)


if __name__ == "__main__":
    unittest.main()
