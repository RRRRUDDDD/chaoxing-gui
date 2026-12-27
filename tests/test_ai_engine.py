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
            with AIDB(os.path.join(tmpdir, "ai.db")) as db:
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
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["autoSaveToBank"] = True
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
        self.db.close()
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
        cfg["selectedSummaryModels"] = ["deepseek/deepseek-v4-pro"]
        self.cfg.save(cfg)

        summary_calls = 0

        def fake_call(platform, model, messages, **kwargs):
            nonlocal summary_calls
            if model["id"] == "deepseek/deepseek-v4-pro":
                summary_calls += 1
                if summary_calls == 1:
                    return ModelCallResult(content='{"answer":"无此选项"}', model_name="DeepSeek V4 Pro")
                return ModelCallResult(content='{"answer":"键盘###鼠标"}', model_name="DeepSeek V4 Pro")
            return ModelCallResult(content='{"answer":"键盘###鼠标"}', model_name="DeepSeek V4.1 Flash")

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

        matching_q = {
            "id": "m1",
            "type": "matching",
            "options": "第1组 1 苹果\n第1组 2 书\n第2组 A book\n第2组 B apple",
        }
        for variant in ("1:B;2:A", "1：B；2：A", "1->B\n2->A", "1-B; 2-A", "1—B；2—A"):
            with self.subTest(variant=variant):
                ok_m, _ = validate_question_answer(variant, matching_q)
                self.assertTrue(ok_m)


class TestVisionFallbackDeduplication(unittest.TestCase):
    SAMPLE_PNG = (
        "data:image/png;base64,"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="
    )

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-deepseek"
        cfg["platforms"][1]["apiKey"] = "sk-openai"
        cfg["selectedVisionModel"] = "openai/gpt-6.2-sol"
        cfg["selectedTextModels"] = ["openai/gpt-6.2-sol"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["enableVisionForImages"] = True
        cfg["engine"]["autoSaveToBank"] = False
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
        self.db.close()
        self.tmpdir.cleanup()

    def test_vision_validation_failure_with_same_single_model_limits_text_fallback_to_one_call(self):
        calls = []

        def fake_call(platform, model, messages, **kwargs):
            has_images = any(isinstance(m, dict) and m.get("images") for m in messages)
            calls.append((platform["id"], model["id"], has_images))
            return ModelCallResult(content='{"answer":"无效答案"}', model_name=model["displayName"])

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res = self.engine.answer_question(
                {
                    "title": "看图判断",
                    "type": "judgement",
                    "images": [self.SAMPLE_PNG],
                },
                allow_local=False,
            )

        self.assertFalse(res["ok"])
        vision_calls = [c for c in calls if c[2]]
        text_calls = [c for c in calls if not c[2]]
        self.assertEqual(len(vision_calls), 3)  # 1 initial + 2 correction retries
        self.assertEqual(len(text_calls), 1)    # capped to 1 text-only downgrade (max_correction_retries=0)
        self.assertEqual(res["modelResponses"][0]["correctionRetries"], 0)

    def test_vision_api_error_allows_full_same_model_text_fallback_with_correction_retries(self):
        calls = []
        text_outputs = iter([
            ModelCallResult(content='{"answer":"先答错一次"}', model_name="GPT-6.2 Sol"),
            ModelCallResult(content='{"answer":"正确"}', model_name="GPT-6.2 Sol"),
        ])

        def fake_call(platform, model, messages, **kwargs):
            has_images = any(isinstance(m, dict) and m.get("images") for m in messages)
            calls.append((platform["id"], model["id"], has_images))
            if has_images:
                raise ModelCallError("model does not support image input", status_code=400, retryable=False)
            return next(text_outputs)

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res = self.engine.answer_question(
                {
                    "title": "看图判断",
                    "type": "judgement",
                    "images": [self.SAMPLE_PNG],
                },
                allow_local=False,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["answer"], "正确")
        self.assertEqual(res["source"], "ai")
        vision_calls = [c for c in calls if c[2]]
        text_calls = [c for c in calls if not c[2]]
        self.assertEqual(len(vision_calls), 1)
        self.assertEqual(len(text_calls), 2)  # full correction retries still active on API/capability error

    def test_vision_validation_failure_excludes_failed_model_when_other_base_models_exist(self):
        cfg = self.cfg.load()
        cfg["selectedTextModels"] = ["openai/gpt-6.2-sol", "deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        calls = []

        def fake_call(platform, model, messages, **kwargs):
            has_images = any(isinstance(m, dict) and m.get("images") for m in messages)
            calls.append((platform["id"], model["id"], has_images))
            if model["id"] == "openai/gpt-6.2-sol":
                return ModelCallResult(content='{"answer":"无效答案"}', model_name=model["displayName"])
            return ModelCallResult(content='{"answer":"正确"}', model_name=model["displayName"])

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            res = self.engine.answer_question(
                {
                    "title": "看图判断",
                    "type": "judgement",
                    "images": [self.SAMPLE_PNG],
                },
                allow_local=False,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["answer"], "正确")
        self.assertEqual(res["source"], "ai")
        vision_calls = [c for c in calls if c[2]]
        text_calls = [c for c in calls if not c[2]]
        self.assertEqual(len(vision_calls), 3)
        self.assertEqual(text_calls, [("deepseek", "deepseek/deepseek-flash", False)])


class TestBatchAnsweringAndDynamicPrompt(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-batch"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        cfg["platforms"][1]["apiKey"] = "sk-test-vision"
        cfg["selectedVisionModel"] = "openai/gpt-6.2-sol"
        cfg["engine"]["enabled"] = True
        cfg["engine"]["autoSaveToBank"] = True
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
        self.db.close()
        self.tmpdir.cleanup()

    def test_dynamic_system_prompt_only_includes_present_question_types(self):
        from api.ai.engine import build_batch_system_prompt

        single_only = build_batch_system_prompt(["single", "single"])
        self.assertIn("【单选题规则】", single_only)
        self.assertNotIn("【多选题规则】", single_only)
        self.assertNotIn("【判断题规则】", single_only)
        self.assertNotIn("【填空题规则】", single_only)
        self.assertNotIn("【简答题规则】", single_only)

        mixed = build_batch_system_prompt(["multiple", "4", "judgement", "multiple"])
        self.assertIn("【多选题规则】", mixed)
        self.assertIn("【判断题规则】", mixed)
        self.assertIn("【简答题规则】", mixed)
        self.assertNotIn("【单选题规则】", mixed)
        self.assertEqual(mixed.count("【多选题规则】"), 1)

    def test_material_aware_batching_sends_shared_material_once_and_separates_different_materials(self):
        import json

        captured_calls = []

        def fake_call(platform, model, messages, **kwargs):
            captured_calls.append((platform["id"], model["id"], list(messages)))
            payload = json.loads(messages[1]["content"])
            answers = []
            for q in payload["questions"]:
                if q["type"] == "单选题":
                    answers.append({"id": q["id"], "answer": "甲"})
                else:
                    answers.append({"id": q["id"], "answer": "正确"})
            return ModelCallResult(content=json.dumps(answers, ensure_ascii=False), model_name="DeepSeek")

        questions = [
            {"id": "1", "title": "材料A问题1", "type": "single", "options": "A. 甲\nB. 乙", "material": "这是共享阅读材料A"},
            {"id": "2", "title": "材料A问题2", "type": "single", "options": "A. 甲\nB. 乙", "passage": "这是共享阅读材料A"},
            {"id": "3", "title": "材料B问题1", "type": "judgement", "options": "", "shared_material": "这是阅读材料B"},
            {"id": "4", "title": "材料B问题2", "type": "judgement", "options": "", "material": "这是阅读材料B"},
            {"id": "5", "title": "无材料题1", "type": "judgement", "options": ""},
            {"id": "6", "title": "无材料题2", "type": "judgement", "options": ""},
        ]

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            results = self.engine.answer_questions_batch(questions, batch_size=5, allow_local=False)

        self.assertEqual(len(results), 6)
        self.assertTrue(all(r["ok"] and r["source"] == "ai_batch" for r in results))
        # 3 multi-item batches: [1,2] (material A), [3,4] (material B), [5,6] (no material)
        self.assertEqual(len(captured_calls), 3)

        # First batch: material A appears once in payload, only single rule in system prompt
        sys0, user0 = captured_calls[0][2][0]["content"], captured_calls[0][2][1]["content"]
        self.assertIn("【单选题规则】", sys0)
        self.assertNotIn("【判断题规则】", sys0)
        self.assertEqual(user0.count("这是共享阅读材料A"), 1)
        self.assertEqual([q["id"] for q in json.loads(user0)["questions"]], ["1", "2"])

        # Second batch: material B, only judgement rule
        sys1, user1 = captured_calls[1][2][0]["content"], captured_calls[1][2][1]["content"]
        self.assertIn("【判断题规则】", sys1)
        self.assertNotIn("【单选题规则】", sys1)
        self.assertEqual(user1.count("这是阅读材料B"), 1)
        self.assertEqual([q["id"] for q in json.loads(user1)["questions"]], ["3", "4"])

        # Third batch: no material key
        user2_json = json.loads(captured_calls[2][2][1]["content"])
        self.assertNotIn("material", user2_json)
        self.assertEqual([q["id"] for q in user2_json["questions"]], ["5", "6"])

        # Auto-saved to local SQLite
        self.assertEqual(self.db.list_questions()["total"], 6)

    def test_image_questions_route_to_single_vision_pipeline_while_text_questions_batch(self):
        import json

        batch_calls = 0
        vision_calls = 0

        def fake_call(platform, model, messages, **kwargs):
            nonlocal batch_calls, vision_calls
            if model["id"] == "openai/gpt-6.2-sol":
                vision_calls += 1
                return ModelCallResult(content='{"answer":"图答案"}', model_name="GPT-6.2 Sol")
            batch_calls += 1
            payload = json.loads(messages[1]["content"])
            return ModelCallResult(
                content=json.dumps([{"id": q["id"], "answer": "正确"} for q in payload["questions"]], ensure_ascii=False),
                model_name="DeepSeek",
            )

        questions = [
            {"id": "t1", "title": "纯文本题1", "type": "judgement", "options": ""},
            {
                "id": "img1",
                "title": "看图作答",
                "type": "short",
                "options": "",
                "images": ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="],
            },
            {"id": "t2", "title": "纯文本题2", "type": "judgement", "options": ""},
        ]

        with patch("api.ai.engine.call_model", side_effect=fake_call):
            results = self.engine.answer_questions_batch(questions, batch_size=5, allow_local=False)

        self.assertEqual(batch_calls, 1)
        self.assertEqual(vision_calls, 1)
        self.assertEqual(results[0]["source"], "ai_batch")
        self.assertEqual(results[1]["source"], "ai_vision")
        self.assertEqual(results[1]["answer"], "图答案")
        self.assertEqual(results[2]["source"], "ai_batch")

    def test_batch_retries_up_to_two_times_and_succeeds_on_correction(self):
        seen = []
        responses = iter([
            ModelCallResult(content='[{"id":"1","answer":"正确"}]', model_name="DeepSeek"),  # missing id=2
            ModelCallResult(content='[{"id":"1","answer":"正确"},{"id":"2","answer":"不知道"}]', model_name="DeepSeek"),  # invalid judgement
            ModelCallResult(content='[{"id":"1","answer":"正确"},{"id":"2","answer":"错误"}]', model_name="DeepSeek"),  # valid!
        ])

        def fake_call(platform, model, messages, **kwargs):
            seen.append(list(messages))
            return next(responses)

        questions = [
            {"id": "1", "title": "题1", "type": "judgement"},
            {"id": "2", "title": "题2", "type": "judgement"},
        ]
        with patch("api.ai.engine.call_model", side_effect=fake_call):
            results = self.engine.answer_questions_batch(questions, batch_size=5, allow_local=False)

        self.assertEqual(len(seen), 3)
        self.assertIn("缺少题号：2", seen[1][-1]["content"])
        self.assertIn("题号 2 校验失败", seen[2][-1]["content"])
        self.assertEqual([r["answer"] for r in results], ["正确", "错误"])
        self.assertTrue(all(r["source"] == "ai_batch" for r in results))

    def test_failed_batch_falls_back_to_single_question_pipeline(self):
        batch_attempts = 0
        single_calls = 0

        def fake_call(platform, model, messages, **kwargs):
            nonlocal batch_attempts, single_calls
            if "JSON 数组" in messages[0]["content"]:
                batch_attempts += 1
                return ModelCallResult(content="not valid json at all", model_name="DeepSeek")
            single_calls += 1
            return ModelCallResult(content='{"answer":"正确"}', model_name="DeepSeek")

        questions = [
            {"id": "1", "title": "降级题1", "type": "judgement"},
            {"id": "2", "title": "降级题2", "type": "judgement"},
        ]
        with patch("api.ai.engine.call_model", side_effect=fake_call):
            results = self.engine.answer_questions_batch(questions, batch_size=5, allow_local=False)

        # 1 initial + 2 retries = 3 batch calls, then 2 single-question fallback calls
        self.assertEqual(batch_attempts, 3)
        self.assertEqual(single_calls, 2)
        self.assertTrue(all(r["ok"] and r["answer"] == "正确" and r["source"] == "ai" for r in results))

    def test_partial_acceptance_keeps_valid_batch_answers_and_only_falls_back_failed_item(self):
        import json

        batch_prompts = []
        single_titles = []

        def fake_call(platform, model, messages, **kwargs):
            if "JSON 数组" in messages[0]["content"]:
                batch_prompts.append(list(messages))
                if len(batch_prompts) == 1:
                    # 4 valid + 1 invalid (id="3")
                    payload = [
                        {"id": "1", "answer": "正确"},
                        {"id": "2", "answer": "错误"},
                        {"id": "3", "answer": "不确定"},
                        {"id": "4", "answer": "正确"},
                        {"id": "5", "answer": "错误"},
                    ]
                    return ModelCallResult(content=json.dumps(payload, ensure_ascii=False), model_name="DeepSeek")
                # Subsequent retries still fail on id="3"
                return ModelCallResult(content='[{"id":"3","answer":"还是不确定"}]', model_name="DeepSeek")

            # Single-question fallback call
            single_titles.append(messages[-1]["content"])
            return ModelCallResult(content='{"answer":"正确"}', model_name="DeepSeek")

        questions = [
            {"id": str(i), "title": f"五题批次之题{i}", "type": "judgement"}
            for i in range(1, 6)
        ]
        with patch("api.ai.engine.call_model", side_effect=fake_call):
            results = self.engine.answer_questions_batch(questions, batch_size=5, allow_local=False)

        # 1 initial + 2 retries for id="3" only
        self.assertEqual(len(batch_prompts), 3)
        retry_prompt = batch_prompts[1][-1]["content"]
        self.assertIn("3", retry_prompt)
        self.assertIn("无需重复输出已通过校验的题号", retry_prompt)
        for accepted_id in ("1", "2", "4", "5"):
            self.assertNotIn(f"题号 {accepted_id} 校验失败", retry_prompt)

        # Only 1 single-question fallback call (for id="3")
        self.assertEqual(len(single_titles), 1)
        self.assertIn("五题批次之题3", single_titles[0])

        # 4 items keep ai_batch, 1 item has ai
        self.assertEqual([r["source"] for r in results], ["ai_batch", "ai_batch", "ai", "ai_batch", "ai_batch"])
        self.assertEqual([r["answer"] for r in results], ["正确", "错误", "正确", "正确", "错误"])
        self.assertEqual(self.db.list_questions()["total"], 5)

    def test_single_item_batch_bypasses_solve_text_batch_and_calls_single_pipeline(self):
        single_calls = []

        def fake_single(q_info, **kwargs):
            single_calls.append(q_info["id"])
            return {
                "ok": True,
                "id": str(q_info.get("id") or ""),
                "answer": "正确",
                "source": "ai",
                "modelName": "DeepSeek",
                "durationMs": 1,
            }

        with patch("api.ai.batch_solver.solve_text_batch", side_effect=AssertionError("should not batch 1 item")), \
             patch.object(self.engine, "answer_question", side_effect=fake_single):
            results = self.engine.answer_questions_batch(
                [{"id": "solo-1", "title": "孤立单题", "type": "judgement"}],
                batch_size=5,
                allow_local=False,
            )

        self.assertEqual(single_calls, ["solo-1"])
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["source"], "ai")
        self.assertEqual(results[0]["answer"], "正确")

    def test_batch_timeout_scales_with_item_count_and_caps_at_120s(self):
        import json

        seen_timeouts = []

        def fake_call(platform, model, messages, **kwargs):
            seen_timeouts.append(kwargs.get("timeout"))
            payload = json.loads(messages[1]["content"])
            return ModelCallResult(
                content=json.dumps([{"id": q["id"], "answer": "正确"} for q in payload["questions"]], ensure_ascii=False),
                model_name="DeepSeek",
            )

        # 5 items with default modelTimeout=45 -> 45 + 10*(5-1) = 85
        q5 = [{"id": str(i), "title": f"超时缩放5题-{i}", "type": "judgement"} for i in range(1, 6)]
        with patch("api.ai.engine.call_model", side_effect=fake_call):
            self.engine.answer_questions_batch(q5, batch_size=5, allow_local=False)

        # 10 items with modelTimeout=45 -> min(120, 45 + 10*(10-1)) = 120
        q10 = [{"id": str(i), "title": f"超时缩放10题-{i}", "type": "judgement"} for i in range(1, 11)]
        with patch("api.ai.engine.call_model", side_effect=fake_call):
            self.engine.answer_questions_batch(q10, batch_size=10, allow_local=False)

        self.assertEqual(seen_timeouts, [85, 120])


class TestWebSearchCircuitBreaker(unittest.TestCase):
    def setUp(self):
        from api.ai import search as search_mod

        self.search_mod = search_mod
        search_mod.reset_search_circuit_breaker()
        with search_mod._cache._lock:
            search_mod._cache._store.clear()

    def tearDown(self):
        self.search_mod.reset_search_circuit_breaker()
        with self.search_mod._cache._lock:
            self.search_mod._cache._store.clear()

    def test_hard_http_432_opens_circuit_and_recovers_on_key_change_or_reset(self):
        from unittest.mock import Mock

        session = Mock()
        session.post.return_value = Mock(
            ok=False,
            status_code=432,
            text='{"detail":{"error":"This request exceeds your plan\'s set usage limit."}}',
        )
        cfg_old = {"provider": "tavily", "tavilyApiKey": "tvly-secret-old-key"}

        first = self.search_mod.perform_web_search("什么是操作系统的虚拟内存", cfg_old, session=session)
        self.assertEqual(first["status"], "error")
        self.assertEqual(session.post.call_count, 1)
        self.assertEqual(session.post.call_args.kwargs["timeout"], self.search_mod.SEARCH_TIMEOUT_S)
        self.assertEqual(self.search_mod.SEARCH_TIMEOUT_S, (5, 10))

        # Plaintext API key must never be stored in breaker keys
        for prov, fp in self.search_mod._circuit_breaker._state.keys():
            self.assertEqual(prov, "tavily")
            self.assertNotIn("tvly-secret-old-key", fp)

        # Second call with same key is short-circuited without HTTP POST
        second = self.search_mod.perform_web_search("什么是死锁", cfg_old, session=session)
        self.assertEqual(second["status"], "skipped")
        self.assertEqual(second["reason"], "circuit_open")
        self.assertEqual(session.post.call_count, 1)

        # Switching API key immediately resumes requests
        session.post.return_value = Mock(
            ok=True,
            status_code=200,
            json=lambda: {"answer": "新密钥正常返回", "results": []},
        )
        cfg_new = {"provider": "tavily", "tavilyApiKey": "tvly-secret-new-key"}
        third = self.search_mod.perform_web_search("什么是死锁", cfg_new, session=session)
        self.assertEqual(third["status"], "success")
        self.assertEqual(session.post.call_count, 2)

        # Resetting circuit breaker also unlocks the original key immediately
        self.search_mod.reset_search_circuit_breaker()
        fourth = self.search_mod.perform_web_search("什么是进程调度", cfg_old, session=session)
        self.assertEqual(fourth["status"], "success")
        self.assertEqual(session.post.call_count, 3)

    def test_three_consecutive_timeouts_open_short_circuit_and_probe_after_cooldown(self):
        from unittest.mock import Mock
        import requests

        now = [1000.0]
        session = Mock()
        session.post.side_effect = requests.ReadTimeout("read timed out")
        cfg = {"provider": "tavily", "tavilyApiKey": "tvly-timeout-key"}

        with patch.object(self.search_mod.time, "monotonic", side_effect=lambda: now[0]):
            for idx in range(3):
                res = self.search_mod.perform_web_search(f"超时题目{idx}", cfg, session=session)
                self.assertEqual(res["status"], "error")
            self.assertEqual(session.post.call_count, 3)

            # 4th call within 180s cooldown skips HTTP
            now[0] += 30.0
            skipped = self.search_mod.perform_web_search("超时题目3", cfg, session=session)
            self.assertEqual(skipped["status"], "skipped")
            self.assertEqual(skipped["reason"], "circuit_open")
            self.assertEqual(session.post.call_count, 3)

            # After 180s cooldown expires, probe is allowed and clears breaker on success
            now[0] += 181.0
            session.post.side_effect = None
            session.post.return_value = Mock(
                ok=True,
                status_code=200,
                json=lambda: {"answer": "恢复正常", "results": []},
            )
            probed = self.search_mod.perform_web_search("超时题目4", cfg, session=session)
            self.assertEqual(probed["status"], "success")
            self.assertEqual(session.post.call_count, 4)


class TestCancelCheckPropagation(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-cancel"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"]
        cfg["selectedSummaryModels"] = ["deepseek/deepseek-flash"]
        cfg["engine"]["enabled"] = True
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
        self.db.close()
        self.tmpdir.cleanup()

    def test_solve_text_batch_and_answer_question_propagate_cancel_check_to_llm_and_voting(self):
        import threading
        import time

        # 1) answer_questions_batch propagates cancel_check into solve_text_batch -> llm_caller
        seen_cancel_fns = []
        cancel_ev = threading.Event()

        def batch_llm(platform, model, messages, **kwargs):
            cc = kwargs.get("cancel_check")
            seen_cancel_fns.append(cc)
            cancel_ev.set()
            if cc and cc():
                raise ModelCallError("任务已取消", retryable=False)
            return ModelCallResult(content='[{"id":"q1","answer":"A"},{"id":"q2","answer":"B"}]', model_name="DeepSeek")

        questions = [
            {"id": "q1", "title": "题目一", "type": "single", "options": "A. 1\nB. 2"},
            {"id": "q2", "title": "题目二", "type": "single", "options": "A. 1\nB. 2"},
        ]
        with patch("api.ai.engine.call_model", side_effect=batch_llm):
            results = self.engine.answer_questions_batch(
                questions,
                allow_local=False,
                cancel_check=cancel_ev.is_set,
            )
        self.assertEqual(len(seen_cancel_fns), 1)
        self.assertIsNotNone(seen_cancel_fns[0])
        self.assertTrue(all(r["source"] == "cancelled" for r in results))

        # 2) answer_question propagates cancel_check into multi-model voting pool and aborts promptly
        cancel_ev2 = threading.Event()
        voting_cancel_seen = []

        def slow_voting_llm(platform, model, messages, **kwargs):
            cc = kwargs.get("cancel_check")
            voting_cancel_seen.append(cc)
            for _ in range(100):
                if cc and cc():
                    raise ModelCallError("任务已取消", retryable=False)
                time.sleep(0.01)
            return ModelCallResult(content='{"answer":"正确"}', model_name=model["displayName"])

        threading.Timer(0.05, cancel_ev2.set).start()
        started = time.monotonic()
        with patch("api.ai.engine.call_model", side_effect=slow_voting_llm):
            res = self.engine.answer_question(
                {"title": "多模型取消传播测试", "type": "judgement"},
                allow_local=False,
                cancel_check=cancel_ev2.is_set,
            )
        elapsed = time.monotonic() - started
        self.assertFalse(res["ok"])
        self.assertEqual(res["source"], "cancelled")
        self.assertGreaterEqual(len(voting_cancel_seen), 1)
        self.assertTrue(all(fn is not None for fn in voting_cancel_seen))
        self.assertLess(elapsed, 0.8)


if __name__ == "__main__":
    unittest.main()
