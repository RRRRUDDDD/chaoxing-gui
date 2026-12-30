# -*- coding: utf-8 -*-
import os
import unittest
from unittest.mock import patch

import app as web
from api import lan_auth


class Phase6LanAuthAndSecurityTests(unittest.TestCase):
    def test_is_allowed_lan_origin_filters_private_and_public_origins(self):
        self.assertTrue(lan_auth.is_allowed_lan_origin("http://127.0.0.1:5000", 5000))
        self.assertTrue(lan_auth.is_allowed_lan_origin("http://localhost:5000", 5000))
        self.assertTrue(lan_auth.is_allowed_lan_origin("http://192.168.1.42:5000", 5000))
        self.assertTrue(lan_auth.is_allowed_lan_origin("http://10.0.0.15:5000", 5000))
        self.assertTrue(lan_auth.is_allowed_lan_origin("http://172.16.5.9:5000", 5000))
        self.assertTrue(lan_auth.is_allowed_lan_origin("http://my-laptop.local:5000", 5000))
        # Wrong port or public internet origin must be rejected
        self.assertFalse(lan_auth.is_allowed_lan_origin("http://192.168.1.42:5001", 5000))
        self.assertFalse(lan_auth.is_allowed_lan_origin("https://evil.example.com:5000", 5000))
        self.assertFalse(lan_auth.is_allowed_lan_origin("http://8.8.8.8:5000", 5000))

    def test_api_responses_include_no_store_and_max_content_length(self):
        flask_app = web.create_app(tauri_mode=False, android_mode=False, host="127.0.0.1", port=5000)
        self.assertGreaterEqual(flask_app.config["MAX_CONTENT_LENGTH"], 1024 * 1024)
        client = flask_app.test_client()
        resp = client.get("/api/capabilities")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")

        # Oversized body triggers 413 Request Entity Too Large
        flask_app.config["MAX_CONTENT_LENGTH"] = 256
        big_resp = client.post(
            "/api/lan/auth",
            data=b"x" * 1024,
            content_type="application/json",
        )
        self.assertEqual(big_resp.status_code, 413)

    def test_index_html_never_cached_and_missing_assets_return_404(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<html><body>ok</body></html>", encoding="utf-8")
            (root / "assets").mkdir()
            (root / "assets" / "app-abc123.js").write_text("console.log(1);", encoding="utf-8")

            flask_app = web.create_app(
                tauri_mode=False,
                android_mode=True,
                static_dir=str(root),
            )
            client = flask_app.test_client()

            with client.get("/") as idx:
                self.assertEqual(idx.status_code, 200)
                self.assertIn("no-store", idx.headers.get("Cache-Control", ""))

            with client.get("/assets/app-abc123.js") as ok_asset:
                self.assertEqual(ok_asset.status_code, 200)
                self.assertIn("immutable", ok_asset.headers.get("Cache-Control", ""))

            with client.get("/assets/stale-oldhash.js") as missing_asset:
                self.assertEqual(missing_asset.status_code, 404)

    def test_lan_mode_enforces_token_for_remote_clients_and_dynamic_cors(self):
        flask_app = web.create_app(
            tauri_mode=False,
            android_mode=False,
            host="0.0.0.0",
            port=5000,
            lan_token="secret-lan-pass-123",
        )
        client = flask_app.test_client()

        # Loopback client remains frictionless on host PC
        local_resp = client.get("/api/capabilities", environ_base={"REMOTE_ADDR": "127.0.0.1"})
        self.assertEqual(local_resp.status_code, 200)

        # Remote LAN phone without token gets 401 LAN_AUTH_REQUIRED
        unauth = client.get("/api/capabilities", environ_base={"REMOTE_ADDR": "192.168.1.88"})
        self.assertEqual(unauth.status_code, 401)
        self.assertEqual(unauth.get_json()["code"], "LAN_AUTH_REQUIRED")

        # Health & LAN status probes stay reachable
        status_resp = client.get("/api/lan/status", environ_base={"REMOTE_ADDR": "192.168.1.88"})
        self.assertEqual(status_resp.status_code, 200)
        self.assertTrue(status_resp.get_json()["data"]["lan_enabled"])
        self.assertTrue(status_resp.get_json()["data"]["auth_required"])

        # Dynamic CORS allows private LAN origin on port 5000 and blocks external origin
        ok_cors = client.get(
            "/api/lan/status",
            headers={"Origin": "http://192.168.1.88:5000"},
            environ_base={"REMOTE_ADDR": "192.168.1.88"},
        )
        self.assertEqual(ok_cors.headers.get("Access-Control-Allow-Origin"), "http://192.168.1.88:5000")
        self.assertEqual(ok_cors.headers.get("Access-Control-Allow-Credentials"), "true")

        bad_cors = client.get(
            "/api/lan/status",
            headers={"Origin": "https://evil.example.com"},
            environ_base={"REMOTE_ADDR": "192.168.1.88"},
        )
        self.assertIsNone(bad_cors.headers.get("Access-Control-Allow-Origin"))

        # Header auth works
        hdr_resp = client.get(
            "/api/capabilities",
            headers={"X-LAN-Token": "secret-lan-pass-123"},
            environ_base={"REMOTE_ADDR": "192.168.1.88"},
        )
        self.assertEqual(hdr_resp.status_code, 200)

        # Bearer auth works
        bearer_resp = client.get(
            "/api/capabilities",
            headers={"Authorization": "Bearer secret-lan-pass-123"},
            environ_base={"REMOTE_ADDR": "192.168.1.88"},
        )
        self.assertEqual(bearer_resp.status_code, 200)

        # Cookie auth via /api/lan/auth sets HttpOnly cookie and grants subsequent access
        bad_login = client.post(
            "/api/lan/auth",
            json={"token": "wrong"},
            environ_base={"REMOTE_ADDR": "192.168.1.88"},
        )
        self.assertEqual(bad_login.status_code, 401)

        good_login = client.post(
            "/api/lan/auth",
            json={"token": "secret-lan-pass-123"},
            environ_base={"REMOTE_ADDR": "192.168.1.88"},
        )
        self.assertEqual(good_login.status_code, 200)
        set_cookie = good_login.headers.get("Set-Cookie", "")
        self.assertIn("cx_lan_session=", set_cookie)
        self.assertIn("HttpOnly", set_cookie)

        authed_resp = client.get("/api/capabilities", environ_base={"REMOTE_ADDR": "192.168.1.88"})
        self.assertEqual(authed_resp.status_code, 200)

        # Logout clears cookie
        client.post("/api/lan/logout", environ_base={"REMOTE_ADDR": "192.168.1.88"})
        after_logout = client.get("/api/capabilities", environ_base={"REMOTE_ADDR": "192.168.1.88"})
        self.assertEqual(after_logout.status_code, 401)


if __name__ == "__main__":
    unittest.main()
