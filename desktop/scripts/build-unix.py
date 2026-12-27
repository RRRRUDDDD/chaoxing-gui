#!/usr/bin/env python3
"""Cross-platform (Linux & macOS) backend staging, smoke testing, and Tauri release builder."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform as py_platform
import plistlib
import queue
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request


REPO_ROOT = Path(__file__).resolve().parents[2]
DESKTOP_DIR = REPO_ROOT / "desktop"
CRATE_DIR = DESKTOP_DIR / "src-tauri"
RELEASE_DIR = DESKTOP_DIR / "release" / "tauri"
VERSION_SCRIPT = Path(__file__).resolve().parent / "version.py"


PLATFORM_TARGETS = {
    "linux-x64": ("x86_64-unknown-linux-gnu", "deb,rpm,appimage"),
    "linux-arm64": ("aarch64-unknown-linux-gnu", "deb,rpm,appimage"),
    "macos-arm64": ("aarch64-apple-darwin", "dmg,app"),
    "macos-x64": ("x86_64-apple-darwin", "dmg,app"),
}


def detect_platform() -> str:
    system = sys.platform
    machine = py_platform.machine().lower()
    if system.startswith("linux"):
        if machine in ("x86_64", "amd64"):
            return "linux-x64"
        if machine in ("aarch64", "arm64"):
            return "linux-arm64"
    elif system == "darwin":
        if machine in ("arm64", "aarch64"):
            return "macos-arm64"
        if machine in ("x86_64", "amd64"):
            return "macos-x64"
    raise SystemExit(f"Unsupported Unix host platform: {system}/{machine}")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_cmd(
    args: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    capture: bool = False,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        args,
        cwd=str(cwd or REPO_ROOT),
        env=env,
        text=True,
        capture_output=capture,
        check=False,
    )
    if result.returncode != 0:
        detail = ""
        if capture:
            detail = f"\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}"
        raise RuntimeError(f"Command failed ({result.returncode}): {' '.join(args)}{detail}")
    return result


def read_canonical_version() -> str:
    proc = run_cmd([sys.executable, str(VERSION_SCRIPT), "--check", "--json"], capture=True)
    data = json.loads(proc.stdout)
    if not data.get("success") or not data.get("version"):
        raise RuntimeError(f"Version check failed: {proc.stdout}")
    return str(data["version"])


def read_cargo_lock_version(lock_path: Path, package_name: str) -> str:
    text = lock_path.read_text(encoding="utf-8")
    matches = [
        match.group(2)
        for match in re.finditer(r'(?m)^name = "([^"]+)"\r?\nversion = "([^"]+)"', text)
        if match.group(1) == package_name
    ]
    if len(matches) != 1:
        raise RuntimeError(f"Expected exactly one '{package_name}' package in Cargo.lock, found {len(matches)}")
    return matches[0]


def validate_backend_layout(backend_dir: Path) -> None:
    exe = backend_dir / "chaoxing-backend"
    if not exe.is_file():
        raise RuntimeError(f"Missing frozen backend executable: {exe}")
    if os.name != "nt" and not os.access(exe, os.X_OK):
        raise RuntimeError(f"Frozen backend executable is not executable: {exe}")
    internal = backend_dir / "_internal"
    if not internal.is_dir():
        raise RuntimeError(f"Missing PyInstaller _internal directory: {internal}")
    if not any(p.is_file() and p.stat().st_size > 0 for p in internal.rglob("*")):
        raise RuntimeError(f"Frozen backend _internal directory contains no runtime files: {internal}")
    duplicate_web = internal / "web" / "dist"
    if duplicate_web.exists():
        raise RuntimeError(f"Duplicate frontend assets detected under backend _internal/web/dist: {duplicate_web}")


def build_inventory(root: Path) -> tuple[list[dict[str, object]], list[str]]:
    files: list[dict[str, object]] = []
    directories: list[str] = []
    for current, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        current_path = Path(current)
        for dirname in dirnames:
            rel_dir = (current_path / dirname).relative_to(root).as_posix()
            directories.append(rel_dir)
        for filename in filenames:
            full = current_path / filename
            rel = full.relative_to(root).as_posix()
            if full.is_symlink():
                target = os.readlink(full)
                files.append({
                    "path": rel,
                    "symlinkTarget": target,
                    "length": len(target.encode("utf-8")),
                    "sha256": hashlib.sha256(target.encode("utf-8")).hexdigest(),
                })
            else:
                files.append({
                    "path": rel,
                    "length": full.stat().st_size,
                    "sha256": sha256_file(full),
                })
    return files, directories


def stage_backend(source: Path, destination: Path, version: str) -> Path:
    source = source.resolve(strict=True)
    destination = destination.resolve()
    if source == destination or source in destination.parents or destination in source.parents:
        raise RuntimeError(f"Source and destination overlap: {source} vs {destination}")
    validate_backend_layout(source)

    parent = destination.parent
    parent.mkdir(parents=True, exist_ok=True)
    manifest_path = parent / "backend-manifest.json"
    token = secrets.token_hex(8)
    tmp_dir = parent / f".backend-staging-{token}"
    tmp_manifest = parent / f".backend-manifest-{token}.json"
    try:
        shutil.copytree(source, tmp_dir, symlinks=True)
        validate_backend_layout(tmp_dir)
        files, directories = build_inventory(tmp_dir)
        manifest = {
            "schemaVersion": 1,
            "kind": "chaoxing-backend",
            "version": version,
            "entryPoint": "chaoxing-backend",
            "files": files,
            "directories": directories,
        }
        tmp_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if destination.exists():
            shutil.rmtree(destination)
        tmp_dir.rename(destination)
        os.replace(tmp_manifest, manifest_path)
    finally:
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)
        if tmp_manifest.exists():
            tmp_manifest.unlink(missing_ok=True)
    print(f"Prepared Unix backend {version} ({len(files)} entries): {destination}")
    return manifest_path


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def http_get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 3.0) -> tuple[int, str]:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8", errors="replace")


def smoke_python(executable: Path, mode: str, evidence_dir: Path | None) -> dict[str, object]:
    executable = executable.resolve(strict=True)
    if os.name != "nt" and not os.access(executable, os.X_OK):
        raise RuntimeError(f"Executable lacks +x permission: {executable}")

    with tempfile.TemporaryDirectory(prefix=f"chaoxing-smoke-{mode}-") as tmp:
        profile = Path(tmp)
        env = dict(os.environ)
        env.update({
            "PYTHONUTF8": "1",
            "PYTHONIOENCODING": "utf-8",
            "CHAOXING_HEADLESS": "1",
            "CHAOXING_DATA_DIR": str(profile),
        })
        env.pop("PYTHONPATH", None)
        env.pop("PYTHONHOME", None)

        token = secrets.token_hex(16)
        instance_id = secrets.token_hex(8)
        if mode == "backend":
            env["CHAOXING_TAURI"] = "1"
            env["CHAOXING_TAURI_TOKEN"] = token
            env["CHAOXING_TAURI_INSTANCE_ID"] = instance_id
            env.pop("CHAOXING_PORT", None)
        else:
            env.pop("CHAOXING_TAURI", None)
            env.pop("CHAOXING_TAURI_TOKEN", None)
            env.pop("CHAOXING_TAURI_INSTANCE_ID", None)
            port = free_port()
            env["CHAOXING_PORT"] = str(port)

        proc = subprocess.Popen(
            [str(executable)],
            cwd=str(profile),
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
        stdout_lines: queue.Queue[str | None] = queue.Queue()
        stderr_chunks: list[str] = []

        def _drain_stdout() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                stdout_lines.put(line)
            stdout_lines.put(None)

        def _drain_stderr() -> None:
            assert proc.stderr is not None
            for line in proc.stderr:
                if len(stderr_chunks) < 200:
                    stderr_chunks.append(line)

        threading.Thread(target=_drain_stdout, daemon=True).start()
        threading.Thread(target=_drain_stderr, daemon=True).start()
        try:
            deadline = time.monotonic() + 60.0
            if mode == "backend":
                ready_port: int | None = None
                while time.monotonic() < deadline:
                    remaining = max(0.05, min(0.25, deadline - time.monotonic()))
                    try:
                        line = stdout_lines.get(timeout=remaining)
                    except queue.Empty:
                        if proc.poll() is not None:
                            raise RuntimeError(
                                f"Backend exited before handshake ({proc.returncode}): {''.join(stderr_chunks)}"
                            )
                        continue
                    if line is None:
                        raise RuntimeError(
                            f"Backend closed stdout before handshake ({proc.poll()}): {''.join(stderr_chunks)}"
                        )
                    try:
                        payload = json.loads(line.strip())
                    except json.JSONDecodeError:
                        continue
                    if (
                        isinstance(payload, dict)
                        and payload.get("ready") == "chaoxing-ready"
                        and payload.get("version") == 1
                        and payload.get("instanceId") == instance_id
                    ):
                        ready_port = int(payload["port"])
                        break
                if not ready_port:
                    raise RuntimeError(f"Timed out waiting for chaoxing-ready handshake: {''.join(stderr_chunks)}")

                health_url = f"http://127.0.0.1:{ready_port}/api/health"
                unauth_status = None
                auth_body = None
                while time.monotonic() < deadline:
                    try:
                        unauth_status, _ = http_get_json(health_url)
                        auth_status, raw_body = http_get_json(health_url, {"X-Auth-Token": token})
                        if auth_status == 200:
                            auth_body = json.loads(raw_body)
                            break
                    except Exception:
                        pass
                    time.sleep(0.2)
                if unauth_status not in (401, 403):
                    raise RuntimeError(f"Expected 401/403 without token, got {unauth_status}")
                if not isinstance(auth_body, dict) or auth_body.get("instanceId") != instance_id:
                    raise RuntimeError(f"Unexpected authenticated health response: {auth_body}")
                port = ready_port
            else:
                health_url = f"http://127.0.0.1:{port}/api/health"
                healthy = False
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        raise RuntimeError(
                            f"Independent binary exited early ({proc.returncode}): {''.join(stderr_chunks)}"
                        )
                    try:
                        status, raw_body = http_get_json(health_url)
                        if status == 200 and json.loads(raw_body).get("status") is True:
                            healthy = True
                            break
                    except Exception:
                        pass
                    time.sleep(0.25)
                if not healthy:
                    raise RuntimeError(f"Timed out waiting for independent binary /api/health: {''.join(stderr_chunks)}")

            # Close stdin -> parent-stdin watchdog must terminate the process cleanly.
            assert proc.stdin is not None
            proc.stdin.close()
            proc.wait(timeout=15)
            report: dict[str, object] = {
                "success": True,
                "mode": mode,
                "executable": str(executable),
                "port": port,
                "exitCode": proc.returncode,
            }
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)

    if evidence_dir is not None:
        evidence_dir.mkdir(parents=True, exist_ok=True)
        (evidence_dir / "smoke.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))
    return report


def package_independent_python(
    executable: Path,
    version: str,
    plat: str,
    output_dir: Path,
) -> Path:
    executable = executable.resolve(strict=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    staging = output_dir / f".python-stage-{plat}"
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)
    try:
        dest_bin = staging / "chaoxing-gui"
        shutil.copy2(executable, dest_bin)
        dest_bin.chmod(dest_bin.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        shutil.copy2(REPO_ROOT / "README.md", staging / "README.md")
        shutil.copy2(REPO_ROOT / "LICENSE", staging / "LICENSE")
        version_meta = {"version": version, "platform": plat, "kind": "independent-python"}
        (staging / "version.json").write_text(json.dumps(version_meta, indent=2) + "\n", encoding="utf-8")

        archive_name = f"chaoxing-gui-python-{version}-{plat}.tar.gz"
        archive_path = output_dir / archive_name
        with tarfile.open(archive_path, "w:gz") as tar:
            for item in sorted(staging.iterdir()):
                tar.add(item, arcname=item.name)
    finally:
        shutil.rmtree(staging, ignore_errors=True)

    digest = sha256_file(archive_path)
    (output_dir / f"{archive_name}.sha256").write_text(f"{digest}  {archive_name}\n", encoding="ascii")
    print(f"Packaged independent Python archive: {archive_path} ({digest})")
    return archive_path


def verify_bundle_entries(label: str, entries: list[str]) -> None:
    normalized = [entry.replace("\\", "/") for entry in entries]
    required_suffixes = (
        "/chaoxing-gui-tauri",
        "/backend/chaoxing-backend",
        "/backend-manifest.json",
        "/LICENSE",
        "/TAURI-LICENSE.txt",
    )
    missing = [suffix for suffix in required_suffixes if not any(item.endswith(suffix) for item in normalized)]
    if missing:
        raise RuntimeError(f"{label} is missing required bundled files: {missing}")
    forbidden = ("fake-backend", "Start-Chaoxing.cmd", "Install-WebView2.cmd")
    leaked = [item for item in normalized if any(bad in item for bad in forbidden)]
    if leaked:
        raise RuntimeError(f"{label} contains forbidden files: {leaked[:5]}")


def verify_macos_app(app_bundle: Path) -> None:
    host_bin = app_bundle / "Contents" / "MacOS" / "chaoxing-gui-tauri"
    backend_bin = app_bundle / "Contents" / "Resources" / "backend" / "chaoxing-backend"
    for binary in (host_bin, backend_bin):
        if not binary.is_file():
            raise RuntimeError(f"macOS .app missing binary: {binary}")
        if not os.access(binary, os.X_OK):
            raise RuntimeError(f"macOS .app binary is not executable: {binary}")
    entries = [
        "/" + path.relative_to(app_bundle).as_posix()
        for path in app_bundle.rglob("*")
        if path.is_file() or path.is_symlink()
    ]
    verify_bundle_entries(app_bundle.name, entries)


def verify_macos_dmg(dmg_path: Path) -> None:
    if not dmg_path.is_file() or dmg_path.stat().st_size == 0:
        raise RuntimeError(f"macOS DMG is missing or empty: {dmg_path}")
    if sys.platform == "darwin":
        run_cmd(["hdiutil", "verify", str(dmg_path)], capture=True)


def is_macos_signed(env: dict[str, str]) -> bool:
    return bool(env.get("APPLE_SIGNING_IDENTITY") or env.get("APPLE_CERTIFICATE"))


def parse_hdiutil_attached_devices(plist_bytes: bytes, root: Path) -> list[str]:
    if not plist_bytes.strip():
        return []
    data = plistlib.loads(plist_bytes)
    root_resolved = root.resolve()
    devices: list[str] = []
    for image in data.get("images", []):
        image_path = image.get("image-path")
        if not isinstance(image_path, str) or not image_path:
            continue
        try:
            resolved = Path(image_path).resolve()
        except OSError:
            continue
        if resolved != root_resolved and root_resolved not in resolved.parents:
            continue
        for entity in image.get("system-entities", []):
            dev_entry = entity.get("dev-entry")
            if isinstance(dev_entry, str) and dev_entry:
                if dev_entry not in devices:
                    devices.append(dev_entry)
                break
    return devices


def cleanup_macos_dmg_artifacts(bundle_root: Path) -> None:
    if sys.platform == "darwin" and bundle_root.exists():
        info = subprocess.run(
            ["hdiutil", "info", "-plist"],
            capture_output=True,
            check=False,
        )
        if info.returncode == 0:
            for dev_entry in parse_hdiutil_attached_devices(info.stdout, bundle_root):
                detach = subprocess.run(
                    ["hdiutil", "detach", dev_entry, "-force"],
                    text=True,
                    capture_output=True,
                    check=False,
                )
                if detach.returncode != 0:
                    print(
                        f"Warning: failed to detach {dev_entry}: {detach.stderr.strip()}",
                        file=sys.stderr,
                    )

    for subdir in (bundle_root / "macos", bundle_root / "dmg"):
        if not subdir.is_dir():
            continue
        for stale in subdir.glob("rw.*.dmg"):
            if stale.is_file():
                stale.unlink(missing_ok=True)


def create_macos_dmg_direct(
    app_bundle: Path,
    output_dmg: Path,
    *,
    volname: str,
    attempts: int = 3,
    retry_delay: float = 3.0,
) -> Path:
    output_dmg.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="chaoxing-dmg-stage-") as tmp:
        staging_dir = Path(tmp)
        staged_app = staging_dir / app_bundle.name
        if sys.platform == "darwin" and shutil.which("ditto"):
            run_cmd(["ditto", str(app_bundle), str(staged_app)])
        else:
            shutil.copytree(app_bundle, staged_app, symlinks=True)
        os.symlink("/Applications", staging_dir / "Applications")
        (staging_dir / ".metadata_never_index").write_bytes(b"")

        last_error: RuntimeError | None = None
        for attempt in range(1, attempts + 1):
            output_dmg.unlink(missing_ok=True)
            try:
                run_cmd(
                    [
                        "hdiutil",
                        "create",
                        "-volname",
                        volname,
                        "-srcfolder",
                        str(staging_dir),
                        "-fs",
                        "HFS+",
                        "-ov",
                        "-format",
                        "UDZO",
                        "-imagekey",
                        "zlib-level=9",
                        str(output_dmg),
                    ]
                )
                return output_dmg
            except RuntimeError as exc:
                last_error = exc
                cleanup_macos_dmg_artifacts(output_dmg.parent)
                if attempt < attempts:
                    print(
                        f"Direct hdiutil create attempt {attempt}/{attempts} failed; retrying...",
                        file=sys.stderr,
                    )
                    time.sleep(retry_delay * attempt)
        assert last_error is not None
        raise last_error


def run_macos_tauri_build(
    *,
    target: str,
    bundles: str,
    jobs: str,
    tauri_env: dict[str, str],
    bundle_root: Path,
    version: str,
    dmg_attempts: int = 2,
    retry_delay: float = 3.0,
) -> None:
    requested = [item.strip() for item in bundles.split(",") if item.strip()]
    tauri_base = [
        "npm",
        "--prefix",
        "desktop",
        "run",
        "tauri",
        "--",
        "build",
        "--ci",
        "--target",
        target,
    ]
    cargo_tail = ["--", "--locked", "-j", jobs, "--no-default-features"]

    if "dmg" not in requested:
        run_cmd([*tauri_base, "--bundles", bundles, *cargo_tail], env=tauri_env)
        return

    # Build and verify .app first so Rust compilation stays concise and a transient
    # bundle_dmg.sh failure does not force recompilation or obscure the .app state.
    run_cmd([*tauri_base, "--bundles", "app", *cargo_tail], env=tauri_env)
    app_bundle = single_match(bundle_root / "macos", "*.app", "macOS .app bundle")
    verify_macos_app(app_bundle)

    last_error: RuntimeError | None = None
    for attempt in range(1, dmg_attempts + 1):
        cleanup_macos_dmg_artifacts(bundle_root)
        try:
            run_cmd(
                [*tauri_base, "--verbose", "--bundles", "dmg,app", *cargo_tail],
                env=tauri_env,
            )
            return
        except RuntimeError as exc:
            last_error = exc
            cleanup_macos_dmg_artifacts(bundle_root)
            if attempt < dmg_attempts:
                print(
                    f"macOS Tauri DMG bundling attempt {attempt}/{dmg_attempts} failed; "
                    "cleaned stale mounts and retrying...",
                    file=sys.stderr,
                )
                time.sleep(retry_delay * attempt)

    if is_macos_signed(tauri_env):
        assert last_error is not None
        raise last_error

    print(
        "Tauri bundle_dmg.sh failed after retries; falling back to direct hdiutil create "
        f"from verified .app bundle ({last_error})",
        file=sys.stderr,
    )
    app_bundle = single_match(bundle_root / "macos", "*.app", "macOS .app bundle")
    verify_macos_app(app_bundle)
    dmg_dir = bundle_root / "dmg"
    if dmg_dir.exists():
        shutil.rmtree(dmg_dir)
    dmg_dir.mkdir(parents=True, exist_ok=True)
    arch_label = "aarch64" if target.startswith("aarch64-") else "x64"
    dmg_output = dmg_dir / f"{app_bundle.stem}_{version}_{arch_label}.dmg"
    create_macos_dmg_direct(app_bundle, dmg_output, volname=app_bundle.stem)


def cleanup_linux_appimage_artifacts(bundle_root: Path, cache_dir: Path | None = None) -> None:
    appimage_dir = bundle_root / "appimage"
    if appimage_dir.exists():
        shutil.rmtree(appimage_dir)

    if cache_dir is not None and cache_dir.is_dir():
        for item in cache_dir.iterdir():
            if item.is_file() and item.stat().st_size == 0:
                item.unlink(missing_ok=True)


def run_linux_tauri_build(
    *,
    target: str,
    bundles: str,
    jobs: str,
    tauri_env: dict[str, str],
    bundle_root: Path,
    appimage_attempts: int = 3,
    retry_delay: float = 5.0,
) -> None:
    requested = [item.strip() for item in bundles.split(",") if item.strip()]
    tauri_base = [
        "npm",
        "--prefix",
        "desktop",
        "run",
        "tauri",
        "--",
        "build",
        "--ci",
        "--target",
        target,
    ]
    cargo_tail = ["--", "--locked", "-j", jobs, "--no-default-features"]

    if "appimage" not in requested:
        run_cmd([*tauri_base, "--bundles", bundles, *cargo_tail], env=tauri_env)
        return

    # Build non-AppImage bundles first so Rust compilation and deb/rpm packaging do not
    # repeat if tauri-bundler hits a transient HTTP error downloading AppImage tools.
    non_appimage = [item for item in requested if item != "appimage"]
    if non_appimage:
        run_cmd(
            [*tauri_base, "--bundles", ",".join(non_appimage), *cargo_tail],
            env=tauri_env,
        )

    xdg_cache_home = tauri_env.get("XDG_CACHE_HOME", "").strip()
    tauri_cache_dir = (Path(xdg_cache_home) if xdg_cache_home else Path.home() / ".cache") / "tauri"

    attempts = max(1, appimage_attempts)
    last_error: RuntimeError | None = None
    for attempt in range(1, attempts + 1):
        cleanup_linux_appimage_artifacts(bundle_root, tauri_cache_dir)
        try:
            run_cmd(
                [*tauri_base, "--bundles", "appimage", *cargo_tail],
                env=tauri_env,
            )
            return
        except RuntimeError as exc:
            last_error = exc
            cleanup_linux_appimage_artifacts(bundle_root, tauri_cache_dir)
            if attempt < attempts:
                print(
                    f"Linux Tauri AppImage bundling attempt {attempt}/{attempts} failed; "
                    "cleaned partial outputs and retrying...",
                    file=sys.stderr,
                )
                time.sleep(retry_delay * attempt)

    assert last_error is not None
    raise last_error


def verify_linux_deb(deb_path: Path) -> None:
    proc = run_cmd(["dpkg-deb", "-c", str(deb_path)], capture=True)
    entries = []
    for line in proc.stdout.splitlines():
        parts = line.split(None, 5)
        if len(parts) >= 6:
            path_part = parts[5].split(" -> ", 1)[0].lstrip(".")
            entries.append(path_part)
    verify_bundle_entries(deb_path.name, entries)


def verify_linux_rpm(rpm_path: Path) -> None:
    proc = run_cmd(["rpm", "-qlp", str(rpm_path)], capture=True)
    entries = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    verify_bundle_entries(rpm_path.name, entries)


def single_match(directory: Path, pattern: str, label: str) -> Path:
    matches = sorted(directory.glob(pattern))
    if len(matches) != 1:
        raise RuntimeError(f"Expected exactly 1 {label} matching {pattern} in {directory}, found {len(matches)}: {matches}")
    return matches[0]


def write_sha256_sidecar(path: Path) -> str:
    digest = sha256_file(path)
    path.with_name(f"{path.name}.sha256").write_text(f"{digest}  {path.name}\n", encoding="ascii")
    return digest


def prepare_tauri_env(base_env: dict[str, str], plat: str) -> dict[str, str]:
    tauri_env = dict(base_env)
    tauri_env["CI"] = "true"
    if plat.startswith("linux-"):
        # Standard Linux AppImage CI safeguards on Ubuntu 22.04+ (avoids FUSE and relr strip failures).
        tauri_env["NO_STRIP"] = "true"
        tauri_env["APPIMAGE_EXTRACT_AND_RUN"] = "1"
    elif plat.startswith("macos-"):
        # Unset empty Apple signing/notarization env vars (e.g., unconfigured GitHub Actions secrets):
        # tauri-bundler checks variable presence via std::env::var() and treats "" as configured.
        for key in [k for k, v in tauri_env.items() if k.startswith("APPLE_") and not v.strip()]:
            tauri_env.pop(key, None)
    return tauri_env


def build_tauri_unix(
    *,
    plat: str,
    target: str,
    bundles: str,
    prepared: bool,
    jobs: str,
) -> None:
    version = read_canonical_version()
    tauri_framework = read_cargo_lock_version(CRATE_DIR / "Cargo.lock", "tauri")
    rust_version = run_cmd(["rustc", "--version"], capture=True).stdout.strip()
    if not rust_version.startswith("rustc 1.95.0 "):
        raise RuntimeError(f"Expected Rust 1.95.0, found {rust_version}")

    RELEASE_DIR.mkdir(parents=True, exist_ok=True)
    if not prepared:
        run_cmd(["npm", "--prefix", "web", "ci"])
        run_cmd(["npm", "--prefix", "web", "test"])
        run_cmd(["npm", "--prefix", "web", "run", "build"])
        run_cmd(["npm", "--prefix", "desktop", "ci"])
        run_cmd(["npm", "--prefix", "desktop", "test"])
        run_cmd([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"])
        run_cmd([sys.executable, "-m", "PyInstaller", "--clean", "--noconfirm", "packaging/chaoxing-backend.spec"])

    for required in (
        REPO_ROOT / "web/dist/index.html",
        REPO_ROOT / "dist/chaoxing-backend/chaoxing-backend",
        DESKTOP_DIR / "node_modules/@tauri-apps/cli/tauri.js",
    ):
        if not required.is_file():
            raise RuntimeError(f"Missing prepared build input: {required}")

    stage_backend(
        REPO_ROOT / "dist/chaoxing-backend",
        CRATE_DIR / "resources/backend",
        version,
    )

    cargo_env = dict(os.environ)
    cargo_env["CARGO_BUILD_JOBS"] = jobs
    run_cmd(["cargo", "fmt", "--manifest-path", "desktop/src-tauri/Cargo.toml", "--all", "--check"], env=cargo_env)
    run_cmd(["cargo", "check", "--manifest-path", "desktop/src-tauri/Cargo.toml", "--locked", "--all-targets", "-j", jobs], env=cargo_env)
    run_cmd(["cargo", "clippy", "--manifest-path", "desktop/src-tauri/Cargo.toml", "--locked", "--all-targets", "-j", jobs, "--", "-D", "warnings"], env=cargo_env)
    run_cmd(["cargo", "test", "--manifest-path", "desktop/src-tauri/Cargo.toml", "--locked", "-j", jobs], env=cargo_env)

    bundle_root = CRATE_DIR / "target" / target / "release" / "bundle"
    if bundle_root.exists():
        if plat.startswith("macos-"):
            cleanup_macos_dmg_artifacts(bundle_root)
        shutil.rmtree(bundle_root)

    tauri_env = prepare_tauri_env(cargo_env, plat)

    if plat.startswith("macos-"):
        run_macos_tauri_build(
            target=target,
            bundles=bundles,
            jobs=jobs,
            tauri_env=tauri_env,
            bundle_root=bundle_root,
            version=version,
        )
    elif plat.startswith("linux-"):
        run_linux_tauri_build(
            target=target,
            bundles=bundles,
            jobs=jobs,
            tauri_env=tauri_env,
            bundle_root=bundle_root,
        )
    else:
        run_cmd(
            [
                "npm", "--prefix", "desktop", "run", "tauri", "--",
                "build", "--ci", "--target", target, "--bundles", bundles,
                "--", "--locked", "-j", jobs, "--no-default-features",
            ],
            env=tauri_env,
        )

    host_bin = CRATE_DIR / "target" / target / "release" / "chaoxing-gui-tauri"
    if not host_bin.is_file():
        raise RuntimeError(f"Tauri did not produce host binary: {host_bin}")

    # Clear stale platform artifacts in RELEASE_DIR before publishing current outputs.
    for old in RELEASE_DIR.glob(f"*{plat}*"):
        if old.is_file():
            old.unlink()

    published_files: list[Path] = []
    if plat.startswith("linux-"):
        deb_src = single_match(bundle_root / "deb", "*.deb", "Debian package")
        deb_dst = RELEASE_DIR / f"chaoxing-gui-{version}-{plat}.deb"
        shutil.copy2(deb_src, deb_dst)
        verify_linux_deb(deb_dst)
        write_sha256_sidecar(deb_dst)
        published_files.append(deb_dst)

        rpm_src = single_match(bundle_root / "rpm", "*.rpm", "RPM package")
        rpm_dst = RELEASE_DIR / f"chaoxing-gui-{version}-{plat}.rpm"
        shutil.copy2(rpm_src, rpm_dst)
        verify_linux_rpm(rpm_dst)
        write_sha256_sidecar(rpm_dst)
        published_files.append(rpm_dst)

        appimage_src = single_match(bundle_root / "appimage", "*.AppImage", "AppImage bundle")
        appimage_dst = RELEASE_DIR / f"chaoxing-gui-{version}-{plat}.AppImage"
        shutil.copy2(appimage_src, appimage_dst)
        appimage_dst.chmod(appimage_dst.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        write_sha256_sidecar(appimage_dst)
        published_files.append(appimage_dst)
    elif plat.startswith("macos-"):
        app_bundle = single_match(bundle_root / "macos", "*.app", "macOS .app bundle")
        verify_macos_app(app_bundle)

        dmg_src = single_match(bundle_root / "dmg", "*.dmg", "macOS DMG")
        verify_macos_dmg(dmg_src)
        dmg_dst = RELEASE_DIR / f"chaoxing-gui-{version}-{plat}.dmg"
        shutil.copy2(dmg_src, dmg_dst)
        write_sha256_sidecar(dmg_dst)
        published_files.append(dmg_dst)
    else:
        raise RuntimeError(f"Unsupported platform: {plat}")

    run_cmd([sys.executable, str(VERSION_SCRIPT), "--check", "--artifacts", str(RELEASE_DIR)])

    manifest_entries = []
    sha_lines = []
    for artifact in published_files:
        digest = sha256_file(artifact)
        manifest_entries.append({
            "name": artifact.name,
            "bytes": artifact.stat().st_size,
            "sha256": digest,
        })
        sha_lines.append(f"{digest}  {artifact.name}")

    python_archive = REPO_ROOT / "release" / f"chaoxing-gui-python-{version}-{plat}.tar.gz"
    if python_archive.is_file():
        py_digest = sha256_file(python_archive)
        sha_lines.append(f"{py_digest}  {python_archive.name}")

    artifact_manifest = {
        "version": version,
        "platform": plat,
        "target": target,
        "rust": rust_version,
        "tauriFramework": tauri_framework,
        "signed": is_macos_signed(tauri_env) if plat.startswith("macos-") else False,
        "builtAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "artifacts": manifest_entries,
    }
    manifest_file = RELEASE_DIR / f"chaoxing-gui-artifacts-{version}-{plat}.json"
    manifest_file.write_text(json.dumps(artifact_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (RELEASE_DIR / f"SHA256SUMS-{plat}.txt").write_text("\n".join(sha_lines) + "\n", encoding="ascii")
    print(f"Tauri {version} ({plat}) build and verification completed: {RELEASE_DIR}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    p_stage = subparsers.add_parser("stage-backend", help="Stage frozen PyInstaller backend into src-tauri/resources")
    p_stage.add_argument("--source", type=Path, default=REPO_ROOT / "dist/chaoxing-backend")
    p_stage.add_argument("--destination", type=Path, default=CRATE_DIR / "resources/backend")
    p_stage.add_argument("--version", type=str, default=None)

    p_smoke = subparsers.add_parser("smoke-python", help="Smoke test frozen backend or independent Python binary")
    p_smoke.add_argument("--executable", type=Path, required=True)
    p_smoke.add_argument("--mode", choices=("backend", "independent"), required=True)
    p_smoke.add_argument("--evidence-dir", type=Path, default=None)

    p_pkg_py = subparsers.add_parser("package-python", help="Create independent Python tar.gz + sha256")
    p_pkg_py.add_argument("--executable", type=Path, default=REPO_ROOT / "dist/chaoxing-gui")
    p_pkg_py.add_argument("--platform", type=str, default=None)
    p_pkg_py.add_argument("--output-dir", type=Path, default=REPO_ROOT / "release")
    p_pkg_py.add_argument("--version", type=str, default=None)

    p_tauri = subparsers.add_parser("build-tauri", help="Run Rust checks and Tauri Linux/macOS release build")
    p_tauri.add_argument("--platform", type=str, default=None, choices=sorted(PLATFORM_TARGETS))
    p_tauri.add_argument("--target", type=str, default=None)
    p_tauri.add_argument("--bundles", type=str, default=None)
    p_tauri.add_argument("--prepared", action="store_true")
    p_tauri.add_argument("--jobs", type=str, default=os.environ.get("CARGO_BUILD_JOBS", "1"))

    args = parser.parse_args(argv)
    if args.command == "stage-backend":
        version = args.version or read_canonical_version()
        stage_backend(args.source, args.destination, version)
    elif args.command == "smoke-python":
        smoke_python(args.executable, args.mode, args.evidence_dir)
    elif args.command == "package-python":
        plat = args.platform or detect_platform()
        version = args.version or read_canonical_version()
        package_independent_python(args.executable, version, plat, args.output_dir)
    elif args.command == "build-tauri":
        plat = args.platform or detect_platform()
        default_target, default_bundles = PLATFORM_TARGETS[plat]
        build_tauri_unix(
            plat=plat,
            target=args.target or default_target,
            bundles=args.bundles or default_bundles,
            prepared=args.prepared,
            jobs=args.jobs,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
