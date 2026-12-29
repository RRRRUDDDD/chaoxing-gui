# -*- coding: utf-8 -*-
"""Unit tests for cookie persistence with opt-in enc:v1: encryption."""

from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import requests
from loguru import logger

from api.cookies import (
    _cookie_path,
    count_cookie_encryption_states,
    save_cookies,
    use_cookies,
)
from api.secrets_store import encrypt_secret, is_encrypted


class CookieEncryptionTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.base_dir = Path(self.directory.name)
        self.cookie_path = self.base_dir / "cookies.txt"
        self.patch = patch("api.cookies.gc.COOKIES_PATH", str(self.cookie_path))
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def _enable_encryption_in_ini(self, enabled: bool) -> None:
        (self.base_dir / "config.ini").write_text(
            f"[security]\nencrypt_secrets = {'true' if enabled else 'false'}\n",
            encoding="utf-8",
        )

    def test_default_off_saves_plaintext_and_counts_accurately(self):
        with requests.Session() as session:
            session.cookies.set("_uid", "10001", domain=".chaoxing.com", path="/")
            session.cookies.set("vc3", "plain-session-token", domain=".chaoxing.com", path="/")
            save_cookies(session, "alice")

        disk_text = _cookie_path("alice").read_text(encoding="utf-8")
        self.assertIn("plain-session-token", disk_text)
        self.assertNotIn("enc:v1:", disk_text)
        self.assertEqual(count_cookie_encryption_states(data_dir_path=self.base_dir), (0, 1))
        restored = use_cookies("alice")
        self.assertEqual(restored.get("vc3"), "plain-session-token")

    def test_opt_in_encrypted_save_hides_disk_values_and_preserves_attributes(self):
        self._enable_encryption_in_ini(True)
        with requests.Session() as session:
            session.cookies.set("_uid", "20002", domain=".chaoxing.com", path="/", secure=True)
            session.cookies.set("vc3", "secret-vc3-token-xyz", domain="mooc1.chaoxing.com", path="/work")
            save_cookies(session, "bob")

        disk_raw = json.loads(_cookie_path("bob").read_text(encoding="utf-8"))
        self.assertTrue(disk_raw["encrypted"])
        self.assertTrue(is_encrypted(disk_raw["payload"]))
        self.assertNotIn("secret-vc3-token-xyz", json.dumps(disk_raw))
        self.assertNotIn("20002", json.dumps(disk_raw))
        self.assertEqual(count_cookie_encryption_states(data_dir_path=self.base_dir), (1, 0))

        # Transparently decrypts when encryption is enabled
        restored = use_cookies("bob")
        self.assertEqual(
            [(c.name, c.domain, c.path, c.secure, c.value) for c in restored],
            [
                ("_uid", ".chaoxing.com", "/", True, "20002"),
                ("vc3", "mooc1.chaoxing.com", "/work", False, "secret-vc3-token-xyz"),
            ],
        )

        # Still transparently decrypts even after encryption flag is turned OFF!
        self._enable_encryption_in_ini(False)
        restored_after_off = use_cookies("bob")
        self.assertEqual(restored_after_off.get("vc3"), "secret-vc3-token-xyz")

    def test_mixed_plaintext_and_encrypted_accounts_and_legacy_formats(self):
        # Save alice in plaintext
        with requests.Session() as s_alice:
            s_alice.cookies.set("_uid", "alice-uid", domain=".chaoxing.com", path="/")
            save_cookies(s_alice, "alice", encrypt=False)

        # Save bob encrypted
        with requests.Session() as s_bob:
            s_bob.cookies.set("_uid", "bob-uid", domain=".chaoxing.com", path="/")
            save_cookies(s_bob, "bob", encrypt=True)

        self.assertEqual(count_cookie_encryption_states(data_dir_path=self.base_dir), (1, 1))
        self.assertEqual(use_cookies("alice").get("_uid"), "alice-uid")
        self.assertEqual(use_cookies("bob").get("_uid"), "bob-uid")

        # Legacy flat dict with mixed plaintext + encrypted values
        carol_path = _cookie_path("carol")
        carol_path.parent.mkdir(parents=True, exist_ok=True)
        carol_path.write_text(
            json.dumps({
                "_uid": "carol-uid",
                "vc3": encrypt_secret("carol-secret-vc3", data_dir_path=self.base_dir),
            }),
            encoding="utf-8",
        )
        carol_cookies = use_cookies("carol")
        self.assertEqual(carol_cookies, {"_uid": "carol-uid", "vc3": "carol-secret-vc3"})

    def test_legacy_cookies_txt_encrypted_roundtrip(self):
        self._enable_encryption_in_ini(True)
        with requests.Session() as session:
            session.cookies.set("_uid", "legacy-uid")
            session.cookies.set("vc3", "legacy-secret-tok")
            save_cookies(session)

        raw = self.cookie_path.read_text(encoding="utf-8").strip()
        self.assertTrue(is_encrypted(raw))
        self.assertNotIn("legacy-secret-tok", raw)

        # Readable even after flag turned off
        self._enable_encryption_in_ini(False)
        self.assertEqual(use_cookies(), {"_uid": "legacy-uid", "vc3": "legacy-secret-tok"})

    def test_tampered_encrypted_cookie_warns_and_returns_empty(self):
        path = _cookie_path("tampered")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps({"version": 1, "encrypted": True, "payload": "enc:v1:corrupted!!!"}),
            encoding="utf-8",
        )
        records: list[str] = []
        sink_id = logger.add(lambda msg: records.append(str(msg)), level="WARNING")
        try:
            self.assertEqual(use_cookies("tampered"), {})
        finally:
            logger.remove(sink_id)
        self.assertTrue(any("解密 cookie" in line for line in records))
        self.assertFalse(any("enc:v1:" in line for line in records))


if __name__ == "__main__":
    unittest.main()
