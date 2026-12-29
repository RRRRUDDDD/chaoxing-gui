"""Tests for local/LAN LLM service discovery, SSRF validation, proxy bypass, and Flask route."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from flask import Flask

from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import AIEngine
from api.ai.local_models import (
    DEFAULT_LOCAL_HOST,
    DEFAULT_LOCAL_PORTS,
    create_direct_session,
    filter_chat_models,
    is_chat_model,
    scan_local_llm_services,
    validate_scan_host,
    validate_scan_ports,
)
from api.ai.ocs_server import LocalOcsServer
from api.ai.routes import create_ai_blueprint


def _start_mock_server(routes: dict[str, tuple[int, dict, dict[str, str]]]):
    """Start a local HTTP server on 127.0.0.1:0 returning configured JSON responses."""

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            entry = routes.get(self.path)
            if entry is None:
                self.send_response(404)
                self.end_headers()
                return
            status, body, extra_headers = entry
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            for hk, hv in extra_headers.items():
                self.send_header(hk, hv)
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, format, *args):  # noqa: A002
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def _pick_unused_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class TestLocalModelFiltering(unittest.TestCase):
    def test_chat_models_are_kept(self):
        chat_models = [
            "qwen2.5:7b",
            "qwen3:8b",
            "qwen3.5:9b",
            "llama3.2:latest",
            "deepseek-r1:14b",
            "gemma3:12b",
            "mistral-small:24b",
            "phi4:latest",
            "gpt-oss:20b",
            "glm-4-9b-chat",
            "assistant-v2",
        ]
        for model_id in chat_models:
            with self.subTest(model_id=model_id):
                self.assertTrue(is_chat_model(model_id))

    def test_non_chat_models_are_filtered_out(self):
        non_chat_models = [
            "nomic-embed-text:latest",
            "mxbai-embed-large",
            "text-embedding-3-small",
            "bge-m3",
            "bge-reranker-v2-m3",
            "jina-reranker-v2",
            "whisper-large-v3",
            "faster-whisper-medium",
            "kokoro-tts",
            "tts-1",
            "gpt-4o-mini-tts",
            "paraformer-asr",
            "sensevoice-stt",
            "flux.1-dev",
            "dall-e-3",
            "stable-diffusion-xl",
            "sdxl-turbo",
            "sd-v1.5",
            "sora-1",
            "kling-v1.6",
            "cogvideox-5b",
            "text-to-video",
            "omni-moderation-latest",
            "llama-guard3:8b",
        ]
        for model_id in non_chat_models:
            with self.subTest(model_id=model_id):
                self.assertFalse(is_chat_model(model_id))

    def test_filter_chat_models_counts_and_deduplicates(self):
        kept, filtered_out = filter_chat_models(
            [
                {"id": "qwen3:8b"},
                {"id": "qwen3:8b"},
                {"id": "nomic-embed-text"},
                {"id": "whisper-large-v3"},
                {"id": "deepseek-r1:14b"},
            ]
        )
        self.assertEqual([m["id"] for m in kept], ["qwen3:8b", "deepseek-r1:14b"])
        self.assertEqual(filtered_out, 2)


class TestLocalModelSecurityBoundaries(unittest.TestCase):
    def test_default_host_is_loopback_only(self):
        self.assertEqual(validate_scan_host(None), ("http", DEFAULT_LOCAL_HOST, None))
        self.assertEqual(validate_scan_host(""), ("http", DEFAULT_LOCAL_HOST, None))
        self.assertEqual(validate_scan_host("   "), ("http", DEFAULT_LOCAL_HOST, None))
        self.assertEqual(validate_scan_ports(None), list(DEFAULT_LOCAL_PORTS))

    def test_allowed_explicit_loopback_and_private_lan_hosts(self):
        allowed_cases = [
            ("127.0.0.1", ("http", "127.0.0.1", None)),
            ("localhost", ("http", "localhost", None)),
            ("::1", ("http", "::1", None)),
            ("[::1]:11434", ("http", "::1", 11434)),
            ("192.168.1.50", ("http", "192.168.1.50", None)),
            ("10.0.0.12:1234", ("http", "10.0.0.12", 1234)),
            ("172.16.5.9", ("http", "172.16.5.9", None)),
            ("http://192.168.1.50:11434", ("http", "192.168.1.50", 11434)),
            ("https://192.168.1.50:8000/v1", ("https", "192.168.1.50", 8000)),
        ]
        for raw, expected in allowed_cases:
            with self.subTest(raw=raw):
                self.assertEqual(validate_scan_host(raw), expected)

    def test_disallowed_hosts_schemes_metadata_and_subnets_are_rejected(self):
        disallowed_cases = [
            "169.254.169.254",
            "http://169.254.169.254/latest/meta-data",
            "100.100.100.200",
            "metadata.google.internal",
            "sub.metadata.google.internal",
            "8.8.8.8",
            "1.1.1.1",
            "example.com",
            "https://api.openai.com",
            "0.0.0.0",
            "0x7f000001",
            "2130706433",
            "192.168.1.0/24",
            "192.168.1.*",
            "192.168.1.1-254",
            "127.0.0.1,127.0.0.2",
            "file:///etc/passwd",
            "ftp://127.0.0.1:11434",
            "gopher://127.0.0.1:11434",
            "http://user:pass@127.0.0.1:11434",
            "http://127.0.0.1:11434/v1?x=1",
            "http://127.0.0.1:11434/admin",
            "127.0.0.1:99999",
        ]
        for raw in disallowed_cases:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    validate_scan_host(raw)

    def test_proxy_bypass_session_settings(self):
        session = create_direct_session()
        try:
            self.assertFalse(session.trust_env)
            self.assertEqual(session.proxies, {"http": None, "https": None})
        finally:
            session.close()


class TestLocalModelDiscoveryIntegration(unittest.TestCase):
    def test_concurrent_discovery_mock_openai_and_ollama_under_2s_and_bypasses_proxy(self):
        openai_server, openai_port = _start_mock_server(
            {
                "/v1/models": (
                    200,
                    {
                        "object": "list",
                        "data": [
                            {"id": "qwen2.5-14b-instruct", "owned_by": "vllm"},
                            {"id": "nomic-embed-text-v1.5", "owned_by": "vllm"},
                            {"id": "whisper-large-v3", "owned_by": "vllm"},
                            {"id": "flux.1-schnell", "owned_by": "vllm"},
                            {"id": "sora-preview", "owned_by": "vllm"},
                            {"id": "deepseek-r1-distill-qwen-14b", "owned_by": "vllm"},
                        ],
                    },
                    {"Server": "vLLM"},
                )
            }
        )
        ollama_server, ollama_port = _start_mock_server(
            {
                "/api/tags": (
                    200,
                    {
                        "models": [
                            {
                                "name": "qwen3.5:9b",
                                "model": "qwen3.5:9b",
                                "details": {"parameter_size": "9B"},
                            },
                            {
                                "name": "bge-m3:latest",
                                "model": "bge-m3:latest",
                                "details": {"parameter_size": "568M"},
                            },
                            {
                                "name": "kokoro-tts:latest",
                                "model": "kokoro-tts:latest",
                            },
                        ]
                    },
                    {},
                )
            }
        )
        closed_port = _pick_unused_port()

        created_sessions = []

        def _tracking_session_factory():
            sess = create_direct_session()
            created_sessions.append(sess)
            return sess

        try:
            # Force broken environment proxies to verify trust_env=False & proxies={None} bypass them.
            with patch.dict(
                os.environ,
                {
                    "HTTP_PROXY": "http://127.0.0.1:1",
                    "HTTPS_PROXY": "http://127.0.0.1:1",
                    "http_proxy": "http://127.0.0.1:1",
                    "https_proxy": "http://127.0.0.1:1",
                },
                clear=False,
            ):
                started = time.monotonic()
                result = scan_local_llm_services(
                    ports=[ollama_port, openai_port, closed_port],
                    timeout=1.5,
                    session_factory=_tracking_session_factory,
                )
                elapsed = time.monotonic() - started
        finally:
            openai_server.shutdown()
            openai_server.server_close()
            ollama_server.shutdown()
            ollama_server.server_close()

        self.assertLess(elapsed, 2.0)
        self.assertEqual(result["scanned_host"], "127.0.0.1")
        self.assertEqual(len(result["services"]), 2)
        self.assertTrue(all(not s.trust_env for s in created_sessions))
        self.assertTrue(all(s.proxies == {"http": None, "https": None} for s in created_sessions))

        svc_ollama, svc_vllm = result["services"]
        self.assertEqual(svc_ollama["service_type"], "ollama")
        self.assertEqual(svc_ollama["name"], "Ollama")
        self.assertEqual(svc_ollama["base_url"], f"http://127.0.0.1:{ollama_port}/v1")
        self.assertFalse(svc_ollama["requires_api_key"])
        self.assertEqual([m["id"] for m in svc_ollama["models"]], ["qwen3.5:9b"])
        self.assertTrue(svc_ollama["models"][0]["has_vision"])
        self.assertEqual(svc_ollama["filtered_out_count"], 2)

        self.assertEqual(svc_vllm["service_type"], "vllm")
        self.assertEqual(svc_vllm["name"], "vLLM")
        self.assertEqual(svc_vllm["base_url"], f"http://127.0.0.1:{openai_port}/v1")
        self.assertFalse(svc_vllm["requires_api_key"])
        self.assertEqual(
            [m["id"] for m in svc_vllm["models"]],
            ["qwen2.5-14b-instruct", "deepseek-r1-distill-qwen-14b"],
        )
        self.assertTrue(svc_vllm["models"][1]["enable_thinking"])
        self.assertEqual(svc_vllm["filtered_out_count"], 4)

    def test_empty_result_when_no_local_services_running(self):
        unused_a = _pick_unused_port()
        unused_b = _pick_unused_port()
        result = scan_local_llm_services(ports=[unused_a, unused_b], timeout=0.5)
        self.assertEqual(result["scanned_host"], "127.0.0.1")
        self.assertEqual(result["services"], [])


class TestLocalModelScanRoute(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self._tmpdir.name, "ai.db"))
        self.cfg_store = AIConfigStore(os.path.join(self._tmpdir.name, "ai_config.json"))
        self.engine = AIEngine(self.db, self.cfg_store)
        self.server = LocalOcsServer(self.engine, self.cfg_store)
        self.app = Flask(__name__)
        self.app.register_blueprint(
            create_ai_blueprint(
                lambda: self.db,
                lambda: self.cfg_store,
                lambda: self.engine,
                lambda: self.server,
            )
        )
        self.client = self.app.test_client()

    def tearDown(self):
        self.server.stop()
        self.db.close()
        self._tmpdir.cleanup()

    def test_post_scan_route_discovers_mock_server(self):
        mock_server, mock_port = _start_mock_server(
            {
                "/v1/models": (
                    200,
                    {
                        "data": [
                            {"id": "llama-3.3-70b-instruct", "owned_by": "organization_owner"},
                            {"id": "text-embedding-nomic", "owned_by": "organization_owner"},
                        ]
                    },
                    {"Server": "LM Studio"},
                )
            }
        )
        try:
            resp = self.client.post(
                "/api/ai/local-models/scan",
                json={"ports": [mock_port]},
            )
        finally:
            mock_server.shutdown()
            mock_server.server_close()

        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["status"])
        self.assertEqual(body["data"]["scanned_host"], "127.0.0.1")
        self.assertEqual(len(body["data"]["services"]), 1)
        svc = body["data"]["services"][0]
        self.assertEqual(svc["service_type"], "lmstudio")
        self.assertEqual(svc["base_url"], f"http://127.0.0.1:{mock_port}/v1")
        self.assertEqual([m["id"] for m in svc["models"]], ["llama-3.3-70b-instruct"])

    def test_post_scan_route_returns_400_on_disallowed_hosts(self):
        for bad_host in ("169.254.169.254", "8.8.8.8", "file:///etc/passwd", "192.168.1.0/24"):
            with self.subTest(bad_host=bad_host):
                resp = self.client.post(
                    "/api/ai/local-models/scan",
                    json={"host": bad_host},
                )
                self.assertEqual(resp.status_code, 400)
                body = resp.get_json()
                self.assertFalse(body["status"])
                self.assertTrue(body["msg"])

    def test_post_scan_route_empty_services_gracefully(self):
        unused_port = _pick_unused_port()
        resp = self.client.post(
            "/api/ai/local-models/scan",
            json={"ports": [unused_port]},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["status"])
        self.assertEqual(body["data"]["services"], [])

    def test_post_scan_route_rejects_non_object_json_body(self):
        resp = self.client.post(
            "/api/ai/local-models/scan",
            data=json.dumps(["127.0.0.1"]),
            content_type="application/json",
        )
        self.assertEqual(resp.status_code, 400)
        body = resp.get_json()
        self.assertFalse(body["status"])


if __name__ == "__main__":
    unittest.main()
