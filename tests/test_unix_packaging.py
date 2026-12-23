"""Unit tests for Linux/macOS packaging helpers and Tauri platform configs."""

import importlib.util
import json
from pathlib import Path
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
BUILD_UNIX_PATH = ROOT / "desktop" / "scripts" / "build-unix.py"
TAURI_DIR = ROOT / "desktop" / "src-tauri"


def _load_build_unix():
    spec = importlib.util.spec_from_file_location("build_unix", BUILD_UNIX_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class UnixPackagingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = _load_build_unix()

    def test_platform_tauri_configs_are_valid_and_exclude_windows_portable_scripts(self):
        base = json.loads((TAURI_DIR / "tauri.conf.json").read_text(encoding="utf-8"))
        win = json.loads((TAURI_DIR / "tauri.windows.conf.json").read_text(encoding="utf-8"))
        linux = json.loads((TAURI_DIR / "tauri.linux.conf.json").read_text(encoding="utf-8"))
        macos = json.loads((TAURI_DIR / "tauri.macos.conf.json").read_text(encoding="utf-8"))

        self.assertNotIn("../portable/", base["bundle"]["resources"])
        self.assertEqual(win["bundle"]["resources"]["../portable/"], "./")

        self.assertTrue(linux["productName"].isascii())
        self.assertEqual(linux["bundle"]["targets"], ["deb", "rpm", "appimage"])
        self.assertTrue(macos["productName"].isascii())
        self.assertEqual(macos["bundle"]["targets"], ["dmg", "app"])
        for icon in (*linux["bundle"]["icon"], *macos["bundle"]["icon"]):
            self.assertTrue((TAURI_DIR / icon).is_file(), f"Missing icon: {icon}")

    def test_stage_backend_creates_manifest_and_validates_layout(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-unix-stage-") as tmp:
            root = Path(tmp)
            src = root / "dist" / "chaoxing-backend"
            (src / "_internal" / "web" / "dist" / "assets").mkdir(parents=True)
            exe = src / "chaoxing-backend"
            exe.write_bytes(b"#!/bin/sh\necho ok\n")
            exe.chmod(0o755)
            (src / "_internal" / "web" / "dist" / "index.html").write_text("<html></html>", encoding="utf-8")
            (src / "_internal" / "web" / "dist" / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")

            dst = root / "resources" / "backend"
            manifest_path = self.mod.stage_backend(src, dst, "1.6.0")
            self.assertTrue(manifest_path.is_file())
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["version"], "1.6.0")
            self.assertEqual(manifest["entryPoint"], "chaoxing-backend")
            paths = {entry["path"] for entry in manifest["files"]}
            self.assertIn("chaoxing-backend", paths)
            self.assertIn("_internal/web/dist/index.html", paths)

    def test_package_independent_python_writes_tar_gz_and_sha256(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-unix-py-") as tmp:
            root = Path(tmp)
            fake_bin = root / "chaoxing-gui"
            fake_bin.write_bytes(b"fake-elf-payload")
            fake_bin.chmod(0o755)

            out_dir = root / "release"
            archive = self.mod.package_independent_python(fake_bin, "1.6.0", "linux-x64", out_dir)
            self.assertEqual(archive.name, "chaoxing-gui-python-1.6.0-linux-x64.tar.gz")
            sha_file = out_dir / f"{archive.name}.sha256"
            self.assertTrue(sha_file.is_file())
            self.assertIn(archive.name, sha_file.read_text(encoding="ascii"))

            with tarfile.open(archive, "r:gz") as tar:
                names = set(tar.getnames())
            self.assertEqual(names, {"chaoxing-gui", "README.md", "LICENSE", "version.json"})

    def test_verify_bundle_entries_accepts_valid_and_rejects_leaks(self):
        valid = [
            "/usr/bin/chaoxing-gui-tauri",
            "/usr/lib/chaoxing-gui/backend/chaoxing-backend",
            "/usr/lib/chaoxing-gui/backend-manifest.json",
            "/usr/lib/chaoxing-gui/LICENSE",
            "/usr/lib/chaoxing-gui/TAURI-LICENSE.txt",
        ]
        self.mod.verify_bundle_entries("valid.deb", valid)

        with self.assertRaisesRegex(RuntimeError, "forbidden"):
            self.mod.verify_bundle_entries("leaked.deb", [*valid, "/usr/lib/chaoxing-gui/Start-Chaoxing.cmd"])

        with self.assertRaisesRegex(RuntimeError, "missing"):
            self.mod.verify_bundle_entries("incomplete.deb", valid[:-1])

    def test_prepare_tauri_env_strips_blank_apple_vars_and_keeps_real_values(self):
        base = {
            "PATH": "/usr/bin",
            "APPLE_CERTIFICATE": "",
            "APPLE_CERTIFICATE_PASSWORD": "   ",
            "APPLE_SIGNING_IDENTITY": "",
            "APPLE_ID": "",
            "APPLE_API_KEY": "",
        }
        macos_unsigned = self.mod.prepare_tauri_env(base, "macos-arm64")
        self.assertEqual(macos_unsigned["CI"], "true")
        self.assertEqual(macos_unsigned["PATH"], "/usr/bin")
        for key in (
            "APPLE_CERTIFICATE",
            "APPLE_CERTIFICATE_PASSWORD",
            "APPLE_SIGNING_IDENTITY",
            "APPLE_ID",
            "APPLE_API_KEY",
        ):
            self.assertNotIn(key, macos_unsigned)

        signed_base = {
            **base,
            "APPLE_CERTIFICATE": "YmFzZTY0LWNlcnQ=",
            "APPLE_CERTIFICATE_PASSWORD": "secret",
            "APPLE_SIGNING_IDENTITY": "Developer ID Application: Example",
        }
        macos_signed = self.mod.prepare_tauri_env(signed_base, "macos-x64")
        self.assertEqual(macos_signed["APPLE_CERTIFICATE"], "YmFzZTY0LWNlcnQ=")
        self.assertEqual(macos_signed["APPLE_CERTIFICATE_PASSWORD"], "secret")
        self.assertEqual(macos_signed["APPLE_SIGNING_IDENTITY"], "Developer ID Application: Example")
        self.assertNotIn("APPLE_ID", macos_signed)
        self.assertNotIn("APPLE_API_KEY", macos_signed)

        linux_env = self.mod.prepare_tauri_env({"PATH": "/usr/bin"}, "linux-x64")
        self.assertEqual(linux_env["CI"], "true")
        self.assertEqual(linux_env["NO_STRIP"], "true")
        self.assertEqual(linux_env["APPIMAGE_EXTRACT_AND_RUN"], "1")


if __name__ == "__main__":
    unittest.main()
