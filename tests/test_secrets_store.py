# -*- coding: utf-8 -*-
"""Unit tests for opt-in local credential & cookie encryption (api/secrets_store.py & api/config.py)."""

from __future__ import annotations

import base64
import configparser
import ctypes
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from api import config as config_mod
from api import secrets_store as ss
from api.secrets_store import (
    DPAPI_ENTROPY,
    ENC_PREFIX,
    SecretDecryptionError,
    decrypt_secret,
    encrypt_secret,
    get_encryption_backend_info,
    is_encrypted,
    is_encryption_enabled,
    keyfile_path,
    maybe_encrypt_secret,
    migrate_local_secrets,
)


class SecretsStoreHelpersTests(unittest.TestCase):
    def test_plaintext_passthrough_and_predicates(self):
        self.assertFalse(is_encrypted("plain-password"))
        self.assertFalse(is_encrypted(""))
        self.assertFalse(is_encrypted(None))
        self.assertFalse(is_encrypted(12345))
        self.assertTrue(is_encrypted("enc:v1:abc"))
        self.assertTrue(is_encrypted("enc:v1:"))

        self.assertEqual(decrypt_secret("plain-password"), "plain-password")
        self.assertEqual(decrypt_secret(""), "")
        self.assertIsNone(decrypt_secret(None))
        self.assertEqual(decrypt_secret(42), 42)

    def test_malformed_ciphertext_raises_secret_decryption_error(self):
        bad_tokens = [
            "enc:v1:",
            "enc:v1:!!!not-base64!!!",
            "enc:v1:" + base64.b64encode(b"").decode("ascii"),
            "enc:v1:" + base64.b64encode(b"too-short-junk").decode("ascii"),
        ]
        for token in bad_tokens:
            with self.subTest(token=token):
                with self.assertRaises(SecretDecryptionError):
                    decrypt_secret(token)

    def test_maybe_encrypt_secret_is_idempotent_and_skips_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(maybe_encrypt_secret("", True, backend="keyfile", data_dir_path=tmp), "")
            self.assertEqual(maybe_encrypt_secret("", False, backend="keyfile", data_dir_path=tmp), "")
            self.assertEqual(
                maybe_encrypt_secret("plain-val", False, backend="keyfile", data_dir_path=tmp),
                "plain-val",
            )
            enc = maybe_encrypt_secret("plain-val", True, backend="keyfile", data_dir_path=tmp)
            self.assertTrue(is_encrypted(enc))
            # Already encrypted stays unchanged when enabled=True (no double encryption)
            self.assertEqual(
                maybe_encrypt_secret(enc, True, backend="keyfile", data_dir_path=tmp),
                enc,
            )
            # Turning off decrypts back to plaintext
            self.assertEqual(
                maybe_encrypt_secret(enc, False, backend="keyfile", data_dir_path=tmp),
                "plain-val",
            )

    def test_encryption_enabled_defaults_off_and_reads_ini_or_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            # Default OFF when nothing exists
            self.assertFalse(is_encryption_enabled(data_dir_path=tmp_path))

            # Explicit bool & mapping
            self.assertTrue(is_encryption_enabled(True))
            self.assertFalse(is_encryption_enabled(False))
            self.assertFalse(is_encryption_enabled({}))
            self.assertTrue(is_encryption_enabled({"security": {"encrypt_secrets": True}}))
            self.assertTrue(is_encryption_enabled({"common": {"encrypt_secrets": "true"}}))
            self.assertFalse(is_encryption_enabled({"security": {"encrypt_secrets": "false"}}))

            # web_config.json fallback
            web_json = tmp_path / "web_config.json"
            web_json.write_text(json.dumps({"security": {"encrypt_secrets": True}}), encoding="utf-8")
            self.assertTrue(is_encryption_enabled(web_json))
            self.assertTrue(is_encryption_enabled(data_dir_path=tmp_path))

            # config.ini [security] takes precedence over web_config.json
            ini_path = tmp_path / "config.ini"
            ini_path.write_text("[security]\nencrypt_secrets = false\n", encoding="utf-8")
            self.assertFalse(is_encryption_enabled(ini_path))
            self.assertFalse(is_encryption_enabled(data_dir_path=tmp_path))

            # config.ini [common] fallback
            ini_path.write_text("[common]\nencrypt_secrets = true\n", encoding="utf-8")
            self.assertTrue(is_encryption_enabled(ini_path))
            self.assertTrue(is_encryption_enabled(data_dir_path=tmp_path))


@unittest.skipUnless(sys.platform == "win32", "Windows DPAPI tests require Windows")
class WindowsDpapiBackendTests(unittest.TestCase):
    def test_dpapi_backend_info_reports_dpapi_available(self):
        info = get_encryption_backend_info()
        self.assertEqual(info["backend"], "dpapi")
        self.assertTrue(info["available"])

    def test_dpapi_roundtrip_ascii_unicode_percent_and_empty(self):
        samples = [
            "simple-password-123",
            "密码含中文与符号!@#%20^&*()",
            "https://user:p%40ss@proxy.example.com:8080/path?token=abc",
            "",
            "x" * 4096,
        ]
        for plaintext in samples:
            with self.subTest(sample=plaintext[:24]):
                ct = encrypt_secret(plaintext, backend="dpapi")
                self.assertTrue(ct.startswith(ENC_PREFIX))
                if plaintext:
                    self.assertNotIn(plaintext, ct)
                self.assertEqual(decrypt_secret(ct, backend="dpapi"), plaintext)
                # Auto-detect backend on Windows also decrypts DPAPI cleanly
                self.assertEqual(decrypt_secret(ct), plaintext)

    def test_dpapi_wrong_entropy_and_tampered_ciphertext_raise_secret_decryption_error(self):
        ct = encrypt_secret("top-secret-value", backend="dpapi")

        # Wrong entropy must fail cleanly with SecretDecryptionError
        with self.assertRaises(SecretDecryptionError):
            decrypt_secret(ct, backend="dpapi", entropy=b"wrong-entropy")

        # Flipping a byte inside the DPAPI blob must fail cleanly with SecretDecryptionError
        raw = bytearray(base64.b64decode(ct[len(ENC_PREFIX):]))
        raw[-1] ^= 0xFF
        tampered = ENC_PREFIX + base64.b64encode(bytes(raw)).decode("ascii")
        with self.assertRaises(SecretDecryptionError):
            decrypt_secret(tampered, backend="dpapi")

    def test_dpapi_frees_output_buffer_with_local_free(self):
        crypt32, kernel32 = ss._get_dpapi_dlls()
        freed_ptrs: list[int] = []
        real_local_free = kernel32.LocalFree

        def spy_local_free(ptr):
            freed_ptrs.append(ctypes.cast(ptr, ctypes.c_void_p).value or 0)
            return real_local_free(ptr)

        wrapper_k32 = types.SimpleNamespace(LocalFree=spy_local_free)
        with patch.object(ss, "_get_dpapi_dlls", return_value=(crypt32, wrapper_k32)):
            ct = encrypt_secret("check-local-free", backend="dpapi")
            pt = decrypt_secret(ct, backend="dpapi")

        self.assertEqual(pt, "check-local-free")
        self.assertEqual(len(freed_ptrs), 2, "LocalFree must be called once for encrypt and once for decrypt")
        self.assertTrue(all(ptr != 0 for ptr in freed_ptrs))


class KeyfileAndKeyringBackendTests(unittest.TestCase):
    def test_keyfile_aes_gcm_roundtrip_and_tamper_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            ct = encrypt_secret("keyfile-secret-中文-123", backend="keyfile", data_dir_path=tmp)
            self.assertTrue(is_encrypted(ct))
            self.assertNotIn("keyfile-secret", ct)

            kf = keyfile_path(tmp)
            self.assertTrue(kf.is_file())
            if os.name != "nt":
                self.assertEqual(stat.S_IMODE(kf.stat().st_mode), 0o600)

            # Explicit keyfile decrypt AND auto-detection decrypt both succeed
            self.assertEqual(decrypt_secret(ct, backend="keyfile", data_dir_path=tmp), "keyfile-secret-中文-123")
            self.assertEqual(decrypt_secret(ct, data_dir_path=tmp), "keyfile-secret-中文-123")

            # Tamper last byte (GCM auth tag) -> SecretDecryptionError
            raw = bytearray(base64.b64decode(ct[len(ENC_PREFIX):]))
            raw[-1] ^= 0x01
            tampered_tag = ENC_PREFIX + base64.b64encode(bytes(raw)).decode("ascii")
            with self.assertRaises(SecretDecryptionError):
                decrypt_secret(tampered_tag, backend="keyfile", data_dir_path=tmp)

            # Wrong AAD/entropy -> SecretDecryptionError
            with self.assertRaises(SecretDecryptionError):
                decrypt_secret(ct, backend="keyfile", data_dir_path=tmp, entropy=b"other-aad")

            # Wrong master key in another dir -> SecretDecryptionError
            with tempfile.TemporaryDirectory() as other_tmp:
                encrypt_secret("seed-other-key", backend="keyfile", data_dir_path=other_tmp)
                with self.assertRaises(SecretDecryptionError):
                    decrypt_secret(ct, backend="keyfile", data_dir_path=other_tmp)

            # Missing keyfile on decrypt -> SecretDecryptionError
            with tempfile.TemporaryDirectory() as empty_tmp:
                with self.assertRaises(SecretDecryptionError):
                    decrypt_secret(ct, backend="keyfile", data_dir_path=empty_tmp)

    def test_keyfile_creation_requests_0600_mode(self):
        real_open = os.open
        seen_modes: list[int] = []

        def spy_open(path, flags, mode=0o777, *args, **kwargs):
            seen_modes.append(mode)
            return real_open(path, flags, mode, *args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp, patch("api.secrets_store.os.open", side_effect=spy_open):
            encrypt_secret("mode-check", backend="keyfile", data_dir_path=tmp)

        self.assertIn(0o600, seen_modes)

    def test_keyfile_stdlib_hmac_ctr_fallback_roundtrip_and_tamper_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            ct = encrypt_secret(
                "stdlib-fallback-secret-密码",
                backend="keyfile",
                data_dir_path=tmp,
                force_stdlib=True,
            )
            raw = base64.b64decode(ct[len(ENC_PREFIX):])
            self.assertTrue(raw.startswith(b"STD1"))
            self.assertEqual(
                decrypt_secret(ct, backend="keyfile", data_dir_path=tmp),
                "stdlib-fallback-secret-密码",
            )

            # Flip MAC byte -> SecretDecryptionError
            bad_mac = bytearray(raw)
            bad_mac[25] ^= 0x80
            with self.assertRaises(SecretDecryptionError):
                decrypt_secret(
                    ENC_PREFIX + base64.b64encode(bytes(bad_mac)).decode("ascii"),
                    backend="keyfile",
                    data_dir_path=tmp,
                )

            # Flip ciphertext byte -> SecretDecryptionError
            bad_ct = bytearray(raw)
            bad_ct[-1] ^= 0x40
            with self.assertRaises(SecretDecryptionError):
                decrypt_secret(
                    ENC_PREFIX + base64.b64encode(bytes(bad_ct)).decode("ascii"),
                    backend="keyfile",
                    data_dir_path=tmp,
                )

    def test_non_windows_prefers_keyring_and_falls_back_to_keyfile(self):
        store: dict[tuple[str, str], str] = {}

        class FakeKeyring:
            @staticmethod
            def get_keyring():
                return types.SimpleNamespace()

            @staticmethod
            def get_password(service, account):
                return store.get((service, account))

            @staticmethod
            def set_password(service, account, value):
                store[(service, account)] = value

        with patch.object(ss.sys, "platform", "linux"), patch.object(
            ss, "_load_keyring_module", return_value=FakeKeyring
        ):
            info = get_encryption_backend_info()
            self.assertEqual(info["backend"], "keyring")
            self.assertTrue(info["available"])

            ct = encrypt_secret("keyring-secret-value")
            self.assertTrue(is_encrypted(ct))
            self.assertIn((ss.KEYRING_SERVICE, ss.KEYRING_ACCOUNT), store)
            self.assertEqual(decrypt_secret(ct), "keyring-secret-value")

        # When keyring is unavailable on Linux/macOS, falls back cleanly to keyfile
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            ss.sys, "platform", "darwin"
        ), patch.object(ss, "_load_keyring_module", return_value=None):
            info = get_encryption_backend_info(data_dir_path=tmp)
            self.assertEqual(info["backend"], "keyfile")
            self.assertTrue(info["available"])

            ct = encrypt_secret("fallback-secret", data_dir_path=tmp)
            self.assertEqual(decrypt_secret(ct, data_dir_path=tmp), "fallback-secret")


class ConfigIniIntegrationAndMigrationTests(unittest.TestCase):
    def test_read_and_save_ini_config_mixed_plaintext_ciphertext(self):
        with tempfile.TemporaryDirectory() as tmp:
            ini_path = Path(tmp) / "config.ini"
            parser = configparser.ConfigParser(interpolation=None)
            parser["common"] = {
                "username": "13800138000",
                "password": "my-secret-password",
                "speed": "1.5",
                "proxy": "http://alice:proxy-pass@127.0.0.1:7890",
            }
            parser["tiku"] = {
                "provider": "OCS",
                "config": "https://tiku.example.com/sub?token=ocs-tok-999",
                "tokens": "tok-a,tok-b",
                "siliconflow_key": "sk-sf-12345",
                "cover_rate": "0.9",
            }
            parser["notification"] = {
                "provider": "Bark",
                "url": "https://api.day.app/bark-secret-key/",
                "secret": "notify-hmac-secret",
            }
            parser["ai"] = {
                "api_key": "sk-ai-key-777",
            }
            parser["security"] = {
                "encrypt_secrets": "true",
            }

            config_mod.save_ini_config(parser, ini_path, backend="keyfile", data_dir_path=tmp)

            # Raw disk file must have sensitive keys encrypted and non-sensitive keys plaintext
            raw_on_disk = config_mod.read_ini_config(ini_path, decrypt=False)
            self.assertEqual(raw_on_disk["common"]["username"], "13800138000")
            self.assertEqual(raw_on_disk["common"]["speed"], "1.5")
            self.assertEqual(raw_on_disk["tiku"]["provider"], "OCS")
            self.assertEqual(raw_on_disk["tiku"]["cover_rate"], "0.9")
            self.assertEqual(raw_on_disk["security"]["encrypt_secrets"], "true")

            for section, key in (
                ("common", "password"),
                ("common", "proxy"),
                ("tiku", "config"),
                ("tiku", "tokens"),
                ("tiku", "siliconflow_key"),
                ("notification", "url"),
                ("notification", "secret"),
                ("ai", "api_key"),
            ):
                with self.subTest(section=section, key=key):
                    self.assertTrue(is_encrypted(raw_on_disk[section][key]))

            # Introduce a manually edited plaintext value alongside ciphertext AND flip flag off
            raw_on_disk["common"]["password"] = "manual-plaintext-override"
            raw_on_disk["security"]["encrypt_secrets"] = "false"
            with ini_path.open("w", encoding="utf-8") as fh:
                raw_on_disk.write(fh)

            # Reading transparently handles mixed plaintext + ciphertext even when flag is False!
            loaded = config_mod.read_ini_config(ini_path, data_dir_path=tmp)
            self.assertEqual(loaded["common"]["password"], "manual-plaintext-override")
            self.assertEqual(loaded["common"]["proxy"], "http://alice:proxy-pass@127.0.0.1:7890")
            self.assertEqual(loaded["tiku"]["siliconflow_key"], "sk-sf-12345")
            self.assertEqual(loaded["notification"]["url"], "https://api.day.app/bark-secret-key/")
            self.assertEqual(loaded["ai"]["api_key"], "sk-ai-key-777")

    def test_migrate_local_secrets_is_atomic_on_tampered_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ini_path = tmp_path / "config.ini"
            ini_path.write_text(
                "[common]\npassword = plain-pw\n[security]\nencrypt_secrets = false\n",
                encoding="utf-8",
            )
            cookies_dir = tmp_path / ".cookies"
            cookies_dir.mkdir()
            cookie_file = cookies_dir / "acct.json"
            cookie_file.write_text(json.dumps({"_uid": "1001", "vc3": "tok-1"}), encoding="utf-8")

            # Migrate ON
            res_on = migrate_local_secrets(enabled=True, data_dir_path=tmp_path, backend="keyfile")
            self.assertEqual(res_on["migrated_config_fields"], 1)
            self.assertEqual(res_on["migrated_cookie_files"], 1)
            self.assertEqual(res_on["restored_config_fields"], 0)
            self.assertEqual(res_on["restored_cookie_files"], 0)

            # Corrupt cookie payload on disk; disabling must abort BEFORE touching config.ini
            ini_before = ini_path.read_text(encoding="utf-8")
            cookie_file.write_text(
                json.dumps({"version": 1, "encrypted": True, "payload": "enc:v1:corrupted!!!"}),
                encoding="utf-8",
            )
            with self.assertRaises(SecretDecryptionError):
                migrate_local_secrets(enabled=False, data_dir_path=tmp_path, backend="keyfile")

            # config.ini must remain untouched because phase 1 failed before phase 2
            self.assertEqual(ini_path.read_text(encoding="utf-8"), ini_before)


if __name__ == "__main__":
    unittest.main()
