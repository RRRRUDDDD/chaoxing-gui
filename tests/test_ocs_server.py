"""Security and contract tests for LocalOcsServer (token auth, auto-token, CORS)."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import MagicMock

from api.ai.config import AIConfigStore
from api.ai.ocs_server import LocalOcsServer, is_trusted_ocs_origin


class TestLocalOcsOriginAllowlist(unittest.TestCase):
    def test_allows_chaoxing_https_and_localhost(self):
        for origin in [
            "https://mooc1.chaoxing.com",
            "https://mooc2-ans.chaoxing.com",
            "https://chaoxing.com",
            "https://i.xuexi365.com",
            "https://xuexi365.com",
            "http://127.0.0.1:5173",
            "http://localhost:3000",
            "https://localhost:8443",
        ]:
            self.assertTrue(is_trusted_ocs_origin(origin), f"should allow {origin}")

    def test_rejects_untrusted_and_malformed_origins(self):
        for origin in [
            "",
            "null",
            "http://mooc1.chaoxing.com",
            "https://evil.example.com",
            "https://chaoxing.com.evil.com",
            "https://notchaoxing.com",
            "https://mooc1.chaoxing.com@evil.com",
            "https://mooc1.chaoxing.com/path",
            "https://mooc1.chaoxing.com?x=1",
            "https://mooc1.chaoxing.com#frag",
            "file:///C:/Users/test/index.html",
            "chrome-extension://abcdefghijklmnop",
        ]:
            self.assertFalse(is_trusted_ocs_origin(origin), f"should reject {origin}")


class TestLocalOcsServerSecurity(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.cfg = AIConfigStore(os.path.join(self._tmpdir.name, "ai_config.json"))
        self.engine = MagicMock()
        self.engine.answer_question.return_value = {
            "ok": True,
            "answer": "A",
            "source": "local_db",
            "modelName": None,
            "requestId": "req-1",
        }
        self.server = LocalOcsServer(self.engine, self.cfg)

    def tearDown(self):
        self.server.stop()
        self._tmpdir.cleanup()

    def test_empty_token_fails_closed_with_401(self):
        client = self.server._build_app().test_client()
        resp = client.post("/query", json={"title": "1+1=?", "type": "single"})
        self.assertEqual(resp.status_code, 401)
        self.assertEqual(resp.get_json()["code"], 0)
        self.engine.answer_question.assert_not_called()

    def test_wrong_and_missing_tokens_rejected_with_401(self):
        self.cfg.update({"engine": {"localServerToken": "secret-token-123456"}})
        client = self.server._build_app().test_client()

        for headers, query_string in [
            ({}, ""),
            ({"Authorization": "Bearer wrong-token"}, ""),
            ({"Authorization": "Bearer 非ASCII令牌"}, ""),
            ({"X-AI-Token": "wrong"}, ""),
            ({}, "?token=wrong"),
        ]:
            resp = client.post(f"/query{query_string}", json={"title": "1+1=?"}, headers=headers)
            self.assertEqual(resp.status_code, 401, f"expected 401 for {headers} {query_string}")
        self.engine.answer_question.assert_not_called()

    def test_valid_token_via_headers_returns_200_and_query_token_rejected(self):
        self.cfg.update({"engine": {"localServerToken": "secret-token-123456"}})
        client = self.server._build_app().test_client()

        resp = client.post(
            "/query",
            json={"title": "1+1=?", "type": "single"},
            headers={"Authorization": "Bearer secret-token-123456"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["code"], 1)
        self.assertEqual(body["answer"], "A")

        resp2 = client.post(
            "/query",
            json={"title": "2+2=?"},
            headers={"X-AI-Token": "secret-token-123456"},
        )
        self.assertEqual(resp2.status_code, 200)

        resp3 = client.get(
            "/query?title=3%2B3",
            headers={"X-AI-Token": "secret-token-123456"},
        )
        self.assertEqual(resp3.status_code, 200)

        resp_query_token = client.get("/query?title=3%2B3&token=secret-token-123456")
        self.assertEqual(resp_query_token.status_code, 401)
        self.assertEqual(self.engine.answer_question.call_count, 3)

    def test_ensure_token_persists_random_token_and_populates_ocs_config(self):
        self.assertEqual(self.cfg.load()["engine"]["localServerToken"], "")
        token = self.server.ensure_token()
        self.assertGreaterEqual(len(token), 24)
        # Persisted in config store and idempotent on subsequent calls
        self.assertEqual(self.cfg.load()["engine"]["localServerToken"], token)
        self.assertEqual(self.server.ensure_token(), token)

        status = self.server.status()
        wrapper = json.loads(status["ocsConfigJson"])
        self.assertEqual(wrapper[0]["headers"].get("Authorization"), f"Bearer {token}")

    def test_cors_headers_only_reflected_for_trusted_origins(self):
        self.cfg.update({"engine": {"localServerToken": "secret-token-123456"}})
        client = self.server._build_app().test_client()

        # Trusted Chaoxing origin: preflight + query allowed with reflected origin
        preflight_ok = client.options("/query", headers={"Origin": "https://mooc1.chaoxing.com"})
        self.assertEqual(preflight_ok.status_code, 204)
        self.assertEqual(preflight_ok.headers.get("Access-Control-Allow-Origin"), "https://mooc1.chaoxing.com")
        self.assertEqual(preflight_ok.headers.get("Vary"), "Origin")

        query_ok = client.post(
            "/query",
            json={"title": "测试题"},
            headers={
                "Origin": "https://mooc1.chaoxing.com",
                "Authorization": "Bearer secret-token-123456",
            },
        )
        self.assertEqual(query_ok.status_code, 200)
        self.assertEqual(query_ok.headers.get("Access-Control-Allow-Origin"), "https://mooc1.chaoxing.com")

        # Untrusted third-party origin: preflight rejected with 403 and no ACAO header
        preflight_bad = client.options("/query", headers={"Origin": "https://evil.example.com"})
        self.assertEqual(preflight_bad.status_code, 403)
        self.assertIsNone(preflight_bad.headers.get("Access-Control-Allow-Origin"))

        health_bad = client.get("/health", headers={"Origin": "https://evil.example.com"})
        self.assertEqual(health_bad.status_code, 200)
        self.assertIsNone(health_bad.headers.get("Access-Control-Allow-Origin"))

        # Non-browser client (no Origin header) gets no wildcard ACAO header
        health_plain = client.get("/health")
        self.assertEqual(health_plain.status_code, 200)
        self.assertIsNone(health_plain.headers.get("Access-Control-Allow-Origin"))

    def test_start_generates_token_automatically(self):
        import socket

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            free_port = s.getsockname()[1]
        status = self.server.start(port=free_port)
        self.assertTrue(status["running"])
        token = self.cfg.load()["engine"]["localServerToken"]
        self.assertGreaterEqual(len(token), 24)
        wrapper = json.loads(status["ocsConfigJson"])
        self.assertEqual(wrapper[0]["headers"]["Authorization"], f"Bearer {token}")

    def test_rpc_toggle_server_preserves_or_generates_token(self):
        import socket
        from flask import Flask
        from api.ai.routes import create_ai_blueprint

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            free_port = s.getsockname()[1]

        app = Flask(__name__)
        app.register_blueprint(
            create_ai_blueprint(
                lambda: MagicMock(),
                lambda: self.cfg,
                lambda: self.engine,
                lambda: self.server,
            )
        )
        client = app.test_client()

        resp = client.post(
            "/api/ai/rpc",
            json={"action": "server.toggle", "params": {"enable": True, "port": free_port, "token": ""}},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["status"])
        self.assertTrue(body["data"]["running"])
        token = self.cfg.load()["engine"]["localServerToken"]
        self.assertGreaterEqual(len(token), 24)
        wrapper = json.loads(body["data"]["ocsConfigJson"])
        self.assertEqual(wrapper[0]["headers"]["Authorization"], f"Bearer {token}")


if __name__ == "__main__":
    unittest.main()
