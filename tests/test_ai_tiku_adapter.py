"""Unit tests for TikuHybrid cooperation, validation, and shortanswer consistency."""
from __future__ import annotations

import os
import tempfile
import unittest
from unittest.mock import patch

from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import AIEngine
from api.ai.llm import ModelCallResult
from api.ai.tiku_adapter import TikuHybrid


class TestTikuHybridAdapter(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-hybrid"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["autoSaveToBank"] = True
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
        self.db.close()
        self.tmpdir.cleanup()

    def test_hybrid_retries_invalid_ai_output_and_succeeds(self):
        tiku = TikuHybrid(ai_engine=self.engine, config_store=self.cfg)
        tiku.config_set({"ai_enabled": True, "ai_priority": "local_ai_only"})
        tiku.init_tiku()

        responses = iter([
            ModelCallResult(content='{"answer":"不存在的选项"}', model_name="DeepSeek"),
            ModelCallResult(content='{"answer":"传动角"}', model_name="DeepSeek"),
        ])
        with patch("api.ai.engine.call_model", side_effect=lambda *a, **kw: next(responses)):
            ans = tiku._query(
                {
                    "id": "10",
                    "title": "凸轮机构从动件运动规律取决于？",
                    "type": "single",
                    "options": "A. 压力角\nB. 传动角\nC. 极力夹角",
                }
            )
        self.assertEqual(ans, "传动角")

    def test_hybrid_shortanswer_validates_and_reuses_local_cache(self):
        tiku = TikuHybrid(ai_engine=self.engine, config_store=self.cfg)
        tiku.config_set({"ai_enabled": True, "ai_priority": "local_ai_only"})
        tiku.init_tiku()

        q = {"id": "20", "title": "简述 TCP 与 UDP 的区别", "type": "shortanswer", "options": ""}
        with patch(
            "api.ai.engine.call_model",
            return_value=ModelCallResult(content='{"answer":"TCP 面向连接可靠传输，UDP 无连接不可靠但延迟低"}', model_name="DeepSeek"),
        ) as mock_call:
            ans1 = tiku._query(q)
            self.assertIn("TCP", ans1)
            self.assertEqual(mock_call.call_count, 1)

            # Second query hits local SQLite bank even with type="shortanswer" vs normalized "short"
            ans2 = tiku._query(q)
            self.assertEqual(ans2, ans1)
            self.assertEqual(mock_call.call_count, 1)

    def test_hybrid_query_batch_local_first_then_ocs_then_batched_ai_and_saves_to_sqlite(self):
        import json
        from unittest.mock import Mock
        from api.answer import CacheDAO

        # Seed q1 in local SQLite
        self.db.upsert_cached_answer(
            question="本地已缓存题",
            options="A. 甲\nB. 乙",
            question_type="single",
            answer="甲",
            model_name="本地题库",
            is_ai=False,
        )

        tiku = TikuHybrid(ai_engine=self.engine, config_store=self.cfg)
        tiku.config_set({"ai_enabled": True, "ai_priority": "local_ocs_ai", "batch_size": 5})
        tiku.init_tiku()

        # Attach a mock OCS that answers only q2
        mock_ocs = Mock()
        mock_ocs.query_diagnostics = []
        mock_ocs._query.side_effect = lambda q: "正确" if "OCS命中" in q["title"] else None
        tiku._ocs = mock_ocs

        questions = [
            {"id": "1", "title": "本地已缓存题", "type": "single", "options": "A. 甲\nB. 乙"},
            {"id": "2", "title": "OCS命中题", "type": "judgement", "options": ""},
            {"id": "3", "title": "AI批量题A", "type": "single", "options": "A. 红\nB. 蓝"},
            {"id": "4", "title": "AI批量题B", "type": "judgement", "options": ""},
        ]

        ai_calls = []

        def fake_call(platform, model, messages, **kwargs):
            ai_calls.append(messages)
            payload = json.loads(messages[1]["content"])
            out = []
            for item in payload["questions"]:
                out.append({"id": item["id"], "answer": "蓝" if item["id"] == "3" else "错误"})
            return ModelCallResult(content=json.dumps(out, ensure_ascii=False), model_name="DeepSeek")

        # Isolate shared CacheDAO so tests do not interfere
        isolated_cache = CacheDAO(os.path.join(self.tmpdir.name, "cache.json"))
        with patch("api.ai.tiku_adapter.CacheDAO.get_shared", return_value=isolated_cache), \
             patch("api.ai.engine.call_model", side_effect=fake_call):
            answers = tiku.query_batch(questions)

        self.assertEqual(answers, ["甲", "正确", "蓝", "错误"])
        # Only q3 and q4 sent to AI in ONE batch call
        self.assertEqual(len(ai_calls), 1)
        sent_ids = [item["id"] for item in json.loads(ai_calls[0][1]["content"])["questions"]]
        self.assertEqual(sent_ids, ["3", "4"])
        self.assertEqual([m["source"] for m in tiku.last_batch_meta], ["local", "ocs", "ai_batch", "ai_batch"])

        # Confirm new OCS and AI answers were persisted into local SQLite
        for title, qtype, opts, expected in (
            ("OCS命中题", "judgement", "", "正确"),
            ("AI批量题A", "single", "A. 红\nB. 蓝", "蓝"),
            ("AI批量题B", "judgement", "", "错误"),
        ):
            matched, status = self.engine.lookup_local({"title": title, "type": qtype, "options": opts}, allow_same_check=False)
            self.assertEqual(status, "hit")
            self.assertEqual(matched["answer"], expected)

    def test_hybrid_query_batch_partial_acceptance_persists_accepted_and_falls_back_only_failed(self):
        import json
        from api.answer import CacheDAO

        tiku = TikuHybrid(ai_engine=self.engine, config_store=self.cfg)
        tiku.config_set({"ai_enabled": True, "ai_priority": "local_ai_only", "batch_size": 5})
        tiku.init_tiku()

        questions = [
            {"id": "1", "title": "混合部分采纳题1", "type": "judgement", "options": ""},
            {"id": "2", "title": "混合部分采纳题2", "type": "judgement", "options": ""},
            {"id": "3", "title": "混合部分采纳题3", "type": "judgement", "options": ""},
        ]
        single_fallbacks = 0

        def fake_call(platform, model, messages, **kwargs):
            nonlocal single_fallbacks
            if "JSON 数组" in messages[0]["content"]:
                return ModelCallResult(
                    content=json.dumps([
                        {"id": "1", "answer": "正确"},
                        {"id": "2", "answer": "非法答案"},
                        {"id": "3", "answer": "错误"},
                    ], ensure_ascii=False),
                    model_name="DeepSeek",
                )
            single_fallbacks += 1
            return ModelCallResult(content='{"answer":"正确"}', model_name="DeepSeek")

        isolated_cache = CacheDAO(os.path.join(self.tmpdir.name, "cache_partial.json"))
        with patch("api.ai.tiku_adapter.CacheDAO.get_shared", return_value=isolated_cache), \
             patch("api.ai.engine.call_model", side_effect=fake_call):
            answers = tiku.query_batch(questions)

        self.assertEqual(answers, ["正确", "正确", "错误"])
        self.assertEqual(single_fallbacks, 1)
        self.assertEqual([m["source"] for m in tiku.last_batch_meta], ["ai_batch", "ai", "ai_batch"])


if __name__ == "__main__":
    unittest.main()
