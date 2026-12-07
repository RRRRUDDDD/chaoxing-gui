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
        cfg["selectedTextModels"] = ["deepseek/deepseek-chat"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["autoSaveToBank"] = True
        self.cfg.save(cfg)
        self.engine = AIEngine(self.db, self.cfg)

    def tearDown(self):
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


if __name__ == "__main__":
    unittest.main()
