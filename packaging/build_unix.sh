#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PYTHON_BIN="${PYTHON_BIN:-python3}"

echo "=== Validating release version ==="
"$PYTHON_BIN" desktop/scripts/version.py --check

echo "=== Building frontend & installing desktop tooling ==="
npm --prefix web ci
npm --prefix web run build
npm --prefix desktop ci

echo "=== Building frozen backend (PyInstaller) ==="
"$PYTHON_BIN" -m PyInstaller --clean --noconfirm packaging/chaoxing-backend.spec
"$PYTHON_BIN" desktop/scripts/verify-captcha-ocr.py --executable dist/chaoxing-backend/chaoxing-backend
"$PYTHON_BIN" desktop/scripts/build-unix.py smoke-python --executable dist/chaoxing-backend/chaoxing-backend --mode backend

echo "=== Building independent Python executable (PyInstaller) ==="
"$PYTHON_BIN" -m PyInstaller --clean --noconfirm packaging/chaoxing.spec
"$PYTHON_BIN" desktop/scripts/verify-captcha-ocr.py --executable dist/chaoxing-gui
"$PYTHON_BIN" desktop/scripts/build-unix.py smoke-python --executable dist/chaoxing-gui --mode independent
"$PYTHON_BIN" desktop/scripts/build-unix.py package-python --executable dist/chaoxing-gui

echo "=== Running Rust checks and Tauri release build ==="
"$PYTHON_BIN" desktop/scripts/build-unix.py build-tauri --prepared

echo "=== Done! Artifacts are under desktop/release/tauri/ and release/ ==="
