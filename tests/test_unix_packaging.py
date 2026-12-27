"""Unit tests for Linux/macOS packaging helpers and Tauri platform configs."""

import importlib.util
import json
from pathlib import Path
import plistlib
import shutil
import sys
import tarfile
import tempfile
import types
import unittest
from unittest import mock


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
            (src / "_internal" / "ddddocr").mkdir(parents=True)
            exe = src / "chaoxing-backend"
            exe.write_bytes(b"#!/bin/sh\necho ok\n")
            exe.chmod(0o755)
            (src / "_internal" / "ddddocr" / "common_old.onnx").write_bytes(b"fake-onnx")
            (src / "_internal" / "base_library.zip").write_bytes(b"fake-stdlib")

            dst = root / "resources" / "backend"
            manifest_path = self.mod.stage_backend(src, dst, "1.6.0")
            self.assertTrue(manifest_path.is_file())
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["version"], "1.6.0")
            self.assertEqual(manifest["entryPoint"], "chaoxing-backend")
            paths = {entry["path"] for entry in manifest["files"]}
            self.assertIn("chaoxing-backend", paths)
            self.assertIn("_internal/ddddocr/common_old.onnx", paths)
            self.assertFalse(any(p.startswith("_internal/web/dist/") for p in paths))

            # Duplicate _internal/web/dist in backend bundle must be rejected
            (src / "_internal" / "web" / "dist").mkdir(parents=True)
            (src / "_internal" / "web" / "dist" / "index.html").write_text("<html></html>", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Duplicate frontend assets"):
                self.mod.stage_backend(src, dst, "1.6.0")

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

    def test_parse_hdiutil_attached_devices_filters_to_bundle_root(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-hdiutil-") as tmp:
            root = Path(tmp) / "bundle"
            matched_image = root / "macos" / "rw.123.Chaoxing GUI_1.6.0_aarch64.dmg"
            other_image = Path(tmp) / "other" / "unrelated.dmg"
            payload = plistlib.dumps({
                "images": [
                    {
                        "image-path": str(matched_image),
                        "system-entities": [
                            {"dev-entry": "/dev/disk4"},
                            {"dev-entry": "/dev/disk4s1", "mount-point": "/Volumes/dmg.123"},
                        ],
                    },
                    {
                        "image-path": str(other_image),
                        "system-entities": [{"dev-entry": "/dev/disk5"}],
                    },
                ]
            })
            self.assertEqual(self.mod.parse_hdiutil_attached_devices(payload, root), ["/dev/disk4"])
            self.assertEqual(self.mod.parse_hdiutil_attached_devices(b"", root), [])

    def test_cleanup_macos_dmg_artifacts_removes_only_rw_temp_images(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-dmg-clean-") as tmp:
            bundle_root = Path(tmp) / "bundle"
            macos_dir = bundle_root / "macos"
            dmg_dir = bundle_root / "dmg"
            (macos_dir / "Chaoxing GUI.app").mkdir(parents=True)
            dmg_dir.mkdir(parents=True)
            stale_macos = macos_dir / "rw.20148.Chaoxing GUI_1.6.0_aarch64.dmg"
            stale_dmg = dmg_dir / "rw.20149.Chaoxing GUI_1.6.0_aarch64.dmg"
            final_dmg = dmg_dir / "Chaoxing GUI_1.6.0_aarch64.dmg"
            stale_macos.write_bytes(b"tmp")
            stale_dmg.write_bytes(b"tmp")
            final_dmg.write_bytes(b"real")

            self.mod.cleanup_macos_dmg_artifacts(bundle_root)

            self.assertFalse(stale_macos.exists())
            self.assertFalse(stale_dmg.exists())
            self.assertTrue(final_dmg.is_file())
            self.assertTrue((macos_dir / "Chaoxing GUI.app").is_dir())

    def test_run_macos_tauri_build_retries_and_falls_back_when_unsigned(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-macos-build-") as tmp:
            bundle_root = Path(tmp) / "bundle"
            app_bundle = bundle_root / "macos" / "Chaoxing GUI.app"
            app_bundle.mkdir(parents=True)

            calls: list[list[str]] = []

            def fake_run_cmd(args, **kwargs):
                calls.append(args)
                if "dmg,app" in args:
                    raise RuntimeError("bundle_dmg.sh failed")
                return mock.Mock(returncode=0)

            fallback_calls: list[tuple[Path, Path, str]] = []

            def fake_direct(src_app, out_dmg, *, volname):
                fallback_calls.append((src_app, out_dmg, volname))
                out_dmg.parent.mkdir(parents=True, exist_ok=True)
                out_dmg.write_bytes(b"dmg")
                return out_dmg

            with (
                mock.patch.object(self.mod, "run_cmd", side_effect=fake_run_cmd),
                mock.patch.object(self.mod, "verify_macos_app"),
                mock.patch.object(self.mod, "cleanup_macos_dmg_artifacts") as mock_cleanup,
                mock.patch.object(self.mod, "create_macos_dmg_direct", side_effect=fake_direct),
                mock.patch.object(self.mod.time, "sleep"),
            ):
                self.mod.run_macos_tauri_build(
                    target="aarch64-apple-darwin",
                    bundles="dmg,app",
                    jobs="2",
                    tauri_env={"CI": "true"},
                    bundle_root=bundle_root,
                    version="1.6.0",
                    dmg_attempts=2,
                    retry_delay=0.0,
                )

            self.assertEqual(len(calls), 3)
            self.assertIn("app", calls[0])
            self.assertIn("--verbose", calls[1])
            self.assertIn("--verbose", calls[2])
            self.assertGreaterEqual(mock_cleanup.call_count, 2)
            self.assertEqual(len(fallback_calls), 1)
            self.assertEqual(fallback_calls[0][1].name, "Chaoxing GUI_1.6.0_aarch64.dmg")
            self.assertEqual(fallback_calls[0][2], "Chaoxing GUI")

    def test_run_macos_tauri_build_raises_when_signed_and_dmg_fails(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-macos-signed-") as tmp:
            bundle_root = Path(tmp) / "bundle"
            (bundle_root / "macos" / "Chaoxing GUI.app").mkdir(parents=True)

            def fake_run_cmd(args, **kwargs):
                if "dmg,app" in args:
                    raise RuntimeError("bundle_dmg.sh failed")
                return mock.Mock(returncode=0)

            with (
                mock.patch.object(self.mod, "run_cmd", side_effect=fake_run_cmd),
                mock.patch.object(self.mod, "verify_macos_app"),
                mock.patch.object(self.mod, "cleanup_macos_dmg_artifacts"),
                mock.patch.object(self.mod, "create_macos_dmg_direct") as mock_direct,
                mock.patch.object(self.mod.time, "sleep"),
            ):
                with self.assertRaisesRegex(RuntimeError, "bundle_dmg.sh failed"):
                    self.mod.run_macos_tauri_build(
                        target="aarch64-apple-darwin",
                        bundles="dmg,app",
                        jobs="2",
                        tauri_env={"CI": "true", "APPLE_SIGNING_IDENTITY": "Developer ID Application: Test"},
                        bundle_root=bundle_root,
                        version="1.6.0",
                        dmg_attempts=2,
                        retry_delay=0.0,
                    )
            mock_direct.assert_not_called()

    def test_create_macos_dmg_direct_stages_app_symlink_and_retries(self):
        for mode in ("darwin-ditto", "copytree"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory(prefix="chaoxing-direct-dmg-") as tmp:
                root = Path(tmp)
                app_bundle = root / "Chaoxing GUI.app"
                (app_bundle / "Contents" / "MacOS").mkdir(parents=True)
                (app_bundle / "Contents" / "MacOS" / "chaoxing-gui-tauri").write_bytes(b"bin")
                output_dmg = root / "out" / "Chaoxing GUI_1.6.0_aarch64.dmg"

                ditto_calls: list[list[str]] = []
                hdiutil_calls: list[list[str]] = []
                seen_staging: dict[str, bool] = {}

                def fake_run_cmd(args, **kwargs):
                    if args[0] == "ditto":
                        ditto_calls.append(args)
                        shutil.copytree(Path(args[1]), Path(args[2]), symlinks=True)
                        return mock.Mock(returncode=0)
                    hdiutil_calls.append(args)
                    src_idx = args.index("-srcfolder") + 1
                    staging = Path(args[src_idx])
                    seen_staging["app"] = (
                        staging / "Chaoxing GUI.app" / "Contents" / "MacOS" / "chaoxing-gui-tauri"
                    ).is_file()
                    seen_staging["noindex"] = (staging / ".metadata_never_index").is_file()
                    if len(hdiutil_calls) == 1:
                        raise RuntimeError("hdiutil: create failed - Resource busy")
                    output_dmg.write_bytes(b"fake-dmg")
                    return mock.Mock(returncode=0)

                fake_sys = types.SimpleNamespace(
                    platform="darwin" if mode == "darwin-ditto" else "linux",
                    stderr=sys.stderr,
                )
                which_result = "/usr/bin/ditto" if mode == "darwin-ditto" else None

                with (
                    mock.patch.object(self.mod, "sys", fake_sys),
                    mock.patch.object(self.mod.shutil, "which", return_value=which_result),
                    mock.patch.object(self.mod.os, "symlink") as mock_symlink,
                    mock.patch.object(self.mod, "run_cmd", side_effect=fake_run_cmd),
                    mock.patch.object(self.mod, "cleanup_macos_dmg_artifacts"),
                    mock.patch.object(self.mod.time, "sleep"),
                ):
                    result = self.mod.create_macos_dmg_direct(
                        app_bundle,
                        output_dmg,
                        volname="Chaoxing GUI",
                        attempts=2,
                        retry_delay=0.0,
                    )

                self.assertEqual(result, output_dmg)
                self.assertTrue(output_dmg.is_file())
                self.assertEqual(len(ditto_calls), 1 if mode == "darwin-ditto" else 0)
                if ditto_calls:
                    self.assertEqual(ditto_calls[0][1], str(app_bundle))
                    self.assertTrue(ditto_calls[0][2].endswith("Chaoxing GUI.app"))
                self.assertEqual(len(hdiutil_calls), 2)
                self.assertTrue(seen_staging.get("app"))
                self.assertTrue(seen_staging.get("noindex"))
                mock_symlink.assert_called_once()
                self.assertEqual(mock_symlink.call_args.args[0], "/Applications")
                self.assertEqual(mock_symlink.call_args.args[1].name, "Applications")

    def test_cleanup_linux_appimage_artifacts_removes_partial_outputs_and_empty_cache_files(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-linux-clean-") as tmp:
            root = Path(tmp)
            bundle_root = root / "bundle"
            (bundle_root / "deb").mkdir(parents=True)
            (bundle_root / "rpm").mkdir(parents=True)
            (bundle_root / "appimage" / "chaoxing-gui.AppDir").mkdir(parents=True)
            deb_file = bundle_root / "deb" / "chaoxing-gui_1.6.0_amd64.deb"
            rpm_file = bundle_root / "rpm" / "chaoxing-gui-1.6.0-1.x86_64.rpm"
            deb_file.write_bytes(b"deb")
            rpm_file.write_bytes(b"rpm")

            cache_dir = root / "cache" / "tauri"
            cache_dir.mkdir(parents=True)
            empty_cache = cache_dir / "linuxdeploy-plugin-gtk.sh"
            valid_cache = cache_dir / "linuxdeploy-x86_64.AppImage"
            empty_cache.write_bytes(b"")
            valid_cache.write_bytes(b"valid-appimage-tool")

            self.mod.cleanup_linux_appimage_artifacts(bundle_root, cache_dir)

            self.assertFalse((bundle_root / "appimage").exists())
            self.assertTrue(deb_file.is_file())
            self.assertTrue(rpm_file.is_file())
            self.assertFalse(empty_cache.exists())
            self.assertTrue(valid_cache.is_file())

    def test_run_linux_tauri_build_splits_appimage_and_retries_transient_failures(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-linux-build-") as tmp:
            root = Path(tmp)
            bundle_root = root / "bundle"
            cache_home = root / "xdg-cache"
            calls: list[list[str]] = []
            appimage_tries = 0

            def fake_run_cmd(args, **kwargs):
                nonlocal appimage_tries
                calls.append(args)
                if "appimage" in args:
                    appimage_tries += 1
                    if appimage_tries < 2:
                        (bundle_root / "appimage").mkdir(parents=True, exist_ok=True)
                        (cache_home / "tauri").mkdir(parents=True, exist_ok=True)
                        (cache_home / "tauri" / "linuxdeploy-plugin-gtk.sh").write_bytes(b"")
                        raise RuntimeError("failed to bundle project: `http status: 503`")
                return mock.Mock(returncode=0)

            with (
                mock.patch.object(self.mod, "run_cmd", side_effect=fake_run_cmd),
                mock.patch.object(self.mod.time, "sleep") as mock_sleep,
            ):
                self.mod.run_linux_tauri_build(
                    target="x86_64-unknown-linux-gnu",
                    bundles="deb,rpm,appimage",
                    jobs="2",
                    tauri_env={"CI": "true", "XDG_CACHE_HOME": str(cache_home)},
                    bundle_root=bundle_root,
                    appimage_attempts=3,
                    retry_delay=2.0,
                )

            self.assertEqual(len(calls), 3)
            self.assertIn("deb,rpm", calls[0])
            self.assertIn("appimage", calls[1])
            self.assertIn("appimage", calls[2])
            mock_sleep.assert_called_once_with(2.0)
            self.assertFalse((cache_home / "tauri" / "linuxdeploy-plugin-gtk.sh").exists())

    def test_run_linux_tauri_build_raises_after_exhausting_appimage_retries_and_skips_split_without_appimage(self):
        with tempfile.TemporaryDirectory(prefix="chaoxing-linux-fail-") as tmp:
            bundle_root = Path(tmp) / "bundle"
            direct_calls: list[list[str]] = []

            def fake_direct(args, **kwargs):
                direct_calls.append(args)
                return mock.Mock(returncode=0)

            with mock.patch.object(self.mod, "run_cmd", side_effect=fake_direct):
                self.mod.run_linux_tauri_build(
                    target="x86_64-unknown-linux-gnu",
                    bundles="deb,rpm",
                    jobs="2",
                    tauri_env={"CI": "true"},
                    bundle_root=bundle_root,
                )
            self.assertEqual(len(direct_calls), 1)
            self.assertIn("deb,rpm", direct_calls[0])

            def fake_fail(args, **kwargs):
                if "appimage" in args:
                    raise RuntimeError("http status: 503")
                return mock.Mock(returncode=0)

            with (
                mock.patch.object(self.mod, "run_cmd", side_effect=fake_fail),
                mock.patch.object(self.mod.time, "sleep"),
            ):
                with self.assertRaisesRegex(RuntimeError, "http status: 503"):
                    self.mod.run_linux_tauri_build(
                        target="x86_64-unknown-linux-gnu",
                        bundles="deb,rpm,appimage",
                        jobs="2",
                        tauri_env={"CI": "true"},
                        bundle_root=bundle_root,
                        appimage_attempts=2,
                        retry_delay=0.0,
                    )


if __name__ == "__main__":
    unittest.main()
