"""Regression tests for Task 1.7: OCS body limit, query token disablement, and customHeaders secret redaction."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from api import privacy
from api.ai.config import AIConfigStore, default_config
from api.ai.ocs_server import LocalOcsServer, MAX_OCS_REQUEST_BYTES


class TestLocalOcsSecurityHardening(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.cfg = AIConfigStore(os.path.join(self._tmpdir.name, "ai_config.json"))
        self.cfg.update({"engine": {"localServerToken": "ocs-secret-token-abcdef"}})
        self.engine = MagicMock()
        self.engine.answer_question.return_value = {
            "ok": True,
            "answer": "B",
            "source": "local_db",
            "modelName": None,
            "requestId": "req-sec-1",
        }
        self.server = LocalOcsServer(self.engine, self.cfg)

    def tearDown(self):
        self.server.stop()
        self._tmpdir.cleanup()

    def test_max_content_length_configured_to_4_mib(self):
        app = self.server._build_app()
        self.assertEqual(MAX_OCS_REQUEST_BYTES, 4 * 1024 * 1024)
        self.assertEqual(app.config.get("MAX_CONTENT_LENGTH"), 4 * 1024 * 1024)

    def test_oversized_ocs_json_request_returns_413(self):
        app = self.server._build_app()
        client = app.test_client()
        oversized_payload = json.dumps({"title": "A" * (MAX_OCS_REQUEST_BYTES + 1024)})
        resp = client.post(
            "/query",
            data=oversized_payload,
            content_type="application/json",
            headers={"Authorization": "Bearer ocs-secret-token-abcdef"},
        )
        self.assertEqual(resp.status_code, 413)
        body = resp.get_json()
        self.assertIsInstance(body, dict)
        self.assertEqual(body.get("code"), 0)
        self.engine.answer_question.assert_not_called()

    def test_oversized_ocs_form_and_plain_requests_return_413(self):
        app = self.server._build_app()
        app.config["MAX_CONTENT_LENGTH"] = 256
        client = app.test_client()

        form_resp = client.post(
            "/query",
            data={"title": "X" * 512},
            headers={"Authorization": "Bearer ocs-secret-token-abcdef"},
        )
        self.assertEqual(form_resp.status_code, 413)

        plain_resp = client.post(
            "/query",
            data="Y" * 512,
            content_type="text/plain",
            headers={"Authorization": "Bearer ocs-secret-token-abcdef"},
        )
        self.assertEqual(plain_resp.status_code, 413)
        self.engine.answer_question.assert_not_called()

    def test_query_string_token_is_rejected_while_headers_succeed(self):
        client = self.server._build_app().test_client()

        # Query-string ?token=... must be rejected on both GET and POST
        get_q = client.get("/query?title=1%2B1&token=ocs-secret-token-abcdef")
        self.assertEqual(get_q.status_code, 401)

        post_q = client.post(
            "/query?token=ocs-secret-token-abcdef",
            json={"title": "1+1=?"},
        )
        self.assertEqual(post_q.status_code, 401)
        self.engine.answer_question.assert_not_called()

        # Legitimate header authentication remains accepted
        bearer_post = client.post(
            "/query",
            json={"title": "1+1=?"},
            headers={"Authorization": "Bearer ocs-secret-token-abcdef"},
        )
        self.assertEqual(bearer_post.status_code, 200)

        raw_auth_post = client.post(
            "/query",
            json={"title": "2+2=?"},
            headers={"Authorization": "ocs-secret-token-abcdef"},
        )
        self.assertEqual(raw_auth_post.status_code, 200)

        custom_header_get = client.get(
            "/query?title=3%2B3",
            headers={"X-AI-Token": "ocs-secret-token-abcdef"},
        )
        self.assertEqual(custom_header_get.status_code, 200)
        self.assertEqual(self.engine.answer_question.call_count, 3)


class TestAIConfigCustomHeaderSecretRedaction(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self._secrets_patch = patch.object(privacy, "_secrets", {})
        self._secrets_patch.start()
        self.addCleanup(self._secrets_patch.stop)
        self.addCleanup(self._tmpdir.cleanup)

    def test_save_and_load_register_sensitive_custom_headers_only(self):
        cfg_path = os.path.join(self._tmpdir.name, "ai_config.json")
        store = AIConfigStore(cfg_path)
        data = default_config()
        data["platforms"][0]["customHeaders"] = {
            "X-API-Key": "canary-header-api-key-1111",
            "X-Auth-Token": "Bearer canary-header-auth-tok-2222",
            "x-goog-api-key": "canary-header-goog-key-3333",
            "X-Client-Secret": "canary-header-client-sec-4444",
            "X-Custom-Auth": "Basic canary-header-basic-5555",
            "X-Session-Cookie": "sid=canary-header-cookie-6666",
            "X-Hub-Signature-256": "sha256=canary-header-sig-7777",
            "X-Title": "PublicClientTitle",
            "HTTP-Referer": "https://public.example.invalid",
        }
        store.save(data)

        sensitive_canaries = [
            "canary-header-api-key-1111",
            "canary-header-auth-tok-2222",
            "canary-header-goog-key-3333",
            "canary-header-client-sec-4444",
            "canary-header-basic-5555",
            "canary-header-cookie-6666",
            "canary-header-sig-7777",
        ]
        for secret in sensitive_canaries:
            with self.subTest(phase="after_save", secret=secret):
                self.assertNotIn(secret, privacy.redact(f"upstream failed: {secret}"))
        self.assertIn("PublicClientTitle", privacy.redact("client=PublicClientTitle"))

        # Verify fresh load from disk also registers all sensitive customHeaders
        privacy._secrets.clear()
        fresh_store = AIConfigStore(cfg_path)
        fresh_store.load()
        for secret in sensitive_canaries:
            with self.subTest(phase="after_load", secret=secret):
                self.assertNotIn(secret, privacy.redact(f"upstream failed: {secret}"))
        self.assertIn("PublicClientTitle", privacy.redact("client=PublicClientTitle"))


if __name__ == "__main__":
    unittest.main()
