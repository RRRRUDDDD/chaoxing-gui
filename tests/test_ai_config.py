"""Unit tests for AIConfigStore preset lossless refresh and platform discovery routes."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from flask import Flask

from api.ai.config import AIConfigStore, PRESET_VERSION, default_platforms, normalize_config
from api.ai.db import AIDB
from api.ai.engine import AIEngine
from api.ai.ocs_server import LocalOcsServer
from api.ai.routes import create_ai_blueprint


class TestAIConfigPresetRefresh(unittest.TestCase):
    def test_preset_version_upgrade_refreshes_builtin_models_losslessly(self):
        # Simulate an older config (no presetVersion) missing a built-in DeepSeek model,
        # containing a user-added model, a custom platform, and explicit user selections.
        old_config = {
            "platforms": [
                {
                    "id": "deepseek",
                    "name": "DeepSeek",
                    "displayName": "My DeepSeek",
                    "baseUrl": "https://api.deepseek.com/v1",
                    "apiProtocol": "openai_chat",
                    "apiKey": "sk-user-deepseek",
                    "enabled": True,
                    "isPreset": True,
                    "models": [
                        {
                            "id": "deepseek/deepseek-chat",
                            "modelId": "deepseek-chat",
                            "displayName": "DeepSeek Custom Label",
                            "temperature": 0.7,
                        },
                        {
                            "id": "deepseek/my-custom-finetune",
                            "modelId": "my-custom-finetune",
                            "displayName": "My Finetune",
                        },
                    ],
                },
                {
                    "id": "custom_123",
                    "name": "My Private Proxy",
                    "displayName": "My Private Proxy",
                    "baseUrl": "https://proxy.example.com/v1",
                    "apiProtocol": "openai_chat",
                    "apiKey": "sk-custom",
                    "enabled": True,
                    "isPreset": False,
                    "models": [
                        {
                            "id": "custom_123/my-model",
                            "modelId": "my-model",
                            "displayName": "My Model",
                        }
                    ],
                },
            ],
            "selectedTextModels": ["deepseek/my-custom-finetune", "custom_123/my-model"],
            "selectedSummaryModels": ["deepseek/deepseek-chat"],
        }

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = os.path.join(tmpdir, "ai_config.json")
            with open(cfg_path, "w", encoding="utf-8") as fp:
                json.dump(old_config, fp, ensure_ascii=False)

            store = AIConfigStore(cfg_path)
            loaded = store.load()

            self.assertEqual(loaded["presetVersion"], PRESET_VERSION)

            ds = next(p for p in loaded["platforms"] if p["id"] == "deepseek")
            # User key, display name, custom model, and model parameter edits are preserved
            self.assertEqual(ds["apiKey"], "sk-user-deepseek")
            self.assertEqual(ds["displayName"], "My DeepSeek")
            ds_models = {m["id"]: m for m in ds["models"]}
            self.assertIn("deepseek/my-custom-finetune", ds_models)
            self.assertEqual(ds_models["deepseek/deepseek-chat"]["displayName"], "DeepSeek Custom Label")
            self.assertEqual(ds_models["deepseek/deepseek-chat"]["temperature"], 0.7)
            # Newly added built-in models from presets are inserted ahead of legacy/custom entries
            self.assertIn("deepseek/deepseek-flash", ds_models)
            self.assertIn("deepseek/deepseek-v4-pro", ds_models)

            # Custom platform and user selections remain untouched
            custom = next((p for p in loaded["platforms"] if p["id"] == "custom_123"), None)
            self.assertIsNotNone(custom)
            self.assertEqual(custom["apiKey"], "sk-custom")
            self.assertEqual(loaded["selectedTextModels"], ["deepseek/my-custom-finetune", "custom_123/my-model"])
            self.assertEqual(loaded["selectedSummaryModels"], ["deepseek/deepseek-chat"])

            # Missing built-in preset platforms (e.g. openai, ollama) are appended
            preset_ids = {p["id"] for p in default_platforms()}
            loaded_ids = {p["id"] for p in loaded["platforms"]}
            self.assertTrue(preset_ids.issubset(loaded_ids))

    def test_preset_upgrade_replaces_unmodified_unused_legacy_models_and_keeps_selected(self):
        v2_config = {
            "presetVersion": 2,
            "platforms": [
                {
                    "id": "openai",
                    "name": "OpenAI",
                    "displayName": "OpenAI",
                    "baseUrl": "https://api.openai.com/v1",
                    "apiProtocol": "openai_chat",
                    "apiKey": "sk-openai-user",
                    "enabled": True,
                    "isPreset": True,
                    "models": [
                        {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o (视觉)", "temperature": 0.2, "maxTokens": 4096},
                        {"id": "openai/gpt-4o-mini", "modelId": "gpt-4o-mini", "displayName": "GPT-4o mini (视觉)", "temperature": 0.2, "maxTokens": 4096},
                        {"id": "openai/o3-mini", "modelId": "o3-mini", "displayName": "o3-mini (推理)", "temperature": 0.2, "maxTokens": 8192},
                    ],
                },
                {
                    "id": "gemini",
                    "name": "Gemini",
                    "displayName": "Google Gemini",
                    "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
                    "apiProtocol": "openai_chat",
                    "apiKey": "sk-gemini-user",
                    "enabled": True,
                    "isPreset": True,
                    "models": [
                        {"id": "gemini/gemini-2.5-flash", "modelId": "gemini-2.5-flash", "displayName": "Gemini 2.5 Flash (视觉)", "hasVision": True, "temperature": 0.2, "maxTokens": 4096},
                        {"id": "gemini/gemini-2.5-pro", "modelId": "gemini-2.5-pro", "displayName": "Gemini 2.5 Pro (视觉+推理)", "hasVision": True, "temperature": 0.2, "maxTokens": 8192},
                    ],
                },
                {
                    "id": "moonshot",
                    "name": "Moonshot",
                    "displayName": "Moonshot Kimi",
                    "baseUrl": "https://api.moonshot.cn/v1",
                    "apiProtocol": "openai_chat",
                    "apiKey": "",
                    "enabled": True,
                    "isPreset": True,
                    "models": [
                        {"id": "moonshot/moonshot-v1-8k", "modelId": "moonshot-v1-8k", "displayName": "Moonshot v1 8K", "temperature": 0.2, "maxTokens": 4096},
                    ],
                },
            ],
            "selectedVisionModel": "gemini/gemini-2.5-flash",
        }

        upgraded = normalize_config(v2_config)
        self.assertEqual(upgraded["presetVersion"], PRESET_VERSION)

        openai = next(p for p in upgraded["platforms"] if p["id"] == "openai")
        self.assertEqual(openai["apiKey"], "sk-openai-user")
        self.assertEqual([m["modelId"] for m in openai["models"]], ["gpt-6.2-sol", "gpt-6-luna", "gpt-6.3-astra"])

        gemini = next(p for p in upgraded["platforms"] if p["id"] == "gemini")
        gemini_ids = [m["id"] for m in gemini["models"]]
        self.assertEqual(gemini_ids[:3], ["gemini/gemini-4-hydrogen", "gemini/gemini-4-neon", "gemini/gemini-4-carbon"])
        self.assertIn("gemini/gemini-2.5-flash", gemini_ids)
        self.assertNotIn("gemini/gemini-2.5-pro", gemini_ids)
        self.assertEqual(upgraded["selectedVisionModel"], "gemini/gemini-2.5-flash")

        moonshot = next(p for p in upgraded["platforms"] if p["id"] == "moonshot")
        self.assertEqual([m["modelId"] for m in moonshot["models"]], ["kimi-k3.1-pro-highspeed", "kimi-k3.1-pro"])

    def test_same_preset_version_does_not_readd_deleted_builtin_models(self):
        cfg = normalize_config(None)
        ds = next(p for p in cfg["platforms"] if p["id"] == "deepseek")
        ds["models"] = [m for m in ds["models"] if m["id"] != "deepseek/deepseek-v4-pro"]
        reloaded = normalize_config(cfg)
        ds2 = next(p for p in reloaded["platforms"] if p["id"] == "deepseek")
        self.assertNotIn("deepseek/deepseek-v4-pro", [m["id"] for m in ds2["models"]])


class TestDiscoverModelsRoute(unittest.TestCase):
    def test_discover_models_endpoint_and_rpc_action(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "ai.db")) as db:
                cfg = AIConfigStore(os.path.join(tmpdir, "ai_config.json"))
                engine = AIEngine(db, cfg)
                server = LocalOcsServer(engine, cfg)
                app = Flask(__name__)
                app.register_blueprint(create_ai_blueprint(lambda: db, lambda: cfg, lambda: engine, lambda: server))
                client = app.test_client()

                fake_models = [{"modelId": "qwen2.5:14b", "displayName": "qwen2.5:14b (14B)", "hasVision": False, "enableThinking": False}]
                with patch("api.ai.routes.list_ollama_models", return_value=fake_models) as mock_list:
                    resp = client.post(
                        "/api/ai/platforms/discover-models",
                        json={"platformId": "ollama", "baseUrl": "http://127.0.0.1:11434/v1"},
                    )
                    self.assertEqual(resp.status_code, 200)
                    body = resp.get_json()
                    self.assertTrue(body["status"])
                    self.assertEqual(body["data"]["endpoint"], "http://127.0.0.1:11434/api/tags")
                    self.assertEqual(body["data"]["models"], fake_models)

                    rpc_resp = client.post(
                        "/api/ai/rpc",
                        json={"action": "platforms.discoverModels", "params": {"platformId": "ollama"}},
                    )
                    self.assertEqual(rpc_resp.status_code, 200)
                    self.assertTrue(rpc_resp.get_json()["status"])
                    self.assertEqual(mock_list.call_count, 2)

                # Invalid URL rejected with 400
                bad = client.post(
                    "/api/ai/platforms/discover-models",
                    json={"platformId": "ollama", "baseUrl": "file:///etc/passwd"},
                )
                self.assertEqual(bad.status_code, 400)
                self.assertFalse(bad.get_json()["status"])


if __name__ == "__main__":
    unittest.main()
